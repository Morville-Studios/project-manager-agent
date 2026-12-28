// Deterministic repository & PR policy enforcement (#8, #10, #18; GOV-005, GOV-006, T05, T08).
// Validates Conventional Commits, mandatory existing issue traceability, ban on auto-closing
// keywords, AI-BOX public terminology hygiene, and protected security-boundary path flagging.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const allowedCommitTypes = Object.freeze([
  'feat', 'fix', 'docs', 'refactor', 'test', 'ci', 'build', 'perf', 'chore', 'revert'
]);

const conventionalTitleRe = /^(feat|fix|docs|refactor|test|ci|build|perf|chore|revert)(\([a-z0-9._/-]+\))?!?:\s+\S.{2,140}$/;
const autoCloseKeywordRe = /\b(close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)\s+(?:https?:\/\/github\.com\/[^\s/]+\/[^\s/]+\/issues\/|#)(\d+)\b/gi;
const issueRefRe = /(?:^|[\s([,;])#([1-9]\d*)\b|https?:\/\/github\.com\/Morville-Studios\/project-manager-agent\/issues\/([1-9]\d*)\b/g;

// Protected paths requiring explicit owner security review when touched in a PR (T08, GOV-006).
export const protectedPolicyPaths = Object.freeze([
  '.github/',
  'AGENTS.md',
  'SECURITY.md',
  'CONTRIBUTING.md',
  'docs/security/threat-model.md',
  'scripts/broker-',
  'scripts/credential-',
  'scripts/communication-broker.mjs',
  'scripts/sec002-',
  'scripts/policy-check.mjs',
  'scripts/governance-gates.mjs'
]);

// Disallowed host-specific machine names or local user paths in public docs (#18).
const forbiddenPublicDocPatterns = [
  { name: 'raw_host_alias_ultron_ai', re: /\bultron-ai\b/i },
  { name: 'local_home_directory_path', re: /\/home\/[a-z0-9_-]+\//i },
  { name: 'github_token_literal', re: /\b(ghp|ghs|gho|ghu|github_pat)_[A-Za-z0-9_]{16,}\b/ },
  { name: 'pem_private_key_block', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ }
];

export function extractReferencedIssues(text) {
  const found = new Set();
  const input = String(text ?? '');
  for (const m of input.matchAll(issueRefRe)) {
    const num = Number(m[1] ?? m[2]);
    if (Number.isSafeInteger(num) && num > 0) found.add(num);
  }
  return [...found].sort((a, b) => a - b);
}

export function detectAutoClosingKeywords(text) {
  const matches = [];
  const input = String(text ?? '');
  for (const m of input.matchAll(autoCloseKeywordRe)) {
    matches.push(`${m[1]} #${m[2]}`);
  }
  return matches;
}

export function classifyProtectedPathTouches(changedFiles = []) {
  const flagged = [];
  for (const f of changedFiles) {
    const norm = String(f ?? '').replace(/^\.\/+/, '');
    if (protectedPolicyPaths.some(p => norm === p || norm.startsWith(p))) {
      flagged.push(norm);
    }
  }
  return flagged;
}

export function scanPublicContentHygiene(filesWithContent = []) {
  const violations = [];
  for (const entry of filesWithContent) {
    const filePath = String(entry?.filePath ?? '');
    const content = String(entry?.content ?? '');
    const isDoc = filePath === 'README.md' || filePath.startsWith('docs/') || filePath.endsWith('.md');
    for (const rule of forbiddenPublicDocPatterns) {
      if (!isDoc && (rule.name === 'raw_host_alias_ultron_ai' || rule.name === 'local_home_directory_path')) continue;
      if (rule.re.test(content)) {
        violations.push({ filePath, rule: rule.name });
      }
    }
  }
  return violations;
}

/**
 * Deterministically validates PR / change traceability and security gates (GOV-005, GOV-006).
 * Fails closed on missing issue reference, unknown issue IDs (when knownIssueNumbers provided),
 * auto-closing keywords, malformed Conventional Commit title, or secret/terminology violations.
 */
export function evaluatePrPolicy({
  title,
  body = '',
  changedFiles = [],
  filesWithContent = [],
  knownIssueNumbers = null,
  approvedIssueScope = null
} = {}) {
  const errors = [];
  const cleanTitle = String(title ?? '').trim();

  if (!conventionalTitleRe.test(cleanTitle)) {
    errors.push('PR/commit title must follow Conventional Commits: <type>(<scope>): <description>.');
  }

  const autoClosing = [
    ...detectAutoClosingKeywords(cleanTitle),
    ...detectAutoClosingKeywords(body)
  ];
  if (autoClosing.length > 0) {
    errors.push(`Auto-closing issue keywords are prohibited by GOV-005: ${autoClosing.join(', ')}. Use "Related to #N".`);
  }

  const referencedIssues = extractReferencedIssues(`${cleanTitle}\n${body}`);
  if (referencedIssues.length === 0) {
    errors.push('Every PR must reference at least one existing GitHub issue (#N) per GOV-005.');
  }

  if (knownIssueNumbers instanceof Set || Array.isArray(knownIssueNumbers)) {
    const known = knownIssueNumbers instanceof Set ? knownIssueNumbers : new Set(knownIssueNumbers.map(Number));
    const unknown = referencedIssues.filter(n => !known.has(n));
    if (unknown.length > 0) {
      errors.push(`Referenced issue(s) do not exist in repository: ${unknown.map(n => `#${n}`).join(', ')}.`);
    }
  }

  if (approvedIssueScope instanceof Set || Array.isArray(approvedIssueScope)) {
    const allowed = approvedIssueScope instanceof Set ? approvedIssueScope : new Set(approvedIssueScope.map(Number));
    const outOfScope = referencedIssues.filter(n => !allowed.has(n));
    if (outOfScope.length > 0) {
      errors.push(`Referenced issue(s) outside authorized scope: ${outOfScope.map(n => `#${n}`).join(', ')}.`);
    }
  }

  const hygieneViolations = scanPublicContentHygiene(filesWithContent);
  for (const v of hygieneViolations) {
    errors.push(`Public hygiene / secret check failed in ${v.filePath}: ${v.rule}.`);
  }

  const protectedTouches = classifyProtectedPathTouches(changedFiles);

  return {
    passed: errors.length === 0,
    referencedIssues,
    protectedTouches,
    requiresOwnerSecurityReview: protectedTouches.length > 0,
    errors
  };
}

/**
 * Runs local git repository policy verification on tracked markdown/scripts and latest commit/PR metadata.
 */
export function runRepositoryPolicyCheck({
  repoDir = process.cwd(),
  prTitle = process.env.PMA_PR_TITLE ?? '',
  prBody = process.env.PMA_PR_BODY ?? '',
  baseRef = process.env.PMA_BASE_REF ?? ''
} = {}) {
  const trackedDocs = execFileSync('git', ['ls-files', 'README.md', 'CONTRIBUTING.md', 'SECURITY.md', 'AGENTS.md', 'docs/'], {
    cwd: repoDir,
    encoding: 'utf8',
    timeout: 10_000
  }).split('\n').filter(Boolean);

  const filesWithContent = trackedDocs.map(filePath => ({
    filePath,
    content: readFileSync(resolve(repoDir, filePath), 'utf8')
  }));

  const effectiveTitle = prTitle || execFileSync('git', ['log', '-1', '--pretty=%s'], {
    cwd: repoDir,
    encoding: 'utf8',
    timeout: 10_000
  }).trim();
  const effectiveBody = prBody || execFileSync('git', ['log', '-1', '--pretty=%b'], {
    cwd: repoDir,
    encoding: 'utf8',
    timeout: 10_000
  }).trim();

  let changedFiles = [];
  if (baseRef) {
    try {
      changedFiles = execFileSync('git', ['diff', '--name-only', `${baseRef}...HEAD`], {
        cwd: repoDir,
        encoding: 'utf8',
        timeout: 10_000
      }).split('\n').filter(Boolean);
    } catch { /* fallback below */ }
  }
  if (changedFiles.length === 0) {
    try {
      changedFiles = execFileSync('git', ['show', '--pretty=', '--name-only', 'HEAD'], {
        cwd: repoDir,
        encoding: 'utf8',
        timeout: 10_000
      }).split('\n').filter(Boolean);
    } catch { /* ignore */ }
  }

  return evaluatePrPolicy({
    title: effectiveTitle,
    body: effectiveBody,
    changedFiles,
    filesWithContent
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = runRepositoryPolicyCheck();
  console.log(JSON.stringify(result, null, 2));
  if (!result.passed) process.exitCode = 1;
}
