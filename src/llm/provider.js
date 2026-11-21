/**
 * OpenAI-compatible LLM client for local (vLLM, Ollama) and hosted (OpenRouter) providers.
 * Pure browser-compatible ES module with zero Node-only dependencies.
 */

export const PROVIDER_PRESETS = Object.freeze({
  vllm: Object.freeze({
    id: 'vllm',
    label: 'vLLM (Local)',
    baseUrl: 'http://127.0.0.1:8000/v1',
    model: 'huihui-gemma-4-e4b-it-abliterated',
    apiKey: 'sk-vllm',
  }),
  openrouter: Object.freeze({
    id: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: '',
    apiKey: '',
    extraHeaders: Object.freeze({
      'X-Title': 'Below the Root (LLM Fork)',
    }),
  }),
  ollama: Object.freeze({
    id: 'ollama',
    label: 'Ollama (Local)',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'gemma4:e4b',
    apiKey: 'ollama',
  }),
  custom: Object.freeze({
    id: 'custom',
    label: 'OpenAI-Compatible',
    baseUrl: '',
    model: '',
    apiKey: '',
  }),
});

const THINK_BLOCK_PATTERNS = [
  /<think>[\s\S]*?<\/think>/gi,
  /<thought>[\s\S]*?<\/thought>/gi,
  /<\|thought\|>[\s\S]*?<\|thought\|>/gi,
  /<\|channel>thought[\s\S]*?<channel\|>/gi,
];

const UNCLOSED_THINK_PATTERN = /<(?:think|thought|\|thought\||\|channel>thought)[\s\S]*$/i;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Validate that an LLM endpoint URL uses HTTPS for remote hosts (plain HTTP is allowed
 * only on loopback addresses to prevent accidental cleartext API key transmission).
 * @param {string} baseUrl
 */
export function assertSafeBaseUrl(baseUrl) {
  const raw = String(baseUrl ?? '').trim();
  if (!raw) throw new Error('Provider baseUrl is required');
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Provider baseUrl must be a valid URL');
  }
  if (parsed.protocol === 'https:') {
    return raw.replace(/\/+$/, '');
  }
  if (parsed.protocol === 'http:') {
    if (LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      return raw.replace(/\/+$/, '');
    }
    throw new Error('Remote LLM endpoints must use HTTPS (HTTP is allowed only for localhost / 127.0.0.1 / [::1])');
  }
  throw new Error(`Unsupported provider URL protocol: ${parsed.protocol}`);
}

/**
 * Normalize a provider configuration by merging a preset with explicit overrides.
 * @param {object} [overrides]
 */
export function createProfile(overrides = {}) {
  const key = overrides.preset ?? overrides.id ?? 'vllm';
  const preset = PROVIDER_PRESETS[key] ?? PROVIDER_PRESETS.custom;
  const baseUrl = String(overrides.baseUrl ?? preset.baseUrl ?? '').replace(/\/+$/, '');
  return {
    id: overrides.id ?? preset.id,
    label: overrides.label ?? preset.label,
    baseUrl,
    model: overrides.model ?? preset.model ?? '',
    apiKey: overrides.apiKey ?? preset.apiKey ?? '',
    extraHeaders: {
      ...(preset.extraHeaders ?? {}),
      ...(overrides.extraHeaders ?? {}),
    },
  };
}

/**
 * Remove model reasoning tags (DeepSeek, Qwen, Gemma thought blocks) from visible text.
 * @param {string} text
 */
export function stripThinking(text) {
  let out = String(text ?? '');
  for (const pattern of THINK_BLOCK_PATTERNS) {
    out = out.replace(pattern, '');
  }
  out = out.replace(UNCLOSED_THINK_PATTERN, '');
  return out.trim();
}

function extractContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
    .join('');
}

function extractReasoningText(container) {
  if (!container || typeof container !== 'object') return '';
  const direct = container.reasoning_content ?? container.reasoning;
  if (typeof direct === 'string' && direct.length > 0) return direct;
  if (Array.isArray(container.reasoning_details)) {
    return container.reasoning_details
      .map((item) => (typeof item?.text === 'string' ? item.text : typeof item?.summary === 'string' ? item.summary : ''))
      .filter(Boolean)
      .join('');
  }
  return '';
}

