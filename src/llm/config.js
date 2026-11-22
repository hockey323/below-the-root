/**
 * Browser-safe persistence for LLM preferences and encrypted per-provider BYOK API keys.
 *
 * Security model:
 * - Non-secret settings live in `btr.llm.settings.v1` (`localStorage`).
 * - Secret API keys are encrypted per provider with Web Crypto AES-GCM 256-bit (fresh 96-bit IV,
 *   AAD bound to provider ID) using a non-extractable `CryptoKey` stored in IndexedDB, and written
 *   as ciphertext-only envelopes to `btr.llm.keys.v2`.
 * - Plaintext API keys are NEVER written to `localStorage` or `sessionStorage`.
 * - Legacy plaintext `btr.llm.key.v1` entries are automatically migrated into encrypted storage and
 *   wiped once encrypted persistence succeeds.
 * - Switching storage tiers (`rememberKey` = localStorage vs tab-only sessionStorage) actively
 *   deletes the prior slot so no stale ciphertext copy remains.
 */

import { PROVIDER_PRESETS, createProfile } from './provider.js';
import {
  encryptSecret,
  decryptSecret,
  isEncryptedEnvelope,
  isEncryptedStorageSupported,
} from './keystore.js';

export const SETTINGS_STORAGE_KEY = 'btr.llm.settings.v1';
export const API_KEY_STORAGE_KEY = 'btr.llm.keys.v2';
export const LEGACY_API_KEY_STORAGE_KEY = 'btr.llm.key.v1';

const SETTINGS_STORAGE_VERSION = 2;
const VAULT_VERSION = 2;

export const DEFAULT_LLM_CONFIG = Object.freeze({
  enabled: false,
  preset: 'openrouter',
  baseUrl: '',
  model: '',
  contextMode: 'visit',
  rememberKey: true,
  storageVersion: SETTINGS_STORAGE_VERSION,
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
    keyStore: storages.keyStore ?? null,
    cryptoObj: 'cryptoObj' in storages ? storages.cryptoObj : (globalThis.crypto ?? null),
  };
}

function normalizePreset(preset) {
  return Object.hasOwn(PROVIDER_PRESETS, preset) ? preset : DEFAULT_LLM_CONFIG.preset;
}

function normalizeSettings(raw = {}, { defaultRememberKey = DEFAULT_LLM_CONFIG.rememberKey } = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const preset = normalizePreset(src.preset);
  const rememberKey = typeof src.rememberKey === 'boolean' ? src.rememberKey : defaultRememberKey;
  return {
    enabled: Boolean(src.enabled),
    preset,
    baseUrl: typeof src.baseUrl === 'string' ? src.baseUrl.trim() : '',
    model: typeof src.model === 'string' ? src.model.trim() : '',
    contextMode: src.contextMode === 'quest' ? 'quest' : 'visit',
    rememberKey,
    storageVersion: SETTINGS_STORAGE_VERSION,
  };
}

