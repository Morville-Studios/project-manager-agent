// Deterministic Temporal Workflow definition (@temporalio/workflow) for AI-BOX SDLC coordination (#54, #10).
// Strictly deterministic: no direct I/O, filesystem, or network calls inside workflow code.
import { condition, continueAsNew, defineQuery, defineSignal, proxyActivities, setHandler } from '@temporalio/workflow';

const {
  executeCoordinatedIssueActivity,
  syncBoardResultActivity,
  reconcileBatchActivity,
  syncProjectConnectionActivity
} = proxyActivities({
  startToCloseTimeout: '10 minutes',
  retry: {
    initialInterval: '2 seconds',
    backoffCoefficient: 2,
    maximumInterval: '30 seconds',
    maximumAttempts: 2
  }
});

export const getMilestoneStateQuery = defineQuery('getMilestoneState');
export const refreshStateSignal = defineSignal('refreshState');
export const getProjectConnectionStateQuery = defineQuery('getProjectConnectionState');
export const updateProjectConnectionSignal = defineSignal('updateProjectConnection');
export const triggerImmediateSyncSignal = defineSignal('triggerImmediateSync');
export const pauseProjectConnectionSignal = defineSignal('pauseProjectConnection');

/**
 * Temporal workflow orchestrating bounded local AI execution + board sync for one dispatchable ticket.
 * @param {{ issueNumber: number, stateDir: string, repoDir: string, allowUmbrellaManual?: boolean, model?: string, ollamaUrl?: string, temporalHttpUrl?: string }} input
 */
export async function coordinatedIssueWorkflow(input) {
  let phase = 'starting';
  let latestResult = null;

  setHandler(getMilestoneStateQuery, () => ({
    issueNumber: input.issueNumber,
    phase,
    status: latestResult?.status ?? null,
    commitSha: latestResult?.commitSha ?? null,
    authId: latestResult?.sec002Grant?.authId ?? null
  }));
  setHandler(refreshStateSignal, () => {});

  phase = 'executing_coordination';
  latestResult = await executeCoordinatedIssueActivity(input);

  phase = 'syncing_board';
  const boardSync = await syncBoardResultActivity({
    stateDir: input.stateDir,
    repoDir: input.repoDir,
    dedupKey: input.dedupKey ?? null,
    dispatchDbPath: input.dispatchDbPath ?? null,
    owner: input.owner,
    ownerType: input.ownerType,
    repo: input.repoSlug,
    result: latestResult
  });

  phase = latestResult?.status === 'ready_for_chief_review' ? 'awaiting_sec002_approval' : 'escalated';
  return {
    issueNumber: input.issueNumber,
    phase,
    status: latestResult?.status,
    commitSha: latestResult?.commitSha ?? null,
    patchPath: latestResult?.patchPath ?? null,
    testSummary: latestResult?.testSummary ?? '',
    sec002AuthId: latestResult?.sec002Grant?.authId ?? null,
    upstreamSynced: Boolean(boardSync?.upstreamSynced)
  };
}

/**
 * Temporal workflow orchestrating bounded SEC-002-gated Project #1 pilot/batch reconciliation (#54).
 */
export async function boardReconciliationWorkflow(input) {
  let phase = 'starting_reconciliation';
  let outcome = null;

  setHandler(getMilestoneStateQuery, () => ({
    batchId: input.batchId,
    phase,
    processedCount: outcome?.processedCount ?? 0,
    mode: outcome?.mode ?? null
  }));
  setHandler(refreshStateSignal, () => {});

  phase = 'reconciling_batch';
  outcome = await reconcileBatchActivity(input);
  phase = 'reconciliation_complete';
  return {
    batchId: input.batchId,
    phase,
    mode: outcome.mode,
    authSource: outcome.authSource ?? null,
    processedCount: outcome.processedCount ?? 0,
    results: outcome.results ?? []
  };
}

/**
 * Long-running durable Temporal workflow maintaining a configured GitHub Project connection,
 * periodic sync, and automated Ready-card dispatch with live Temporal Queries & Signals.
 */
export async function projectConnectionWorkflow(input) {
  let connection = { ...input.connection };
  let paused = Boolean(connection.paused);
  let immediateRequested = true;
  let syncCount = Number(input.cycleOffset ?? 0);
  let phase = 'initializing';
  let lastSync = null;

  setHandler(getProjectConnectionStateQuery, () => ({
    connectionId: connection.connectionId,
    projectUrl: connection.projectUrl,
    ownerType: connection.ownerType,
    owner: connection.owner,
    projectNumber: connection.projectNumber,
    repo: connection.repo,
    localRepoDir: connection.localRepoDir,
    pollIntervalMs: connection.pollIntervalMs,
    autoDispatchReady: Boolean(connection.autoDispatchReady),
    paused,
    phase,
    syncCount,
    lastSync
  }));

  setHandler(updateProjectConnectionSignal, nextConn => {
    if (nextConn && typeof nextConn === 'object') {
      connection = { ...connection, ...nextConn };
      immediateRequested = true;
    }
  });
  setHandler(triggerImmediateSyncSignal, () => {
    immediateRequested = true;
  });
  setHandler(pauseProjectConnectionSignal, nextPaused => {
    paused = Boolean(nextPaused);
    if (!paused) immediateRequested = true;
  });

  const maxCyclesBeforeContinue = Number(input.maxCycles ?? 150);
  for (let i = 0; i < maxCyclesBeforeContinue; i++) {
    if (!paused || immediateRequested) {
      immediateRequested = false;
      phase = 'syncing_github_project';
      lastSync = await syncProjectConnectionActivity({
        connection,
        rootStateDir: input.rootStateDir
      });
      syncCount += 1;
      phase = paused ? 'paused' : 'connected_watching';
    } else {
      phase = 'paused';
    }

    if (input.runOnce) {
      return { connectionId: connection.connectionId, syncCount, lastSync };
    }
    const waitMs = Math.max(5000, Number(connection.pollIntervalMs) || 20_000);
    await condition(() => immediateRequested, waitMs);
  }

  await continueAsNew({
    ...input,
    connection: { ...connection, paused },
    cycleOffset: syncCount
  });
}