const STREAM_OPEN_TAGS = ['<think>', '<thought>', '<|thought|>', '<|channel>thought'];
const STREAM_CLOSE_TAGS = ['</think>', '</thought>', '<|thought|>', '<channel|>'];

/**
 * Stateful streaming filter that suppresses `<think>...</think>` / `<|channel>thought...<channel|>` spans.
 */
export function createThinkStreamFilter() {
  let buffer = '';
  let insideIndex = -1;
  let visible = '';

  function matchPrefixLength(text, tags) {
    for (let i = Math.min(text.length, 24); i > 0; i--) {
      const tail = text.slice(-i).toLowerCase();
      if (tags.some((tag) => tag.startsWith(tail))) return i;
    }
    return 0;
  }

  return {
    push(chunk) {
      if (!chunk) return '';
      buffer += chunk;
      let emitted = '';
      while (buffer.length > 0) {
        if (insideIndex >= 0) {
          const closeTag = STREAM_CLOSE_TAGS[insideIndex];
          const closePos = buffer.toLowerCase().indexOf(closeTag);
          if (closePos < 0) {
            const keep = Math.max(0, closeTag.length - 1);
            if (buffer.length > keep) buffer = buffer.slice(-keep);
            break;
          }
          buffer = buffer.slice(closePos + closeTag.length);
          insideIndex = -1;
          continue;
        }
        const lower = buffer.toLowerCase();
        let nextPos = -1;
        let nextTagIdx = -1;
        for (let i = 0; i < STREAM_OPEN_TAGS.length; i++) {
          const pos = lower.indexOf(STREAM_OPEN_TAGS[i]);
          if (pos >= 0 && (nextPos < 0 || pos < nextPos)) {
            nextPos = pos;
            nextTagIdx = i;
          }
        }
        if (nextPos >= 0) {
          emitted += buffer.slice(0, nextPos);
          buffer = buffer.slice(nextPos + STREAM_OPEN_TAGS[nextTagIdx].length);
          insideIndex = nextTagIdx;
          continue;
        }
        const hold = matchPrefixLength(buffer, STREAM_OPEN_TAGS);
        const safe = hold > 0 ? buffer.slice(0, -hold) : buffer;
        emitted += safe;
        buffer = hold > 0 ? buffer.slice(-hold) : '';
        break;
      }
      visible += emitted;
      return emitted;
    },
    flush() {
      const tail = insideIndex >= 0 ? '' : buffer;
      buffer = '';
      insideIndex = -1;
      visible += tail;
      return { tail, fullText: visible.trim() };
    },
  };
}

function buildHeaders(profile) {
  const headers = {
    'Content-Type': 'application/json',
    ...(profile.extraHeaders ?? {}),
  };
  if (profile.apiKey) {
    headers.Authorization = `Bearer ${profile.apiKey}`;
  }
  return headers;
}

