// Loopback-only local Ollama role inference runner (issues #54, #56; T06, T07).
// Enforces /api/show context verification, fresh isolated role sessions, JSON schema output,
// and /api/ps running-context verification. Zero paid or remote fallback.

export class LocalModelError extends Error {}
function fail(reason) { throw new LocalModelError(reason); }

const defaultOllamaUrl = 'http://127.0.0.1:11434';
const maxAllowedContext = 65536;
const minAllowedContext = 8192;

export function assertLoopbackOllamaUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch { fail('Invalid Ollama URL.'); }
  if (parsed.protocol !== 'http:' || (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost'))
    fail('External or non-loopback Ollama host is forbidden (T07).');
  return parsed.origin;
}

export async function defaultFetchJson(url, options = {}, timeoutMs = 300_000) {
  const response = await fetch(url, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) fail('Ollama request failed with HTTP ' + response.status + '.');
  return response.json();
}

export function resolveLocalModelContext(model, details) {
  if (!details || typeof details !== 'object' || details.remote_host || details.remote_model)
    fail('Model details unavailable or indicate a remote model (T07).');
  if (Array.isArray(details.capabilities) && !details.capabilities.includes('completion'))
    fail('Selected model does not support completion.');
  const declared = model.match(/(?:-|:)([0-9]+)k$/i);
  const tagged = declared ? Number(declared[1]) * 1024 : null;
  const parameters = typeof details.parameters === 'string' ? details.parameters : '';
  const lines = parameters.split(/\r?\n/).filter(line => /^\s*num_ctx(?:\s|$)/.test(line));
  const match = lines.length === 1 ? lines[0].match(/^\s*num_ctx\s+(\d+)\s*$/) : null;
  if (lines.length && !match) fail('Model num_ctx parameter is ambiguous or invalid.');
  const configuredContext = match ? Number(match[1]) : null;
  if (tagged !== null && tagged !== configuredContext)
    fail('Model tag context does not match explicit num_ctx configuration.');
  const requestedContext = configuredContext ?? 8192;
  if (!Number.isSafeInteger(requestedContext) || requestedContext < minAllowedContext || requestedContext > maxAllowedContext)
    fail('Requested context outside 8192-65536 local policy.');
  const arch = details.model_info?.['general.architecture'];
  const native = typeof arch === 'string' ? details.model_info?.[arch + '.context_length'] : undefined;
  const nativeContext = Number.isSafeInteger(native) && native > 0 ? native : null;
  if (nativeContext !== null && requestedContext > nativeContext)
    fail('Requested context exceeds model native capacity.');
  return { configuredContext, nativeContext, requestedContext };
}

export function verifyRunningModelContext(model, requestedContext, psInventory) {
  const rows = Array.isArray(psInventory?.models)
    ? psInventory.models.filter(m => m?.name === model || m?.model === model)
    : [];
  if (rows.length !== 1 || rows[0].context_length !== requestedContext)
    fail('Ollama /api/ps did not report exact requested running context.');
  return {
    observedContext: rows[0].context_length,
    modelBytes: Number.isSafeInteger(rows[0].size) ? rows[0].size : null,
    vramBytes: Number.isSafeInteger(rows[0].size_vram) ? rows[0].size_vram : null
  };
}

export const roleSchemas = Object.freeze({
  decompose: {
    type: 'object',
    additionalProperties: false,
    required: ['summary', 'tasks'],
    properties: {
      summary: { type: 'string', minLength: 5, maxLength: 300 },
      tasks: {
        type: 'array',
        minItems: 1,
        maxItems: 4,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['taskId', 'title', 'targetFile', 'instruction'],
          properties: {
            taskId: { type: 'string', minLength: 2, maxLength: 40 },
            title: { type: 'string', minLength: 4, maxLength: 120 },
            targetFile: { type: 'string', minLength: 3, maxLength: 120 },
            instruction: { type: 'string', minLength: 10, maxLength: 400 }
          }
        }
      }
    }
  },
  implement: {
    type: 'object',
    additionalProperties: false,
    required: ['summary', 'commitMessage', 'edits'],
    properties: {
      summary: { type: 'string', minLength: 5, maxLength: 300 },
      commitMessage: { type: 'string', minLength: 5, maxLength: 120 },
      edits: {
        type: 'array',
        minItems: 1,
        maxItems: 2,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['filePath', 'content'],
          properties: {
            filePath: { type: 'string', minLength: 3, maxLength: 120 },
            content: { type: 'string', minLength: 1, maxLength: 16000 }
          }
        }
      }
    }
  },
  review: {
    type: 'object',
    additionalProperties: false,
    required: ['verdict', 'findings', 'securityEscalation'],
    properties: {
      verdict: { type: 'string', enum: ['PASS', 'FAIL'] },
      findings: { type: 'string', minLength: 4, maxLength: 400 },
      securityEscalation: { type: 'boolean' }
    }
  }
});

