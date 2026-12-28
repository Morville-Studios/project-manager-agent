// Temporal Activity implementations invoked by the @temporalio/worker polling loop (#54, #10).
import { join } from 'node:path';
import { executeReconciliationBatch } from './board-reconcile.mjs';
import { isDispatchableDevelopmentIssue } from './github-event-router.mjs';
import { runCoordinatedMilestone } from './pm-coordinator.mjs';
import { loadOrSyncBoardAsync, syncExecutionResultToBoard } from './project-board-client.mjs';
import { recordConnectionSyncReceipt, resolveConnectionBoardDir } from './project-connection.mjs';
import { pollAndDispatchReadyQueue, updateDispatchRecord } from './temporal-dispatch.mjs';

/**
 * Builds Temporal activities bound to local coordinator & Planner App / board synchronization defaults.
 */
export function createTemporalActivities(defaults = {}) {
  return {
    async executeCoordinatedIssueActivity(input) {
      const issueNumber = Number(input?.issueNumber);
      if (!isDispatchableDevelopmentIssue(issueNumber) && !input?.allowUmbrellaManual && !defaults.allowUmbrellaManual) {
        throw new Error(`Refusing automated duplicate development dispatch for umbrella/subordinate issue #${issueNumber}.`);
      }
      return await runCoordinatedMilestone({
        repoDir: input.repoDir ?? defaults.repoDir,
        repoSlug: input.repoSlug ?? defaults.repoSlug,
        stateDir: input.stateDir ?? defaults.stateDir,
        authDbPath: defaults.authDbPath,
        issueNumber,
        ticketSnapshot: input.ticketSnapshot ?? defaults.ticketSnapshot,
        ollamaUrl: input.ollamaUrl ?? defaults.ollamaUrl,
        temporalHttpUrl: input.temporalHttpUrl ?? defaults.temporalHttpUrl,
        model: input.model ?? defaults.model,
        targetPrefix: input.targetPrefix ?? defaults.targetPrefix ?? '',
        allowUmbrellaManual: Boolean(input.allowUmbrellaManual ?? defaults.allowUmbrellaManual),
        syncBoard: true,
        testRunner: defaults.testRunner
      });
    },

    async syncBoardResultActivity({ stateDir, repoDir, dedupKey, dispatchDbPath, owner, ownerType, repo, result }) {
      const synced = await syncExecutionResultToBoard(stateDir ?? defaults.stateDir, result, {
        repoDir: repoDir ?? defaults.repoDir,
        owner,
        ownerType,
        repo,
        plannerApp: defaults.plannerApp,
        allowTemporaryGhCli: defaults.allowTemporaryGhCli,
        skipGitHub: defaults.skipGitHub,
        commentPoster: defaults.commentPoster
      });
      if (dedupKey && dispatchDbPath) {
        const finalStatus = result?.status === 'ready_for_chief_review' ? 'completed' : 'escalated';
        try {
          updateDispatchRecord(dispatchDbPath, dedupKey, { status: finalStatus, result });
        } catch { /* non-fatal if dispatch record already closed */ }
      }
      return synced;
    },

    async reconcileBatchActivity(input) {
      return await executeReconciliationBatch({
        ...input,
        dbPath: input.dbPath ?? defaults.reconcileDbPath,
        authDbPath: input.authDbPath ?? defaults.authDbPath,
        plannerApp: defaults.plannerApp ?? input.plannerApp,
        project: defaults.project ?? input.project
      });
    },

    async syncProjectConnectionActivity({ connection, rootStateDir }) {
      const baseStateDir = rootStateDir ?? defaults.stateDir;
      const boardStateDir = resolveConnectionBoardDir(baseStateDir, connection);
      const connectionsDbPath = defaults.connectionsDbPath ?? join(baseStateDir, 'project-connections.sqlite');
      const dispatchDbPath = defaults.dispatchDbPath ?? join(baseStateDir, 'temporal-dispatch.sqlite');

      if (connection.autoDispatchReady !== false) {
        const polled = await pollAndDispatchReadyQueue({
          stateDir: boardStateDir,
          repoDir: connection.localRepoDir,
          dbPath: dispatchDbPath,
          temporalAddress: defaults.temporalAddress ?? '127.0.0.1:7233',
          plannerApp: defaults.plannerApp,
          allowTemporaryGhCli: defaults.allowTemporaryGhCli ?? true,
          skipGitHub: defaults.skipGitHub ?? false,
          issueFetcher: defaults.issueFetcher,
          owner: connection.owner,
          ownerType: connection.ownerType,
          projectNumber: connection.projectNumber,
          repo: connection.repo,
          connectionId: connection.connectionId
        });
        recordConnectionSyncReceipt(connectionsDbPath, connection.connectionId, {
          mode: polled.boardMode,
          note: polled.githubSyncNote,
          itemCount: polled.totalItems
        });
        return {
          syncedAt: Date.now(),
          boardMode: polled.boardMode,
          authSource: polled.authSource,
          githubSyncNote: polled.githubSyncNote,
          totalItems: polled.totalItems,
          readyCount: polled.readyCount,
          dispatchedIssues: polled.dispatched.map(d => d.issueNumber),
          deduplicatedCount: polled.skippedDuplicates.length
        };
      }

      const board = await loadOrSyncBoardAsync(boardStateDir, {
        repoDir: connection.localRepoDir,
        plannerApp: defaults.plannerApp,
        allowTemporaryGhCli: defaults.allowTemporaryGhCli ?? true,
        skipGitHub: defaults.skipGitHub ?? false,
        issueFetcher: defaults.issueFetcher,
        owner: connection.owner,
        ownerType: connection.ownerType,
        projectNumber: connection.projectNumber,
        repo: connection.repo,
        force: true
      });
      const totalItems = Object.keys(board.items ?? {}).length;
      recordConnectionSyncReceipt(connectionsDbPath, connection.connectionId, {
        mode: board.mode,
        note: board.githubSyncNote,
        itemCount: totalItems
      });
      return {
        syncedAt: Date.now(),
        boardMode: board.mode,
        authSource: board.authSource,
        githubSyncNote: board.githubSyncNote,
        totalItems,
        readyCount: board.reconciled.dispatchableReadyQueue.length,
        dispatchedIssues: [],
        deduplicatedCount: 0
      };
    }
  };
}
