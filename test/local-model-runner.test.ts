import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertLoopbackOllamaUrl,
  resolveLocalModelContext,
  roleSchemas,
  runRoleInference,
  verifyRunningModelContext
} from '../scripts/local-model-runner.mjs';
import {
  applyBoundedWorkspaceEdits,
  createIsolatedWorkspace,
  destroyIsolatedWorkspace
} from '../scripts/isolated-workspace.mjs';

test('local-model-runner enforces loopback-only Ollama, context tags, and /api/ps verification', async () => {
  assert.throws(() => assertLoopbackOllamaUrl('https://api.openai.com'), /non-loopback/);
  assert.throws(() => assertLoopbackOllamaUrl('http://192.168.1.50:11434'), /non-loopback/);
  assert.equal(assertLoopbackOllamaUrl('http://127.0.0.1:11434'), 'http://127.0.0.1:11434');

  assert.throws(() => resolveLocalModelContext('qwen3.8:27b-32k', { remote_host: 'cloud' }), /remote model/);
  assert.throws(() => resolveLocalModelContext('qwen3.8:27b-32k', { parameters: 'num_ctx 8192' }), /does not match/);
  assert.throws(() => verifyRunningModelContext('qwen3.8:27b-32k', 32768, { models: [{ name: 'qwen3.8:27b-32k', context_length: 8192 }] }), /exact requested running context/);

  const mockFetch = async (url: string) => {
    if (url.endsWith('/api/show')) {
      return { capabilities: ['completion'], parameters: 'num_ctx 32768', model_info: { 'general.architecture': 'qwen', 'qwen.context_length': 131072 } };
    }
    if (url.endsWith('/api/chat')) {
      return { done: true, model: 'qwen3.8:27b-32k', done_reason: 'stop', message: { content: '{"verdict":"PASS","findings":"All checks pass","securityEscalation":false}' } };
    }
    if (url.endsWith('/api/ps')) {
      return { models: [{ name: 'qwen3.8:27b-32k', context_length: 32768, size: 1000, size_vram: 1000 }] };
    }
    throw new Error('Unexpected URL');
  };

  const res = await runRoleInference({
    model: 'qwen3.8:27b-32k',
    role: 'qa',
    systemPrompt: 'Review',
    userPayload: { diff: 'x' },
    schema: roleSchemas.review,
    fetchJson: mockFetch
  });
  assert.equal(res.output.verdict, 'PASS');
  assert.equal(res.observedContext, 32768);
});

test('isolated-workspace strips origin, blocks protected paths and traversal, and commits allowed edits', () => {
  const ws = createIsolatedWorkspace(process.cwd());
  try {
    const remotes = execFileSync('git', ['remote'], { cwd: ws.workspaceDir, encoding: 'utf8' }).trim();
    assert.equal(remotes, '');

    for (const forbidden of ['../escape.md', 'AGENTS.md', '.github/workflows/ci.yml', 'scripts/broker-service.mjs', 'package.json']) {
      assert.throws(() => applyBoundedWorkspaceEdits(ws.workspaceDir, [{ filePath: forbidden, content: 'bad' }], 'test'), /forbidden|traversal|Invalid/);
    }

    symlinkSync('/etc/passwd', join(ws.workspaceDir, 'docs/examples/sym.md'));
    assert.throws(() => applyBoundedWorkspaceEdits(ws.workspaceDir, [{ filePath: 'docs/examples/sym.md', content: 'bad' }], 'test'), /Symlink/);

    const committed = applyBoundedWorkspaceEdits(ws.workspaceDir, [{ filePath: 'docs/examples/isolated-test.md', content: '# Isolated\nOk\n' }], 'docs: test isolated edit');
    assert.match(committed.commitSha, /^[0-9a-f]{40}$/);
    assert.notEqual(committed.commitSha, ws.baseSha);
    assert.deepEqual(committed.changedFiles, ['docs/examples/isolated-test.md']);
  } finally {
    destroyIsolatedWorkspace(ws.parentDir);
  }
});