/**
 * Selects an eligible installed local Qwen model matching the requested workload.
 *
 * @param {string} [ollamaUrl]
 * @param {(url: string, opts?: any, timeoutMs?: number) => Promise<any>} [fetchJson]
 */
export async function selectInstalledQwenModel(ollamaUrl = defaultOllamaUrl, fetchJson = defaultFetchJson) {
  const origin = assertLoopbackOllamaUrl(ollamaUrl);
  const tags = await fetchJson(origin + '/api/tags', {}, 15_000);
  const names = (tags?.models ?? []).map(m => m?.name).filter(n => typeof n === 'string' && /^qwen/i.test(n));
  const preferred = ['qwen3.8:27b-32k', 'qwen3-coder-next:32k', 'qwen3:4b-32k', 'qwen3.5:9b-64k', 'qwen3.8:27b-64k'];
  const found = preferred.find(p => names.includes(p)) ?? names[0];
  if (!found) fail('No eligible local Qwen model installed on Ollama.');
  return found;
}

/**
 * Runs a fresh, single-role structured JSON inference session on local Ollama
 * with /api/show context validation and /api/ps post-run context verification.
 *
 * @param {{ model: string, role: string, systemPrompt: string, userPayload: unknown, schema: object, ollamaUrl?: string, numPredict?: number, timeoutMs?: number, fetchJson?: any }} opts
 */
export async function runRoleInference(opts) {
  const origin = assertLoopbackOllamaUrl(opts.ollamaUrl ?? defaultOllamaUrl);
  const fetchJson = opts.fetchJson ?? defaultFetchJson;
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const numPredict = opts.numPredict ?? 4096;

  const details = await fetchJson(origin + '/api/show', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: opts.model })
  }, 30_000);
  const context = resolveLocalModelContext(opts.model, details);

  let correction = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    const response = await fetchJson(origin + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: opts.model,
        stream: false,
        keep_alive: '5m',
        think: false,
        options: { temperature: 0.1, num_ctx: context.requestedContext, num_predict: numPredict },
        format: opts.schema,
        messages: [
          { role: 'system', content: opts.systemPrompt + correction },
          { role: 'user', content: JSON.stringify(opts.userPayload) }
        ]
      })
    }, timeoutMs);

    if (response?.done !== true || response.model !== opts.model || response.message?.tool_calls?.length ||
        typeof response.message?.content !== 'string')
      fail('Incomplete or unexpected Ollama response for role ' + opts.role + '.');
    if (response.done_reason === 'length')
      fail('Ollama generation hit token limit for role ' + opts.role + '.');

    const ps = await fetchJson(origin + '/api/ps', {}, 15_000);
    const runtime = verifyRunningModelContext(opts.model, context.requestedContext, ps);

    try {
      const parsed = JSON.parse(response.message.content);
      return {
        role: opts.role,
        model: opts.model,
        requestedContext: context.requestedContext,
        observedContext: runtime.observedContext,
        attempt,
        output: parsed
      };
    } catch {
      if (attempt === 2) fail('Ollama did not return valid JSON for role ' + opts.role + '.');
      correction = ' Return ONLY valid JSON matching the schema.';
    }
  }
  fail('Local inference exhausted.');
}
