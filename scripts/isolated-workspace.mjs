// Isolated disposable git workspace execution for local AI development (issues #54, #56).
// Clones into tmpdir(), strips origin remote so pushes are impossible, restricts edits
// to non-protected relative paths, runs bounded npm test, and captures commit SHA + diff.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

export class WorkspaceIsolationError extends Error {}
function deny(reason) { throw new WorkspaceIsolationError(reason); }

const forbiddenPrefixes = [
  '.git',
  '.github',
  '.ai-box',
  'node_modules',
  'scripts/broker-',
  'scripts/credential-',
  'scripts/sec002-',
  'scripts/policy-check',
  'scripts/governance-gates',
  'scripts/review-audit-store',
  'scripts/project-connection',
  'scripts/local-orchestrator',
  'scripts/isolated-workspace',
  'scripts/local-model-runner'
];
const forbiddenExact = new Set(['AGENTS.md', 'SECURITY.md', 'CONTRIBUTING.md', 'package.json', 'package-lock.json']);
const maxEditFiles = 3;
const maxFileBytes = 32768;

function git(cwd, args, timeoutMs = 30_000) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp', LC_ALL: 'C' }
  }).trim();
}

function assertAllowedRelativePath(workspaceDir, rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.startsWith('/') || rawPath.includes('\0') || rawPath.includes('\\'))
    deny('Invalid relative filePath.');
  const normalized = rawPath.replace(/^\.\//, '');
  if (normalized.split('/').some(seg => seg === '..' || seg === '.'))
    deny('Path traversal segment is forbidden.');
  if (forbiddenExact.has(normalized) || forbiddenPrefixes.some(p => normalized === p || normalized.startsWith(p)))
    deny('Modification of protected file or security control is forbidden: ' + normalized);

  const rootReal = realpathSync(workspaceDir);
  const target = resolve(rootReal, normalized);
  const rel = relative(rootReal, target);
  if (!rel || rel.startsWith('..') || rel.startsWith('/'))
    deny('Resolved path escapes isolated workspace.');

  // Verify no existing parent directory or target is a symlink.
  const parts = rel.split('/');
  let cur = rootReal;
  for (const part of parts) {
    cur = join(cur, part);
    if (existsSync(cur) && lstatSync(cur).isSymbolicLink())
      deny('Symlink detected inside isolated workspace target path.');
  }
  return { normalized: rel, fullPath: target };
}

/**
 * Creates a disposable isolated git clone workspace with origin removed.
 *
 * @param {string} sourceRepoDir
 */
export function createIsolatedWorkspace(sourceRepoDir) {
  const parent = mkdtempSync(join(tmpdir(), 'pma-isolated-ws-'));
  chmodSync(parent, 0o700);
  const workspaceDir = join(parent, 'repo');
  execFileSync('git', ['clone', '--no-hardlinks', '--quiet', sourceRepoDir, workspaceDir], {
    encoding: 'utf8',
    timeout: 60_000,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp', LC_ALL: 'C' }
  });
  git(workspaceDir, ['remote', 'remove', 'origin']);
  git(workspaceDir, ['config', 'user.name', 'Ultron Morville']);
  git(workspaceDir, ['config', 'user.email', 'ultron.morville@gmail.com']);
  const srcNodeModules = join(resolve(sourceRepoDir), 'node_modules');
  if (existsSync(srcNodeModules) && !existsSync(join(workspaceDir, 'node_modules'))) {
    symlinkSync(srcNodeModules, join(workspaceDir, 'node_modules'), 'dir');
  }
  const baseSha = git(workspaceDir, ['rev-parse', 'HEAD']);
  return { parentDir: parent, workspaceDir, baseSha };
}

/**
 * Applies bounded file edits inside the isolated workspace and creates a local commit.
 *
 * @param {string} workspaceDir
 * @param {Array<{ filePath: string, content: string }>} edits
 * @param {string} commitMessage
 */
export function applyBoundedWorkspaceEdits(workspaceDir, edits, commitMessage) {
  if (!Array.isArray(edits) || edits.length < 1 || edits.length > maxEditFiles)
    deny('Edits must contain between 1 and ' + maxEditFiles + ' files.');
  if (typeof commitMessage !== 'string' || !commitMessage.trim())
    deny('Non-empty commitMessage is required.');

  const changedFiles = [];
  for (const edit of edits) {
    if (!edit || typeof edit.content !== 'string' || Buffer.byteLength(edit.content, 'utf8') > maxFileBytes)
      deny('Invalid or oversized edit content.');
    const { normalized, fullPath } = assertAllowedRelativePath(workspaceDir, edit.filePath);
    mkdirSync(dirname(fullPath), { recursive: true, mode: 0o755 });
    writeFileSync(fullPath, edit.content, 'utf8');
    changedFiles.push(normalized);
  }

  git(workspaceDir, ['add', '--', ...changedFiles]);
  const staged = git(workspaceDir, ['diff', '--cached', '--name-only']);
  if (!staged) deny('Bounded edits produced no repository changes.');
  git(workspaceDir, ['commit', '-m', commitMessage.replace(/[\r\n]+/g, ' ').slice(0, 120)]);
  const commitSha = git(workspaceDir, ['rev-parse', 'HEAD']);
  const diff = git(workspaceDir, ['show', '--format=', '--unified=3', commitSha]).slice(0, 12000);
  return { commitSha, changedFiles, diff };
}

/**
 * Executes `npm test` inside the isolated workspace with sanitized environment.
 *
 * @param {string} workspaceDir
 * @param {{ timeoutMs?: number }} [opts]
 */
export function runIsolatedTests(workspaceDir, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const cleanEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: workspaceDir,
    LC_ALL: 'C'
  };
  try {
    const stdout = execFileSync('npm', ['test', '--silent'], {
      cwd: workspaceDir,
      encoding: 'utf8',
      timeout: timeoutMs,
      env: cleanEnv
    });
    const summaryLine = stdout.split('\n').filter(l => /pass|fail|tests /i.test(l)).slice(-4).join(' | ');
    return { passed: true, exitCode: 0, summary: summaryLine || 'npm test passed', outputTail: stdout.slice(-2000) };
  } catch (error) {
    const raw = String(error?.stdout ?? '') + '\n' + String(error?.stderr ?? '');
    const relevant = raw.split('\n').filter(l => !l.trimStart().startsWith('✔')).join('\n');
    return { passed: false, exitCode: error?.status ?? 1, summary: 'npm test failed', outputTail: (relevant || raw).slice(-2000) };
  }
}

export function destroyIsolatedWorkspace(parentDir) {
  if (typeof parentDir === 'string' && parentDir.includes('pma-isolated-ws-')) {
    rmSync(parentDir, { recursive: true, force: true });
  }
}