function readRawSettings(local) {
  const raw = local?.getItem(SETTINGS_STORAGE_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function readVault(storage) {
  const raw = storage?.getItem(API_KEY_STORAGE_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.v !== VAULT_VERSION) return {};
    const entries = parsed.entries;
    if (!entries || typeof entries !== 'object') return {};
    const clean = {};
    for (const [presetId, envelope] of Object.entries(entries)) {
      if (Object.hasOwn(PROVIDER_PRESETS, presetId) && isEncryptedEnvelope(envelope)) {
        clean[presetId] = envelope;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

function writeVault(storage, entries) {
  if (!storage) return false;
  const keys = Object.keys(entries);
  if (keys.length === 0) {
    storage.removeItem(API_KEY_STORAGE_KEY);
    return true;
  }
  return storage.setItem(API_KEY_STORAGE_KEY, JSON.stringify({ v: VAULT_VERSION, entries }));
}

function inferLegacyPreset(activePreset, legacyKey) {
  const preset = normalizePreset(activePreset);
  const meta = PROVIDER_PRESETS[preset];
  if (!meta?.apiKey) return preset;
  if (legacyKey.startsWith('sk-or-')) return 'openrouter';
  if (legacyKey !== meta.apiKey) return preset;
  return null;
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
 * Resolve the API key scoped to a specific provider preset.
 * Never leaks one provider's saved key into another provider.
 * @param {object} config
 * @param {string} [preset]
 */
export function keyForPreset(config, preset = config?.preset) {
  const id = normalizePreset(preset);
  if (config?.apiKeys && typeof config.apiKeys === 'object') {
    const scoped = String(config.apiKeys[id] ?? '').trim();
    if (scoped) return scoped;
  }
  if (!config?.apiKeys && typeof config?.apiKey === 'string') {
    return config.apiKey.trim();
  }
  return '';
}

/**
 * Return the storage source (`'local' | 'session' | 'memory' | 'none'`) for a provider's key.
 * @param {object} config
 * @param {string} [preset]
 */
export function keySourceForPreset(config, preset = config?.preset) {
  const id = normalizePreset(preset);
  if (config?.keySources && typeof config.keySources === 'object') {
    return config.keySources[id] ?? 'none';
  }
  return config?.keySource ?? 'none';
}

/**
 * Synchronously read non-secret settings and check which presets have stored encrypted keys.
 * Used for instant initial UI rendering before async Web Crypto decryption resolves.
 * @param {{ local?: Storage | null, session?: Storage | null }} [storages]
 */
export function loadLlmSettings(storages = {}) {
  const { local, session } = resolveStorages(storages);
  const parsed = readRawSettings(local);
  const localVault = readVault(local);
  const sessionVault = readVault(session);
  const localLegacy = String(local?.getItem(LEGACY_API_KEY_STORAGE_KEY) ?? '').trim();
  const sessionLegacy = String(session?.getItem(LEGACY_API_KEY_STORAGE_KEY) ?? '').trim();

  const isLegacySettings = parsed.storageVersion !== SETTINGS_STORAGE_VERSION;
  const rememberKey = isLegacySettings
    ? (Boolean(localLegacy) || Boolean(parsed.rememberKey) || !sessionLegacy)
    : (typeof parsed.rememberKey === 'boolean' ? parsed.rememberKey : DEFAULT_LLM_CONFIG.rememberKey);

  const settings = normalizeSettings({ ...parsed, rememberKey });
  const storedPresets = new Set(Object.keys(rememberKey ? localVault : sessionVault));
  if (rememberKey) {
    for (const pid of Object.keys(sessionVault)) storedPresets.add(pid);
  }
  const legacyKey = rememberKey ? (localLegacy || sessionLegacy) : sessionLegacy;
  if (legacyKey) {
    const legacyPreset = inferLegacyPreset(settings.preset, legacyKey);
    if (legacyPreset) storedPresets.add(legacyPreset);
  }

  return {
    ...settings,
    storedPresets: [...storedPresets],
    hasStoredKey: storedPresets.has(settings.preset),
    apiKeys: {},
    apiKey: '',
    keySources: {},
    keySource: 'none',
    keyEncrypted: false,
    unreadablePresets: [],
    storageUnavailable: false,
  };
}

/**
 * Load non-secret settings and decrypt per-provider API keys from browser storage.
 * Automatically upgrades any legacy plaintext `btr.llm.key.v1` into encrypted `btr.llm.keys.v2`.
 * @param {{ local?: Storage | null, session?: Storage | null, keyStore?: object | null, cryptoObj?: Crypto | null }} [storages]
 */
export async function loadLlmConfig(storages = {}) {
  const { local, session, keyStore, cryptoObj } = resolveStorages(storages);
  const parsed = readRawSettings(local);
  let localVault = readVault(local);
  let sessionVault = readVault(session);

  const localLegacy = String(local?.getItem(LEGACY_API_KEY_STORAGE_KEY) ?? '').trim();
  const sessionLegacy = String(session?.getItem(LEGACY_API_KEY_STORAGE_KEY) ?? '').trim();

  const isLegacySettings = parsed.storageVersion !== SETTINGS_STORAGE_VERSION;
  const rememberKey = isLegacySettings
    ? (Boolean(localLegacy) || Boolean(parsed.rememberKey) || !sessionLegacy)
    : (typeof parsed.rememberKey === 'boolean' ? parsed.rememberKey : DEFAULT_LLM_CONFIG.rememberKey);

  const settings = normalizeSettings({ ...parsed, rememberKey });
  const cryptoOpts = { cryptoObj, keyStore };
  const cryptoSupported = isEncryptedStorageSupported(cryptoOpts);

  const apiKeys = {};
  const keySources = {};
  const unreadablePresets = [];
  let storageUnavailable = false;

  // Migrate legacy plaintext `btr.llm.key.v1` into encrypted `btr.llm.keys.v2` and wipe plaintext.
  const legacyKey = localLegacy || sessionLegacy;
  if (legacyKey) {
    const targetPreset = inferLegacyPreset(settings.preset, legacyKey);
    const persistToLocal = Boolean(localLegacy) || settings.rememberKey;
    const targetStorage = persistToLocal ? local : session;
    const targetVault = persistToLocal ? localVault : sessionVault;

    if (!targetPreset) {
      local?.removeItem(LEGACY_API_KEY_STORAGE_KEY);
      session?.removeItem(LEGACY_API_KEY_STORAGE_KEY);
    } else if (cryptoSupported && targetStorage) {
      try {
        let wrote = true;
        if (!targetVault[targetPreset]) {
          targetVault[targetPreset] = await encryptSecret(legacyKey, { aad: targetPreset, ...cryptoOpts });
          wrote = writeVault(targetStorage, targetVault);
        }
        if (wrote) {
          if (persistToLocal) {
            localVault = targetVault;
          } else {
            sessionVault = targetVault;
          }
          local?.removeItem(LEGACY_API_KEY_STORAGE_KEY);
          session?.removeItem(LEGACY_API_KEY_STORAGE_KEY);
          if (isLegacySettings && Object.keys(parsed).length > 0) {
            local?.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
          }
        } else {
          storageUnavailable = true;
          apiKeys[targetPreset] = legacyKey;
          keySources[targetPreset] = 'memory';
        }
      } catch {
        // Keep legacy key in memory for this session without silently writing new plaintext.
        storageUnavailable = true;
        apiKeys[targetPreset] = legacyKey;
        keySources[targetPreset] = 'memory';
      }
    } else {
      storageUnavailable = true;
      apiKeys[targetPreset] = legacyKey;
      keySources[targetPreset] = 'memory';
    }
  }

  // Decrypt active storage tier's encrypted envelopes.
  const tiers = settings.rememberKey
    ? [
      { source: 'local', vault: localVault },
      { source: 'session', vault: sessionVault },
    ]
    : [{ source: 'session', vault: sessionVault }];

  for (const { source, vault } of tiers) {
    for (const [presetId, envelope] of Object.entries(vault)) {
      if (apiKeys[presetId]) continue;
      if (!cryptoSupported) {
        storageUnavailable = true;
        unreadablePresets.push(presetId);
        continue;
      }
      try {
        const plain = String(await decryptSecret(envelope, { aad: presetId, ...cryptoOpts })).trim();
        if (plain) {
          apiKeys[presetId] = plain;
          keySources[presetId] = source;
        }
      } catch {
        unreadablePresets.push(presetId);
      }
    }
  }

  const activeKey = apiKeys[settings.preset] ?? '';
  const activeSource = keySources[settings.preset] ?? 'none';

  return {
    ...settings,
    apiKeys,
    apiKey: activeKey,
    keySources,
    keySource: activeSource,
    keyEncrypted: Boolean(activeKey && (activeSource === 'local' || activeSource === 'session')),
    unreadablePresets,
    storageUnavailable,
  };
}

/**
 * Save non-secret settings and encrypt/migrate per-provider API keys.
 *
 * - Passing `apiKey: undefined` preserves all currently stored keys untouched (changing models
 *   or providers never requires re-entering an API key).
 * - Passing `apiKey: '<secret>'` encrypts and updates ONLY the target provider's key.
 * - Passing `apiKey: ''` clears ONLY the target provider's key.
 * - Plaintext keys are NEVER written to `localStorage` or `sessionStorage`.
 *
 * @param {object} patch
 * @param {{ local?: Storage | null, session?: Storage | null, keyStore?: object | null, cryptoObj?: Crypto | null }} [storages]
 */
export async function saveLlmConfig(patch = {}, storages = {}) {
  const { local, session, keyStore, cryptoObj } = resolveStorages(storages);
  const current = await loadLlmConfig(storages);
  const nextSettings = normalizeSettings({ ...current, ...patch });

  // Never serialize `apiKey` or `apiKeys` into the non-secret settings slot.
  local?.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(nextSettings));

  const targetPreset = normalizePreset(patch.keyPreset ?? nextSettings.preset);
  const nextApiKeys = {
    ...(patch.currentKeys && typeof patch.currentKeys === 'object' ? patch.currentKeys : {}),
    ...current.apiKeys,
  };

  const hasExplicitKeyPatch = patch.apiKey !== undefined;
  if (hasExplicitKeyPatch) {
    const trimmed = String(patch.apiKey ?? '').trim();
    if (trimmed) nextApiKeys[targetPreset] = trimmed;
    else delete nextApiKeys[targetPreset];
  }

  const cryptoOpts = { cryptoObj, keyStore };
  const targetStorage = nextSettings.rememberKey ? local : session;
  const otherStorage = nextSettings.rememberKey ? session : local;
  const targetSource = nextSettings.rememberKey ? 'local' : 'session';

  // Always ensure legacy plaintext slots are removed.
  local?.removeItem(LEGACY_API_KEY_STORAGE_KEY);
  session?.removeItem(LEGACY_API_KEY_STORAGE_KEY);

  const keySources = {};
  let storageUnavailable = false;
  const presetIds = Object.keys(nextApiKeys).filter((pid) => Object.hasOwn(PROVIDER_PRESETS, pid) && nextApiKeys[pid]);

  if (presetIds.length === 0) {
    local?.removeItem(API_KEY_STORAGE_KEY);
    session?.removeItem(API_KEY_STORAGE_KEY);
  } else {
    const existingTargetVault = readVault(targetStorage);
    const tierChanged = nextSettings.rememberKey !== current.rememberKey;
    const allAlreadyEncryptedInTarget = !hasExplicitKeyPatch
      && !tierChanged
      && presetIds.every((pid) => isEncryptedEnvelope(existingTargetVault[pid]));

    if (allAlreadyEncryptedInTarget) {
      otherStorage?.removeItem(API_KEY_STORAGE_KEY);
      for (const pid of presetIds) keySources[pid] = targetSource;
    } else if (isEncryptedStorageSupported(cryptoOpts) && targetStorage) {
      const nextVault = {};
      try {
        for (const pid of presetIds) {
          const reuseEnvelope = !tierChanged
            && (!hasExplicitKeyPatch || pid !== targetPreset)
            && isEncryptedEnvelope(existingTargetVault[pid]);
          nextVault[pid] = reuseEnvelope
            ? existingTargetVault[pid]
            : await encryptSecret(nextApiKeys[pid], { aad: pid, ...cryptoOpts });
        }
        const wrote = writeVault(targetStorage, nextVault);
        if (wrote) {
          otherStorage?.removeItem(API_KEY_STORAGE_KEY);
          for (const pid of presetIds) keySources[pid] = targetSource;
        } else {
          storageUnavailable = true;
          for (const pid of presetIds) keySources[pid] = 'memory';
        }
      } catch {
        storageUnavailable = true;
        local?.removeItem(API_KEY_STORAGE_KEY);
        session?.removeItem(API_KEY_STORAGE_KEY);
        for (const pid of presetIds) keySources[pid] = 'memory';
      }
    } else {
      // Never write plaintext to localStorage/sessionStorage when Web Crypto is unavailable.
      storageUnavailable = true;
      local?.removeItem(API_KEY_STORAGE_KEY);
      session?.removeItem(API_KEY_STORAGE_KEY);
      for (const pid of presetIds) keySources[pid] = 'memory';
    }
  }

  const activeKey = nextApiKeys[nextSettings.preset] ?? '';
  const activeSource = keySources[nextSettings.preset] ?? 'none';

  return {
    ...nextSettings,
    apiKeys: nextApiKeys,
    apiKey: activeKey,
    keySources,
    keySource: activeSource,
    keyEncrypted: Boolean(activeKey && (activeSource === 'local' || activeSource === 'session')),
    unreadablePresets: hasExplicitKeyPatch
      ? current.unreadablePresets.filter((pid) => pid !== targetPreset)
      : current.unreadablePresets,
    storageUnavailable,
  };
}

/**
 * Wipe a stored API key (for a single provider preset, or all providers when `preset` is omitted)
 * from both `localStorage` and `sessionStorage`.
 * @param {{ local?: Storage | null, session?: Storage | null, keyStore?: object | null, cryptoObj?: Crypto | null }} [storages]
 * @param {{ preset?: string | null }} [options]
 */
export async function clearLlmKey(storages = {}, { preset = null } = {}) {
  const { local, session } = resolveStorages(storages);
  local?.removeItem(LEGACY_API_KEY_STORAGE_KEY);
  session?.removeItem(LEGACY_API_KEY_STORAGE_KEY);

  if (preset && Object.hasOwn(PROVIDER_PRESETS, preset)) {
    for (const storage of [local, session]) {
      const vault = readVault(storage);
      if (Object.hasOwn(vault, preset)) {
        delete vault[preset];
        writeVault(storage, vault);
      }
    }
  } else {
    local?.removeItem(API_KEY_STORAGE_KEY);
    session?.removeItem(API_KEY_STORAGE_KEY);
  }

  return await loadLlmConfig(storages);
}

/**
 * Build an OpenAI-compatible provider profile from a loaded browser config.
 * Uses only the API key scoped to the selected preset; empty `baseUrl` / `model` / `apiKey`
 * fall back to the selected preset's defaults.
 * @param {object} config
 */
export function profileFromConfig(config = DEFAULT_LLM_CONFIG) {
  const preset = normalizePreset(config.preset);
  const scopedKey = keyForPreset(config, preset);
  return createProfile({
    preset,
    ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
    ...(config.model ? { model: config.model } : {}),
    ...(scopedKey ? { apiKey: scopedKey } : {}),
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
