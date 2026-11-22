import { chatCompletion } from './provider.js';
import {
  canSpeak,
  canPense,
  getCanonDialog,
  buildSpeakMessages,
  buildPenseMessages,
  buildVictoryMessages,
  CANON_VICTORY_MONOLOGUE,
  parsePenseOutput,
} from './prompt.js';

/**
 * Clean stage directions, accidental speaker prefixes, outer quotes, and extra whitespace.
 * @param {string} text
 * @param {object} [options]
 */
export function sanitizeSpokenReply(text, { speakerName = null } = {}) {
  let clean = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\*[^*\n]{1,60}\*/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const stripQuotes = (str) => {
    const quotePairs = [['"', '"'], ["'", "'"], ['\u201c', '\u201d'], ['\u2018', '\u2019']];
    let out = str;
    let unwrapped = true;
    while (unwrapped) {
      unwrapped = false;
      for (const [open, close] of quotePairs) {
        if (out.startsWith(open) && out.endsWith(close) && out.length >= 2) {
          out = out.slice(open.length, out.length - close.length).trim();
          unwrapped = true;
        }
      }
    }
    return out;
  };

  clean = stripQuotes(clean);
  if (speakerName) {
    const escaped = String(speakerName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    clean = clean.replace(new RegExp(`^(?:the\\s+)?${escaped}\\s*:\\s*`, 'i'), '').trim();
    clean = stripQuotes(clean);
  }
  return clean;
}

async function chatWithLengthRetry(profile, reqOptions, isTextEmpty) {
  let res = await chatCompletion(profile, reqOptions);
  if (res.finishReason === 'length' && isTextEmpty(res) && !reqOptions.signal?.aborted) {
    res = await chatCompletion(profile, {
      ...reqOptions,
      maxTokens: Math.max((reqOptions.maxTokens ?? 1024) * 3, 6144),
    });
  }
  return res;
}

/**
 * Generate an in-character `SPEAK` response from an `npcs.jsonl` JSON node.
 * Falls back cleanly to canonical lines if the LLM is unavailable, errors, or returns empty output.
 * @param {object} npcNode
 * @param {object} options
 */
export async function speakWithNpc(npcNode, options = {}) {
  const {
    prompt = '',
    history = [],
    context = {},
    profile,
    temperature = 0.75,
    maxTokens = 2048,
    presencePenalty = 0.3,
    frequencyPenalty = 0.35,
    stream = false,
    onDelta,
    timeoutMs = 45000,
    signal,
    fetchFn,
  } = options;

  const gatePassed = context.gatePassed ?? true;
  const canon = getCanonDialog(npcNode, gatePassed);
  const fallback = canon.speak.join(' ') || 'NO RESPONSE';

  if (!canSpeak(npcNode)) {
    return {
      ok: true,
      text: fallback,
      fallback,
      usedFallback: false,
      skippedLlm: true,
      branch: canon.branch,
      messages: null,
      model: null,
      usage: null,
      reasoning: '',
      finishReason: null,
      latencyMs: 0,
      error: null,
    };
  }

  const messages = buildSpeakMessages(npcNode, prompt, { ...context, history });
  const started = Date.now();
  const speakerName = npcNode?.name ?? null;
  try {
    const res = await chatWithLengthRetry(
      profile,
      {
        messages,
        temperature,
        maxTokens,
        presencePenalty,
        frequencyPenalty,
        stream,
        onDelta,
        timeoutMs,
        signal,
        fetchFn,
      },
      (r) => !sanitizeSpokenReply(r.text, { speakerName }),
    );
    const text = sanitizeSpokenReply(res.text, { speakerName });
    if (!text) {
      const error = res.finishReason === 'length'
        ? 'LLM exhausted max_tokens while thinking (empty reply)'
        : 'LLM returned an empty spoken reply';
      return {
        ok: false,
        text: fallback,
        fallback,
        usedFallback: true,
        skippedLlm: false,
        branch: canon.branch,
        messages,
        model: res.model,
        usage: res.usage,
        reasoning: res.reasoning,
        finishReason: res.finishReason ?? null,
        latencyMs: Date.now() - started,
        error,
      };
    }
    return {
      ok: true,
      text,
      fallback,
      usedFallback: false,
      skippedLlm: false,
      branch: canon.branch,
      messages,
      model: res.model,
      usage: res.usage,
      reasoning: res.reasoning,
      finishReason: res.finishReason ?? null,
      latencyMs: Date.now() - started,
      error: null,
    };
  } catch (error) {
    return {
      ok: false,
      text: fallback,
      fallback,
      usedFallback: true,
      skippedLlm: false,
      branch: canon.branch,
      messages,
      model: profile?.model ?? null,
      usage: null,
      reasoning: '',
      finishReason: null,
      latencyMs: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Generate a stochastic baseline-anchored `PENSE` read from an `npcs.jsonl` JSON node.
 * @param {object} npcNode
 * @param {object} options
 */
export async function penseAtNpc(npcNode, options = {}) {
  const {
    history = [],
    context = {},
    profile,
    temperature = 0.8,
    maxTokens = 1536,
    timeoutMs = 45000,
    signal,
    fetchFn,
  } = options;

  const gatePassed = context.gatePassed ?? true;
  const canon = getCanonDialog(npcNode, gatePassed);
  const isAnimal = npcNode?.role === 'pensable_animal';

  if (!canPense(npcNode)) {
    return {
      ok: true,
      emotion: null,
      thought: 'NO RESPONSE',
      isAnimal: false,
      fallback: canon.pense,
      usedFallback: false,
      skippedLlm: true,
      branch: canon.branch,
      messages: null,
      model: null,
      usage: null,
      reasoning: '',
      finishReason: null,
      latencyMs: 0,
      error: null,
    };
  }

  const messages = buildPenseMessages(npcNode, { ...context, history });
  const started = Date.now();
  try {
    const res = await chatWithLengthRetry(
      profile,
      {
        messages,
        temperature,
        maxTokens,
        stream: false,
        timeoutMs,
        signal,
        fetchFn,
      },
      (r) => !String(r.text ?? '').trim(),
    );
    const parsed = parsePenseOutput(res.text, canon.pense);
    let error = null;
    if (parsed.usedFallback) {
      if (!String(res.text ?? '').trim()) {
        error = res.finishReason === 'length'
          ? 'LLM exhausted max_tokens while thinking (empty PENSE)'
          : 'LLM returned an empty PENSE reply';
      } else {
        error = 'Could not parse PENSE lines';
      }
    }
    return {
      ok: !parsed.usedFallback,
      emotion: parsed.emotion,
      thought: parsed.thought,
      isAnimal,
      fallback: canon.pense,
      usedFallback: parsed.usedFallback,
      skippedLlm: false,
      branch: canon.branch,
      messages,
      model: res.model,
      usage: res.usage,
      reasoning: res.reasoning ?? '',
      finishReason: res.finishReason ?? null,
      latencyMs: Date.now() - started,
      error,
    };
  } catch (error) {
    return {
      ok: false,
      emotion: canon.pense.emotion ?? null,
      thought: canon.pense.message ?? null,
      isAnimal,
      fallback: canon.pense,
      usedFallback: true,
      skippedLlm: false,
      branch: canon.branch,
      messages,
      model: profile?.model ?? null,
      usage: null,
      reasoning: '',
      finishReason: null,
      latencyMs: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Generate Raamo's closing rescue monologue of gratitude when `OFFER` completes the quest.
 * Falls back cleanly to `CANON_VICTORY_MONOLOGUE` on errors or empty output.
 * @param {object} npcNode
 * @param {object} [options]
 */
export async function victoryMonologue(npcNode, options = {}) {
  const {
    victory = {},
    history = [],
    context = {},
    profile,
    temperature = 0.75,
    maxTokens = 2048,
    presencePenalty = 0.3,
    frequencyPenalty = 0.35,
    stream = false,
    onDelta,
    timeoutMs = 45000,
    signal,
    fetchFn,
  } = options;

  const fallback = CANON_VICTORY_MONOLOGUE;
  const messages = buildVictoryMessages(npcNode, victory, { ...context, history });
  const started = Date.now();
  const speakerName = npcNode?.name ?? 'Raamo';

  try {
    const res = await chatWithLengthRetry(
      profile,
      {
        messages,
        temperature,
        maxTokens,
        presencePenalty,
        frequencyPenalty,
        stream,
        onDelta,
        timeoutMs,
        signal,
        fetchFn,
      },
      (r) => !sanitizeSpokenReply(r.text, { speakerName }),
    );
    const text = sanitizeSpokenReply(res.text, { speakerName });
    if (!text) {
      const error = res.finishReason === 'length'
        ? 'LLM exhausted max_tokens while thinking (empty rescue monologue)'
        : 'LLM returned an empty rescue monologue';
      return {
        ok: false,
        text: fallback,
        fallback,
        usedFallback: true,
        messages,
        model: res.model,
        usage: res.usage,
        reasoning: res.reasoning,
        finishReason: res.finishReason ?? null,
        latencyMs: Date.now() - started,
        error,
      };
    }
    return {
      ok: true,
      text,
      fallback,
      usedFallback: false,
      messages,
      model: res.model,
      usage: res.usage,
      reasoning: res.reasoning,
      finishReason: res.finishReason ?? null,
      latencyMs: Date.now() - started,
      error: null,
    };
  } catch (error) {
    return {
      ok: false,
      text: fallback,
      fallback,
      usedFallback: true,
      messages,
      model: profile?.model ?? null,
      usage: null,
      reasoning: '',
      finishReason: null,
      latencyMs: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
