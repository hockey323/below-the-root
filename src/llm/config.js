/**
 * Browser-safe persistence for LLM preferences and BYOK API keys.
 *
 * Security model:
 * - Non-secret settings live in `btr.llm.settings.v1` (`localStorage`).
 * - Secret API keys live in their own slot (`btr.llm.key.v1`), defaulting to
 *   `sessionStorage` (tab-scoped, wiped when the tab closes) unless the user
 *   explicitly opts into `rememberKey` (`localStorage`).
 * - Switching storage tiers actively deletes the prior slot so no stale copy remains.
 */

import { PROVIDER_PRESETS, createProfile } from './provider.js';

export const SETTINGS_STORAGE_KEY = 'btr.llm.settings.v1';
export const API_KEY_STORAGE_KEY = 'btr.llm.key.v1';

export const DEFAULT_LLM_CONFIG = Object.freeze({
  enabled: false,
  preset: 'openrouter',
  baseUrl: '',
  model: '',
  contextMode: 'visit',
  rememberKey: false,
});

function safeStorage(candidate) {
  if (!candidate) return null;
  return {
    getItem(key) {
      try { return candidate.getItem(key); } catch { return null; }
    },
    setItem(key, value) {
      try { candidate.setItem(key, value); return true; } catch { return false; }
    },
    removeItem(key) {
      try { candidate.removeItem(key); return true; } catch { return false; }
    },
  };
}

function resolveStorages(storages = {}) {
  let defaultLocal = null;
  let defaultSession = null;
  if (!('local' in storages)) {
    try { defaultLocal = globalThis.localStorage ?? null; } catch { defaultLocal = null; }
  }
  if (!('session' in storages)) {
    try { defaultSession = globalThis.sessionStorage ?? null; } catch { defaultSession = null; }
  }
  return {
    local: safeStorage('local' in storages ? storages.local : defaultLocal),
    session: safeStorage('session' in storages ? storages.session : defaultSession),
  };
}

function normalizeSettings(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const preset = Object.hasOwn(PROVIDER_PRESETS, src.preset) ? src.preset : DEFAULT_LLM_CONFIG.preset;
  return {
    enabled: Boolean(src.enabled),
    preset,
    baseUrl: typeof src.baseUrl === 'string' ? src.baseUrl.trim() : '',
    model: typeof src.model === 'string' ? src.model.trim() : '',
    contextMode: src.contextMode === 'quest' ? 'quest' : 'visit',
    rememberKey: Boolean(src.rememberKey),
  };
}

/**
 * Return a safe masked display label for a saved API key (never exposes the secret).
 * @param {string} key
 */
export function maskApiKey(key) {
  const clean = String(key ?? '').trim();
  if (!clean) return '';
  if (clean.length <= 4) return '••••';
  return `••••${clean.slice(-4)}`;
}

/**
 * Load non-secret settings and the isolated API key from browser storage.
 * @param {{ local?: Storage | null, session?: Storage | null }} [storages]
 */
export function loadLlmConfig(storages = {}) {
  const { local, session } = resolveStorages(storages);
  let parsed = {};
  const raw = local?.getItem(SETTINGS_STORAGE_KEY);
  if (raw) {
    try { parsed = JSON.parse(raw); } catch { parsed = {}; }
  }
  const settings = normalizeSettings(parsed);

  const sessionKey = String(session?.getItem(API_KEY_STORAGE_KEY) ?? '').trim();
  const localKey = String(local?.getItem(API_KEY_STORAGE_KEY) ?? '').trim();

  let apiKey = '';
  let keySource = 'none';
  if (settings.rememberKey) {
    if (localKey) {
      apiKey = localKey;
      keySource = 'local';
    } else if (sessionKey) {
      apiKey = sessionKey;
      keySource = 'session';
    }
  } else if (sessionKey) {
    apiKey = sessionKey;
    keySource = 'session';
  }

  return { ...settings, apiKey, keySource };
}

/**
 * Save settings and migrate/isolate the API key according to `rememberKey`.
 * Passing `apiKey: undefined` keeps the currently stored key (and migrates it if
 * `rememberKey` changed); passing `apiKey: ''` clears stored keys.
 * @param {object} patch
 * @param {{ local?: Storage | null, session?: Storage | null }} [storages]
 */
export function saveLlmConfig(patch = {}, storages = {}) {
  const { local, session } = resolveStorages(storages);
  const current = loadLlmConfig(storages);
  const nextSettings = normalizeSettings({ ...current, ...patch });

  // Never serialize `apiKey` into the non-secret settings slot.
  local?.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(nextSettings));

  const nextKey = patch.apiKey !== undefined
    ? String(patch.apiKey ?? '').trim()
    : current.apiKey;

  let keySource = 'none';
  if (!nextKey) {
    session?.removeItem(API_KEY_STORAGE_KEY);
    local?.removeItem(API_KEY_STORAGE_KEY);
  } else if (nextSettings.rememberKey) {
    local?.setItem(API_KEY_STORAGE_KEY, nextKey);
    session?.removeItem(API_KEY_STORAGE_KEY);
    keySource = local ? 'local' : 'none';
  } else {
    session?.setItem(API_KEY_STORAGE_KEY, nextKey);
    local?.removeItem(API_KEY_STORAGE_KEY);
    keySource = session ? 'session' : 'none';
  }

  return { ...nextSettings, apiKey: nextKey, keySource };
}

/**
 * Wipe any stored API key from both `sessionStorage` and `localStorage`.
 * @param {{ local?: Storage | null, session?: Storage | null }} [storages]
 */
export function clearLlmKey(storages = {}) {
  const { local, session } = resolveStorages(storages);
  session?.removeItem(API_KEY_STORAGE_KEY);
  local?.removeItem(API_KEY_STORAGE_KEY);
  return loadLlmConfig(storages);
}

/**
 * Build an OpenAI-compatible provider profile from a loaded browser config.
 * Empty `baseUrl` / `model` / `apiKey` fall back to the selected preset's defaults.
 * @param {object} config
 */
export function profileFromConfig(config = DEFAULT_LLM_CONFIG) {
  const preset = Object.hasOwn(PROVIDER_PRESETS, config.preset) ? config.preset : DEFAULT_LLM_CONFIG.preset;
  return createProfile({
    preset,
    ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
    ...(config.model ? { model: config.model } : {}),
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
  });
}

/**
 * Check whether the resolved profile has enough configuration to attempt a request.
 * @param {object} profile
 */
export function isProfileReady(profile) {
  if (!profile?.baseUrl || !profile?.model) return false;
  if (profile.id === 'openrouter' && !profile.apiKey) return false;
  return true;
}
