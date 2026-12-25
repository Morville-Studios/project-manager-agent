// Deterministic Temporal Workflow definition (@temporalio/workflow) for AI-BOX SDLC coordination (#54, #10).
// Strictly deterministic: no direct I/O, filesystem, or network calls inside workflow code.
import { defineQuery, defineSignal, proxyActivities, setHandler } from '@temporalio/workflow';

const {
  executeCoordinatedIssueActivity,
  syncBoardResultActivity,
  reconcileBatchActivity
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
