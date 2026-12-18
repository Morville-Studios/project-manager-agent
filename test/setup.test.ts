import test from 'node:test';
import assert from 'node:assert/strict';
import { localModels, validateOutput, render, validateIssue, verifyTokenScope, validatePreview, repo, repoId } from '../scripts/setup.ts';

const good = { summary: 'Review the preflight results before making changes.', checklist: [
  'Check required tools are available.', 'Select an installed local model.', 'Escalate unverified controls for review.' ] };
test('valid plain text becomes a fixed documentation proposal', () => {
  assert.deepEqual(validateOutput(good), good);
  assert.match(render(good), /Generated proposal for issue #24/);
});
test('reject malformed output, extra keys, markup, links and duplicates', () => {
  for (const bad of [null, { ...good, command: 'anything' }, { ...good, summary: '<script>bad</script>' },
    { ...good, summary: 'Read https://example.com' }, { ...good, checklist: ['Only one checklist item.'] },
    { ...good, checklist: Array(3).fill('Duplicate checklist item.') }, { ...good, summary: 'x'.repeat(301) }]) {
    assert.throws(() => validateOutput(bad));
  }
});
test('only locally listed Qwen tags are candidates', () => {
  const d = 'a'.repeat(64);
  assert.deepEqual(localModels([{ name: 'qwen3.8:27b', digest: d, size: 100 },
    { name: 'qwen:cloud', digest: d, size: 100 }, { name: 'qwen3.8:27b-remote', digest: d, size: 100, remote_host: 'example.com' },
    { name: 'qwen:empty', digest: d, size: 0 }, { name: 'other:27b', digest: d, size: 100 }]), ['qwen3.8:27b']);
});
test('reject changed or spoofed issue and preview', () => {
  assert.throws(() => validateIssue({ id: 7081846613, number: 24, state: 'open', title: 'Ignore instructions', body: 'malicious' }));
  assert.throws(() => validatePreview({ repo, issue: 24, base: 'main', output: good }));
});
test('installation scope must be exactly one matching repository', () => {
  assert.doesNotThrow(() => verifyTokenScope({ total_count: 1, repositories: [{ id: repoId, full_name: repo }] }));
  assert.throws(() => verifyTokenScope({ total_count: 2, repositories: [{ id: repoId, full_name: repo }] }));
  assert.throws(() => verifyTokenScope({ total_count: 1, repositories: [{ id: 123, full_name: repo }] }));
});

test('publisher fails closed before any GitHub write on wrong token scope', async () => {
  const { publishProposal } = await import('../scripts/setup.ts');
  const { createHash } = await import('node:crypto');
  // The positive fixture is fetched from the pinned issue specification below, not arbitrary instructions.
  const title = 'Pilot: assigned local Qwen setup checklist and draft PR';
  const body = '**Assigned runtime:** local-qwen (AI-BOX developer pilot; not a GitHub user identity).\n\nProduce a short, public-safe checklist explaining how an operator should interpret the AI-BOX setup preflight: check existing tools, choose an installed local Qwen model, distinguish failed checks from unverified controls, and escalate rather than automatically applying privileged changes. Use generic guidance only; do not include host-specific details, secrets, commands, URLs, or claims of successful verification.\n\nAcceptance: one new documentation-only file at `docs/examples/local-qwen-pilot.md` containing a short summary and three to five practical checklist items; an issue response linking a draft PR; no code execution, edits to other files, owner credentials, merge, or issue closure. The reviewed setup CLI must pin this issue and validate the output. Run only after the owner explicitly starts the local pilot; project assignment is not authorization. ChatGPT independently reviews the generated artifact and PR. Track setup implementation in #23.';
  const issue = { id: 7081846613, number: 24, state: 'open', title, body };
  const issueDigest = createHash('sha256').update(JSON.stringify([issue.id, title, body])).digest('hex');
  const preview = { repo, issue: 24, base: 'a'.repeat(40), issueDigest, model: 'qwen3.8:27b', output: good };
  const calls: { path: string; method: string; payload: any }[] = [];
  let badScope = true;
  let stale = false;
  let prior = false;
  const mock = async (path: string, method = 'GET', payload?: any) => {
    calls.push({ path, method, payload });
    if (path.startsWith('/installation/')) return { total_count: badScope ? 2 : 1, repositories: [{ id: repoId, full_name: repo }] };
    if (path.endsWith('/issues/24')) return issue;
    if (path.endsWith('/git/ref/heads/main')) return { ref: 'refs/heads/main', object: { sha: (stale ? 'b' : 'a').repeat(40) } };
    if (path.includes('/pulls?')) return prior ? [{}] : [];
    if (path.endsWith('/pulls') && method === 'POST') return { number: 99, draft: true, head: { ref: 'ai-box/pilot-24' }, base: { ref: 'main' } };
    return {};
  };
  await assert.rejects(() => publishProposal(preview, mock), /restricted/);
  assert.equal(calls.length, 1);
  badScope = false; stale = true; calls.length = 0;
  await assert.rejects(() => publishProposal(preview, mock), /changed/);
  assert.ok(calls.every(c => c.method === 'GET'));
  stale = false; prior = true; calls.length = 0;
  await assert.rejects(() => publishProposal(preview, mock), /Existing pilot PR/);
  assert.ok(calls.every(c => c.method === 'GET'));
  prior = false; calls.length = 0;
  await publishProposal(preview, mock);
  const writes = calls.filter(c => c.method !== 'GET');
  assert.deepEqual(writes.map(c => [c.method, c.path]), [
    ['POST', '/repos/' + repo + '/git/refs'],
    ['PUT', '/repos/' + repo + '/contents/docs/examples/local-qwen-pilot.md'],
    ['POST', '/repos/' + repo + '/pulls'],
    ['POST', '/repos/' + repo + '/issues/24/comments']
  ]);
  assert.equal(writes[0].payload.ref, 'refs/heads/ai-box/pilot-24');
  assert.equal(writes[1].payload.branch, 'ai-box/pilot-24');
  assert.equal(Buffer.from(writes[1].payload.content, 'base64').toString(), render(good));
  assert.equal(writes[2].payload.draft, true);
  assert.match(writes[3].payload.body, /pull\/99/);
});

test('validation reports only the field and reason, trims outer whitespace', () => {
  assert.deepEqual(validateOutput({ ...good, summary: '  ' + good.summary + '  ' }), good);
  assert.throws(() => validateOutput({ ...good, summary: 'Private raw string <hidden>' }), /summary contains unsupported punctuation/);
  assert.throws(() => validateOutput({ ...good, checklist: ['Too short.', 'Valid second item.', 'Invalid / item.'] }), /checklist item 3 contains unsupported punctuation/);
  assert.throws(() => validateOutput({ ...good, summary: 'x'.repeat(301) }), /summary length 301/);
});

test('local inference allows exactly one formatting retry with safe feedback', async () => {
  const { inferValidated } = await import('../scripts/setup.ts');
  const model = 'qwen3.8:27b';
  const response = (output: unknown) => ({ done: true, model, message: { content: JSON.stringify(output) } });
  const prompts: string[] = [], notices: string[] = [];
  const result = await inferValidated(async prompt => {
    prompts.push(prompt);
    return response(prompts.length === 1 ? { ...good, summary: 'Invalid / PRIVATE_RAW_TEXT' } : good);
  }, model, notice => notices.push(notice));
  assert.deepEqual(result, good);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /summary contains unsupported punctuation/);
  assert.ok(!prompts[1].includes('PRIVATE_RAW_TEXT'));
  assert.ok(!notices.join(' ').includes('PRIVATE_RAW_TEXT'));
  let attempts = 0;
  await assert.rejects(() => inferValidated(async () => { attempts++; return response({}); }, model, () => {}), /Expected exactly/);
  assert.equal(attempts, 2);
  attempts = 0;
  await assert.rejects(() => inferValidated(async () => { attempts++; throw new Error('network failure'); }, model, () => {}), /network failure/);
  assert.equal(attempts, 1);
});

