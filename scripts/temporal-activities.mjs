// Temporal Activity implementations invoked by the @temporalio/worker polling loop (#54, #10).
import { executeReconciliationBatch } from './board-reconcile.mjs';
import { isDispatchableDevelopmentIssue } from './github-event-router.mjs';
import { runCoordinatedMilestone } from './pm-coordinator.mjs';
import { syncExecutionResultToBoard } from './project-board-client.mjs';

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

    async syncBoardResultActivity({ stateDir, repoDir, result }) {
      return await syncExecutionResultToBoard(stateDir ?? defaults.stateDir, result, {
        repoDir: repoDir ?? defaults.repoDir,
        plannerApp: defaults.plannerApp,
        allowTemporaryGhCli: defaults.allowTemporaryGhCli,
        skipGitHub: defaults.skipGitHub,
        commentPoster: defaults.commentPoster
      });
    },

    async reconcileBatchActivity(input) {
      return await executeReconciliationBatch({
        ...input,
        dbPath: input.dbPath ?? defaults.reconcileDbPath,
        authDbPath: input.authDbPath ?? defaults.authDbPath,
        plannerApp: defaults.plannerApp ?? input.plannerApp,
        project: defaults.project ?? input.project
      });
    }
  };
}