function withTimeoutSignal(parentSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort(parentSignal.reason);
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort(parentSignal.reason);
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = timeoutMs > 0
    ? setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`LLM request timed out after ${timeoutMs}ms`));
    }, timeoutMs)
    : null;
  return {
    signal: controller.signal,
    wasTimedOut: () => timedOut,
    cleanup() {
      if (timer) clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
}

async function extractHttpError(response) {
  const raw = await response.text().catch(() => '');
  let detail = raw.trim();
  try {
    const parsed = JSON.parse(raw);
    detail = parsed?.error?.message ?? parsed?.message ?? detail;
  } catch {
    // Keep raw text snippet when response body is non-JSON.
  }
  const suffix = detail ? `: ${detail.slice(0, 300)}` : '';
  return new Error(`LLM HTTP ${response.status}${suffix}`);
}

async function readSseCompletion(response, onDelta) {
  if (!response.body) throw new Error('Streaming response body is empty');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const filter = createThinkStreamFilter();
  let pending = '';
  let reasoning = '';
  let model = '';
  let finishReason = null;
  let usage = null;

  const processLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    const parsed = JSON.parse(payload);
    if (parsed.error) throw new Error(parsed.error.message || 'Streaming LLM error');
    if (parsed.model) model = parsed.model;
    if (parsed.usage) usage = parsed.usage;
    const choice = parsed.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta ?? {};
    const reasonPiece = extractReasoningText(delta);
    if (reasonPiece) reasoning += reasonPiece;
    const contentPiece = extractContentText(delta.content);
    if (contentPiece.length > 0) {
      const cleanDelta = filter.push(contentPiece);
      if (cleanDelta && onDelta) onDelta(cleanDelta);
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    pending += decoder.decode(value, { stream: true });
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? '';
    for (const line of lines) processLine(line);
  }
  pending += decoder.decode();
  if (pending.trim()) processLine(pending);

  const { tail, fullText } = filter.flush();
  if (tail && onDelta) onDelta(tail);
  return {
    text: stripThinking(fullText),
    reasoning: reasoning.trim(),
    model,
    finishReason,
    usage,
    raw: null,
  };
}

/**
 * Send an OpenAI-compatible chat completion request (streaming or unary).
 * @param {object} profile
 * @param {object} options
 */
export async function chatCompletion(profile, options = {}) {
  const {
    messages,
    temperature = 0.7,
    maxTokens = 220,
    presencePenalty,
    frequencyPenalty,
    stop,
    responseFormat,
    extraBody,
    stream = false,
    timeoutMs = 30000,
    onDelta,
    signal,
    fetchFn = globalThis.fetch,
  } = options;

  const baseUrl = assertSafeBaseUrl(profile?.baseUrl);
  if (!profile?.model) throw new Error('Provider model is required');
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error('At least one chat message is required');
  }
  if (typeof fetchFn !== 'function') throw new Error('fetch implementation is required');

  const body = {
    model: profile.model,
    messages,
    temperature,
    max_tokens: maxTokens,
    stream: Boolean(stream),
    ...(typeof presencePenalty === 'number' ? { presence_penalty: presencePenalty } : {}),
    ...(typeof frequencyPenalty === 'number' ? { frequency_penalty: frequencyPenalty } : {}),
    ...(stop ? { stop } : {}),
    ...(responseFormat ? { response_format: responseFormat } : {}),
    ...(extraBody ?? {}),
  };

  const guard = withTimeoutSignal(signal, timeoutMs);
  try {
    const response = await fetchFn(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: buildHeaders(profile),
      body: JSON.stringify(body),
      signal: guard.signal,
    });
    if (!response.ok) throw await extractHttpError(response);

    if (stream) return await readSseCompletion(response, onDelta);

    const parsed = await response.json();
    const choice = parsed?.choices?.[0];
    const message = choice?.message ?? {};
    const text = stripThinking(extractContentText(message.content));
    const reasoning = extractReasoningText(message).trim();
    return {
      text,
      reasoning,
      model: parsed.model ?? profile.model,
      finishReason: choice?.finish_reason ?? null,
      usage: parsed.usage ?? null,
      raw: parsed,
    };
  } catch (error) {
    if (guard.wasTimedOut()) {
      throw new Error(`LLM request timed out after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    guard.cleanup();
  }
}

/**
 * Query the provider's OpenAI-compatible `/models` endpoint.
 * @param {object} profile
 * @param {object} [options]
 */
export async function listModels(profile, options = {}) {
  const { timeoutMs = 10000, signal, fetchFn = globalThis.fetch } = options;
  const baseUrl = assertSafeBaseUrl(profile?.baseUrl);
  if (typeof fetchFn !== 'function') throw new Error('fetch implementation is required');
  const guard = withTimeoutSignal(signal, timeoutMs);
  try {
    const response = await fetchFn(`${baseUrl}/models`, {
      method: 'GET',
      headers: buildHeaders(profile),
      signal: guard.signal,
    });
    if (!response.ok) throw await extractHttpError(response);
    const data = await response.json();
    return Array.isArray(data?.data) ? data.data : [];
  } finally {
    guard.cleanup();
  }
}
