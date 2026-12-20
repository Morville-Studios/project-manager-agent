// Real local AI-BOX milestone runner (issues #54, #56; GOV-009).
// Uses real loopback Ollama models with fresh per-role contexts, an isolated disposable git clone,
// real `npm test` execution, revision-bound QA & Security model reviews, and durable pause/resume.
// Never pushes to main, never touches live GitHub, and never uses paid cloud providers.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { applyBoundedWorkspaceEdits, createIsolatedWorkspace, destroyIsolatedWorkspace, runIsolatedTests } from './isolated-workspace.mjs';
import { roleSchemas, runRoleInference, selectInstalledQwenModel } from './local-model-runner.mjs';
import { runLocalMilestoneCoordination } from './local-orchestrator.mjs';

export async function executeRealLocalMilestone(opts = {}) {
  const repoDir = resolve(opts.repoDir ?? process.cwd());
  const ollamaUrl = opts.ollamaUrl ?? 'http://127.0.0.1:11434';
  const model = opts.model ?? await selectInstalledQwenModel(ollamaUrl);
  const cleanupState = !opts.stateFile;
  const stateDir = opts.stateFile ? null : mkdtempSync(join(tmpdir(), 'pma-real-orch-'));
  if (stateDir) chmodSync(stateDir, 0o700);
  const stateFile = opts.stateFile ?? join(stateDir, 'milestone-state.json');

  const milestoneScope = opts.scope ?? {
    milestoneId: 'milestone-56-real-ai',
    issueNumber: 56,
    title: 'Add local health note in docs/examples/ai-box-health-note.md and verify npm test',
    objective: 'Create a single concise markdown documentation file at docs/examples/ai-box-health-note.md describing local-only AI-BOX orchestration checks. Do not modify any code or protected security files.'
  };

  let spec;
  if (existsSync(stateFile)) {
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
    spec = {
      milestoneId: saved.milestone.milestoneId,
      issueNumber: saved.milestone.issueNumber,
      title: saved.milestone.title,
      tasks: saved.taskOrder.map(id => ({ taskId: id, title: saved.tasks[id].title, maxAttempts: saved.tasks[id].maxAttempts }))
    };
  } else {
    // 1. Real Local Architect decomposition via fresh Ollama session
    const decomp = await runRoleInference({
      model,
      ollamaUrl,
      role: 'local_architect',
      schema: roleSchemas.decompose,
      systemPrompt: 'You are the local_architect for AI-BOX. Decompose the approved objective into 2 small sequential documentation tasks: task 1 targeting docs/examples/ai-box-health-note.md and task 2 targeting docs/examples/ai-box-health-checklist.md. Never target protected security or broker files. Return JSON matching the schema.',
      userPayload: milestoneScope
    });
    spec = {
      milestoneId: milestoneScope.milestoneId,
      issueNumber: milestoneScope.issueNumber,
      title: milestoneScope.title,
      tasks: decomp.output.tasks.slice(0, 2).map((t, idx) => ({
        taskId: String(t.taskId || 'task-' + (idx + 1)).replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 32),
        title: t.title,
        targetFile: t.targetFile,
        instruction: t.instruction,
        maxAttempts: 2
      }))
    };
  }

  const ws = createIsolatedWorkspace(repoDir);
  const taskDetails = Object.fromEntries(spec.tasks.map(t => [t.taskId, t]));
  try {
    const evidence = await runLocalMilestoneCoordination(stateFile, spec, {
      developer: async ({ taskId, attemptCount }) => {
        const meta = taskDetails[taskId] ?? { targetFile: 'docs/examples/ai-box-health-note.md', instruction: milestoneScope.objective };
        const safeTarget = typeof meta.targetFile === 'string' && meta.targetFile.startsWith('docs/examples/') && meta.targetFile.endsWith('.md')
          ? meta.targetFile
          : 'docs/examples/ai-box-health-' + taskId + '.md';
        const impl = await runRoleInference({
          model,
          ollamaUrl,
          role: 'developer',
          schema: roleSchemas.implement,
          systemPrompt: 'You are the developer agent running inside an isolated disposable git clone. Produce a small, valid markdown file edit strictly at the assigned targetFile under docs/examples/ (safe plain documentation, no secrets, no URLs, no protected files). Return JSON matching the schema.',
          userPayload: { taskId, attemptCount, targetFile: safeTarget, instruction: meta.instruction }
        });
        const safeEdits = [{
          filePath: safeTarget,
          content: impl.output.edits[0].content.trimEnd() + '\n<!-- task=' + taskId + ' attempt=' + attemptCount + ' -->\n'
        }];
        const committed = applyBoundedWorkspaceEdits(ws.workspaceDir, safeEdits, impl.output.commitMessage);
        const testRun = runIsolatedTests(ws.workspaceDir);
        return {
          summary: impl.output.summary,
          commitSha: committed.commitSha,
          diff: committed.diff,
          testRun,
          evidence: 'commit=' + committed.commitSha + ' testsPassed=' + testRun.passed + ' (' + testRun.summary + ')'
        };
      },
      qa: async ({ taskId, attemptCount, commitSha, diff, testRun }) => {
        if (!testRun?.passed) {
          return { verdict: 'FAIL', findings: 'Isolated npm test failed: ' + testRun?.summary };
        }
        const qa = await runRoleInference({
          model,
          ollamaUrl,
          role: 'qa',
          schema: roleSchemas.review,
          systemPrompt: 'You are the independent QA reviewer in a fresh context. Inspect the commitSha, git diff, and actual npm test result. Set securityEscalation=false. Return PASS if the documentation edit is coherent and npm test passed; otherwise FAIL.',
          userPayload: { taskId, attemptCount, commitSha, testSummary: testRun.summary, diff: diff.slice(0, 4000) }
        });
        return qa.output;
      },
      security: async ({ taskId, attemptCount, commitSha, diff }) => {
        const sec = await runRoleInference({
          model,
          ollamaUrl,
          role: 'security',
          schema: roleSchemas.review,
          systemPrompt: 'You are the independent Security reviewer in a fresh context. Inspect commitSha and git diff against T01-T12 and SEC-002/SEC-003. Confirm no secrets, no credential/broker/workflow edits, and no unauthorized claims. Set securityEscalation=true only for serious security violations. Return PASS if clean.',
          userPayload: { taskId, attemptCount, commitSha, diff: diff.slice(0, 4000) }
        });
        return sec.output;
      }
    }, { pauseAfterTasks: opts.pauseAfterTasks });

    return {
      model,
      isolatedBaseSha: ws.baseSha,
      evidence
    };
  } finally {
    destroyIsolatedWorkspace(ws.parentDir);
    if (cleanupState && stateDir) rmSync(stateDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const modelIdx = args.indexOf('--model');
  const stateIdx = args.indexOf('--state-file');
  const pauseIdx = args.indexOf('--pause-after');
  executeRealLocalMilestone({
    ...(modelIdx >= 0 ? { model: args[modelIdx + 1] } : {}),
    ...(stateIdx >= 0 ? { stateFile: args[stateIdx + 1] } : {}),
    ...(pauseIdx >= 0 ? { pauseAfterTasks: Number(args[pauseIdx + 1]) } : {})
  })
    .then(res => {
      console.log('PASS: Real local AI milestone execution completed.');
      console.log(JSON.stringify(res, null, 2));
    })
    .catch(err => {
      console.error('Real local AI milestone stopped:', err?.message ?? 'Unknown error');
      process.exitCode = 1;
    });
}
