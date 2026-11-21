/**
 * Pure model normalization, metadata formatting, and live search filtering for
 * the AI Settings model combobox. Safe for browser execution (no Node APIs).
 */

/**
 * Format a context window token count into a compact label (e.g. "128k", "1M").
 * @param {unknown} tokens
 * @returns {string}
 */
export function formatContextLength(tokens) {
  if (tokens === null || tokens === undefined || tokens === '') return '';
  const n = Number(tokens);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1_000_000) {
    const m = (n / 1_000_000).toFixed(1).replace(/\.0$/, '');
    return `${m}M`;
  }
  if (n >= 1_000) {
    return `${Math.round(n / 1_000)}k`;
  }
  return `${Math.round(n)}`;
}

function formatUsdPerMillion(usdPerToken) {
  const perM = usdPerToken * 1_000_000;
  if (perM === 0) return '$0';
  if (perM < 0.01) {
    return `$${perM.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')}`;
  }
  if (perM >= 1 && Math.abs(perM - Math.round(perM)) < 0.005) {
    return `$${Math.round(perM)}`;
  }
  return `$${perM.toFixed(2)}`;
}

/**
 * Format OpenRouter-style per-token pricing into "FREE" or "$prompt/$completion" per 1M tokens.
 * @param {unknown} pricing
 * @returns {string}
 */
export function formatPricing(pricing) {
  if (!pricing || typeof pricing !== 'object') return '';
  const rawPrompt = pricing.prompt;
  const rawCompletion = pricing.completion;
  if (
    rawPrompt === null ||
    rawPrompt === undefined ||
    rawPrompt === '' ||
    rawCompletion === null ||
    rawCompletion === undefined ||
    rawCompletion === ''
  ) {
    return '';
  }
  const prompt = Number(rawPrompt);
  const completion = Number(rawCompletion);
  if (!Number.isFinite(prompt) || !Number.isFinite(completion) || prompt < 0 || completion < 0) {
    return '';
  }
  if (prompt === 0 && completion === 0) return 'FREE';
  return `${formatUsdPerMillion(prompt)}/${formatUsdPerMillion(completion)}`;
}

/**
 * Normalize a raw `/models` entry (string ID or provider object) into a combobox record.
 * @param {unknown} raw
 * @returns {{ id: string, name: string, contextLabel: string, pricingLabel: string } | null}
 */
export function normalizeModelEntry(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    const id = raw.trim();
    return id ? { id, name: '', contextLabel: '', pricingLabel: '' } : null;
  }
  if (typeof raw !== 'object') return null;
  const id = String(raw.id ?? '').trim();
  if (!id) return null;
  const name = String(raw.name ?? '').trim();
  const contextTokens = raw.context_length ?? raw.top_provider?.context_length ?? raw.max_model_len;
  const contextLabel = formatContextLength(contextTokens);
  const pricingLabel = formatPricing(raw.pricing);
  return { id, name, contextLabel, pricingLabel };
}

const CHAT_ENDPOINT_RE = /\/chat\/completions$/i;
const NON_CHAT_ENDPOINT_RE = /\/(?:images|videos|audio|music|embeddings|speech|transcriptions)(?:\/|$)/i;
const MEDIA_ID_RE = /(?:^|[/:_-])(?:dall-?e|imagen|flux|sdxl|stable-diffusion|midjourney|recraft|ideogram|sora|veo|kling|runway|luma|seedance|lyria|suno|udio|whisper|tts|text-embedding|embedding|embed|rerank|moderation|realtime|transcribe)(?:$|[/:_.-]|\d)|(?:^|[/:_-])(?:image|video|music|audio)(?:$|[-_.:]|\d)|:batch$/i;

function extractOutputModalities(raw) {
  const arch = raw?.architecture;
  if (!arch || typeof arch !== 'object') return [];
  if (Array.isArray(arch.output_modalities)) {
    return arch.output_modalities.map((m) => String(m).toLowerCase().trim()).filter(Boolean);
  }
  if (typeof arch.modality === 'string' && arch.modality.includes('->')) {
    const rhs = arch.modality.slice(arch.modality.indexOf('->') + 2);
    return rhs.split('+').map((m) => m.toLowerCase().trim()).filter(Boolean);
  }
  return [];
}