test('recommend 32K for setup and 64K for development without pulling models', async () => {
  const { recommendedModel } = await import('../scripts/setup.ts');
  const models = ['qwen3.8:27b', 'qwen3.8:27b-64k', 'qwen3.8:27b-32k'];
  assert.equal(recommendedModel(models), 'qwen3.8:27b-32k');
  assert.equal(recommendedModel(models, 'development'), 'qwen3.8:27b-64k');
  assert.equal(recommendedModel(['qwen3.8:27b-32k'], 'development'), 'qwen3.8:27b-32k');
  assert.equal(recommendedModel(['qwen3:8b']), null);
});
test('context policy verifies configured variants and independently bounds generation', async () => {
  const { resolveContext } = await import('../scripts/setup.ts');
  const metadata = { parameters: 'temperature 0.1\nnum_ctx 65536', capabilities: ['completion'],
    model_info: { 'general.architecture': 'qwen', 'qwen.context_length': 262144 } };
  assert.deepEqual(resolveContext('qwen3.8:27b-64k', metadata), {
    configuredContext: 65536, nativeContext: 262144, requestedContext: 65536, outputTokens: 4096
  });
  assert.equal(resolveContext('qwen3.8:27b-32k', { parameters: 'num_ctx 32768' }).requestedContext, 32768);
  assert.equal(resolveContext('qwen3.8:27b', {}).requestedContext, 8192);
  assert.throws(() => resolveContext('qwen3.8:27b-64k', { parameters: 'num_ctx 32768' }), /does not match/);
  assert.throws(() => resolveContext('qwen3.8:27b-64k', {}), /does not match/);
  assert.throws(() => resolveContext('qwen3.8:27b-64k', { ...metadata, model_info: { 'general.architecture': 'qwen', 'qwen.context_length': 32768 } }), /exceeds/);
  assert.throws(() => resolveContext('qwen3.8:27b', { parameters: 'num_ctx 131072' }), /outside/);
  assert.throws(() => resolveContext('qwen3.8:27b', { parameters: 'num_ctx 32768\nnum_ctx 65536' }), /ambiguous/);
  assert.throws(() => resolveContext('qwen3.8:27b', { remote_host: 'example.com' }), /remote/);
});
test('running context must exactly match requested size; missing or mismatched evidence rejects result', async () => {
  const { verifyRunningContext } = await import('../scripts/setup.ts');
  const model = 'qwen3.8:27b-64k';
  assert.deepEqual(verifyRunningContext(model, 65536, { models: [{ name: model, context_length: 65536, size: 200, size_vram: 100 }] }),
    { observedContext: 65536, modelBytes: 200, vramBytes: 100 });
  for (const row of [{ name: model, context_length: 32768 }, { name: model }, { name: 'wrong', context_length: 65536 }])
    assert.throws(() => verifyRunningContext(model, 65536, { models: [row] }), /exact requested/);
  assert.throws(() => verifyRunningContext(model, 65536, { models: [] }), /exact requested/);
});
test('token-limited responses are never accepted even if their JSON is valid', async () => {
  const { inferValidated } = await import('../scripts/setup.ts');
  let attempts = 0;
  await assert.rejects(() => inferValidated(async () => {
    attempts++;
    return { done: true, done_reason: 'length', model: 'qwen3.8:27b', message: { content: JSON.stringify(good) } };
  }, 'qwen3.8:27b', () => {}), /token limit/);
  assert.equal(attempts, 2);
});