/**
 * Determine whether a `/models` catalog entry is a standard text-chat LLM rather
 * than a music/audio/image/video generator, embedding/moderation endpoint, or `:batch` alias.
 * Multimodal-input models whose output is `'text'` are preserved.
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isTextChatModel(raw) {
  if (!raw) return false;
  const id = String(typeof raw === 'string' ? raw : typeof raw === 'object' ? (raw.id ?? '') : '').trim();
  if (!id) return false;
  if (typeof raw === 'object') {
    if (Array.isArray(raw.endpoints) && raw.endpoints.length > 0) {
      if (!raw.endpoints.some((ep) => CHAT_ENDPOINT_RE.test(String(ep)))) return false;
      if (raw.endpoints.some((ep) => NON_CHAT_ENDPOINT_RE.test(String(ep)))) return false;
    }
    const outputModalities = extractOutputModalities(raw);
    if (outputModalities.length > 0) {
      if (!outputModalities.includes('text')) return false;
      if (outputModalities.some((m) => m === 'audio' || m === 'music' || m === 'video')) return false;
      if (outputModalities.includes('image') && !/^openrouter\//i.test(id)) return false;
    }
  }
  if (MEDIA_ID_RE.test(id)) return false;
  return true;
}

/**
 * Normalize, filter (text-chat only by default), deduplicate by `id`, and sort a `/models` array.
 * @param {unknown} rawList
 * @param {{ textChatOnly?: boolean }} [options]
 * @returns {Array<{ id: string, name: string, contextLabel: string, pricingLabel: string }>}
 */
export function normalizeModelList(rawList, { textChatOnly = true } = {}) {
  if (!Array.isArray(rawList)) return [];
  const byId = new Map();
  for (const raw of rawList) {
    if (textChatOnly && !isTextChatModel(raw)) continue;
    const entry = normalizeModelEntry(raw);
    if (!entry) continue;
    const prev = byId.get(entry.id);
    if (!prev) {
      byId.set(entry.id, entry);
    } else {
      byId.set(entry.id, {
        id: entry.id,
        name: prev.name || entry.name,
        contextLabel: prev.contextLabel || entry.contextLabel,
        pricingLabel: prev.pricingLabel || entry.pricingLabel,
      });
    }
  }
  return Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id));
}

function rankMatch(idLower, nameLower, fullQuery) {
  if (idLower === fullQuery) return 0;
  if (idLower.startsWith(fullQuery)) return 1;
  const slashIdx = idLower.indexOf('/');
  const slug = slashIdx >= 0 ? idLower.slice(slashIdx + 1) : idLower;
  if (slug.startsWith(fullQuery)) return 2;
  if (idLower.includes(fullQuery)) return 3;
  if (nameLower.includes(fullQuery)) return 4;
  return 5;
}

/**
 * Filter normalized models by whitespace-separated query tokens, ranked by match relevance.
 * @param {Array<{ id: string, name: string, contextLabel: string, pricingLabel: string }>} models
 * @param {string} [query]
 * @param {{ limit?: number }} [options]
 * @returns {{ items: Array<{ id: string, name: string, contextLabel: string, pricingLabel: string }>, totalMatches: number }}
 */
export function filterModels(models, query = '', { limit = 60 } = {}) {
  const list = Array.isArray(models) ? models : [];
  const rawQuery = String(query ?? '').trim().toLowerCase();
  const capped = Number.isFinite(limit) && limit >= 0;
  if (!rawQuery) {
    return {
      items: capped ? list.slice(0, limit) : list.slice(),
      totalMatches: list.length,
    };
  }

  const tokens = rawQuery.split(/\s+/).filter(Boolean);
  const ranked = [];
  for (const entry of list) {
    if (!entry || typeof entry.id !== 'string') continue;
    const idLower = entry.id.toLowerCase();
    const nameLower = String(entry.name ?? '').toLowerCase();
    const haystack = nameLower ? `${idLower} ${nameLower}` : idLower;
    if (!tokens.every((token) => haystack.includes(token))) continue;
    ranked.push({
      entry,
      rank: rankMatch(idLower, nameLower, rawQuery),
    });
  }

  ranked.sort((a, b) => a.rank - b.rank || a.entry.id.localeCompare(b.entry.id));
  const items = capped ? ranked.slice(0, limit).map((r) => r.entry) : ranked.map((r) => r.entry);
  return { items, totalMatches: ranked.length };
}
