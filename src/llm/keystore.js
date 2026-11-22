/**
 * Browser Web Crypto (AES-GCM 256-bit) keystore for encrypting BYOK API keys at rest.
 *
 * Security model:
 * - Generates a single non-extractable (`extractable: false`) AES-GCM 256-bit `CryptoKey`
 *   and stores the opaque key handle in IndexedDB (`btr.llm.keystore.v1`), separate from
 *   `localStorage` / `sessionStorage`.
 * - Every secret encryption uses a fresh random 96-bit IV and binds Additional Authenticated
 *   Data (AAD) to the provider slot so ciphertext cannot be swapped between providers.
 * - Never writes plaintext secrets anywhere and never allows raw key bytes to be exported.
 * - Note: Like any pure client-side web app without a user passphrase, this protects secrets
 *   at rest in `localStorage` from casual inspection/profile scrapes, while still relying on
 *   same-origin XSS prevention (zero `innerHTML`, strict CSP, spend-capped keys).
 */

export const KEYSTORE_DB_NAME = 'btr.llm.keystore.v1';
export const KEYSTORE_STORE_NAME = 'keys';
export const KEYSTORE_RECORD_ID = 'master';
export const AES_GCM_ALG = 'AES-GCM';

const IV_BYTES = 12;
const AAD_PREFIX = 'btr.llm.keys.v2:';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToBytes(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function openKeystoreDb(indexedDb) {
  if (!indexedDb) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    let req;
    try {
      req = indexedDb.open(KEYSTORE_DB_NAME, 1);
    } catch (err) {
      reject(err);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(KEYSTORE_STORE_NAME)) {
        db.createObjectStore(KEYSTORE_STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB keystore'));
    req.onblocked = () => reject(new Error('IndexedDB keystore open blocked'));
  });
}

/**
 * Create an IndexedDB-backed store for the non-extractable master `CryptoKey`.
 * @param {IDBFactory | null} [indexedDb]
 */
export function createIndexedDbKeyStore(indexedDb = globalThis.indexedDB ?? null) {
  return {
    available: Boolean(indexedDb),
    async get() {
      const db = await openKeystoreDb(indexedDb);
      if (!db) return null;
      try {
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(KEYSTORE_STORE_NAME, 'readonly');
          const req = tx.objectStore(KEYSTORE_STORE_NAME).get(KEYSTORE_RECORD_ID);
          req.onsuccess = () => resolve(req.result ?? null);
          req.onerror = () => reject(req.error || new Error('Failed to read master key'));
        });
      } finally {
        db.close();
      }
    },
    async putIfAbsent(candidateKey) {
      const db = await openKeystoreDb(indexedDb);
      if (!db) return null;
      try {
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(KEYSTORE_STORE_NAME, 'readwrite');
          const store = tx.objectStore(KEYSTORE_STORE_NAME);
          let chosen = candidateKey;
          const getReq = store.get(KEYSTORE_RECORD_ID);
          getReq.onsuccess = () => {
            if (getReq.result) {
              chosen = getReq.result;
            } else {
              store.put(candidateKey, KEYSTORE_RECORD_ID);
            }
          };
          getReq.onerror = () => reject(getReq.error || new Error('Failed to check master key'));
          tx.oncomplete = () => resolve(chosen);
          tx.onerror = () => reject(tx.error || new Error('Failed to persist master key'));
          tx.onabort = () => reject(tx.error || new Error('Keystore transaction aborted'));
        });
      } finally {
        db.close();
      }
    },
    async delete() {
      const db = await openKeystoreDb(indexedDb);
      if (!db) return;
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction(KEYSTORE_STORE_NAME, 'readwrite');
          tx.objectStore(KEYSTORE_STORE_NAME).delete(KEYSTORE_RECORD_ID);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error || new Error('Failed to delete master key'));
          tx.onabort = () => reject(tx.error || new Error('Keystore delete aborted'));
        });
      } finally {
        db.close();
      }
    },
  };
}

/**
 * In-memory `CryptoKey` store for deterministic unit tests (still uses real Web Crypto keys).
 */
export function createMemoryKeyStore() {
  let stored = null;
  return {
    available: true,
    async get() {
      return stored;
    },
    async putIfAbsent(candidateKey) {
      if (!stored) stored = candidateKey;
      return stored;
    },
    async delete() {
      stored = null;
    },
  };
}

let defaultKeyStore = null;
const inflightKeyLoads = new WeakMap();

function resolveKeyStore(keyStore) {
  if (keyStore) return keyStore;
  if (!defaultKeyStore) defaultKeyStore = createIndexedDbKeyStore();
  return defaultKeyStore;
}

/**
 * Check whether Web Crypto AES-GCM encryption and a backing key store are available.
 * @param {{ cryptoObj?: Crypto | null, keyStore?: object | null }} [opts]
 */
export function isEncryptedStorageSupported({ cryptoObj = globalThis.crypto ?? null, keyStore = null } = {}) {
  const subtle = cryptoObj?.subtle;
  const store = resolveKeyStore(keyStore);
  return Boolean(
    subtle
    && typeof subtle.generateKey === 'function'
    && typeof subtle.encrypt === 'function'
    && typeof subtle.decrypt === 'function'
    && typeof cryptoObj.getRandomValues === 'function'
    && store
    && store.available !== false,
  );
}

/**
 * Return the existing non-extractable AES-GCM 256-bit master key, or create and persist one.
 * Concurrent calls share a single in-flight promise to avoid race conditions.
 * @param {{ cryptoObj?: Crypto | null, keyStore?: object | null, createIfMissing?: boolean }} [opts]
 */
export async function getMasterKey({
  cryptoObj = globalThis.crypto ?? null,
  keyStore = null,
  createIfMissing = true,
} = {}) {
  const store = resolveKeyStore(keyStore);
  if (!isEncryptedStorageSupported({ cryptoObj, keyStore: store })) {
    throw new Error('Web Crypto encrypted storage is unavailable in this browser context');
  }

  if (!createIfMissing) {
    const inflight = inflightKeyLoads.get(store);
    if (inflight) {
      try {
        return await inflight;
      } catch {
        // Fall through to direct read.
      }
    }
    return await store.get();
  }

  let pending = inflightKeyLoads.get(store);
  if (!pending) {
    pending = (async () => {
      const existing = await store.get();
      if (existing) return existing;
      const candidate = await cryptoObj.subtle.generateKey(
        { name: AES_GCM_ALG, length: 256 },
        false,
        ['encrypt', 'decrypt'],
      );
      if (typeof store.putIfAbsent === 'function') {
        const stored = await store.putIfAbsent(candidate);
        if (!stored) throw new Error('Failed to store master key');
        return stored;
      }
      if (typeof store.set === 'function') {
        await store.set(candidate);
        return candidate;
      }
      throw new Error('KeyStore must implement putIfAbsent() or set()');
    })();
    inflightKeyLoads.set(store, pending);
    pending.finally(() => {
      if (inflightKeyLoads.get(store) === pending) inflightKeyLoads.delete(store);
    });
  }
  return await pending;
}

/**
 * Validate whether an object looks like an AES-GCM encrypted key envelope.
 * @param {unknown} value
 */
export function isEncryptedEnvelope(value) {
  return Boolean(
    value
    && typeof value === 'object'
    && value.alg === AES_GCM_ALG
    && typeof value.iv === 'string'
    && value.iv.length > 0
    && typeof value.ct === 'string'
    && value.ct.length > 0,
  );
}

/**
 * Encrypt a plaintext secret string into a JSON-serializable AES-GCM envelope.
 * @param {string} plaintext
 * @param {{ aad?: string, cryptoObj?: Crypto | null, keyStore?: object | null }} [opts]
 */
export async function encryptSecret(plaintext, { aad = '', cryptoObj = globalThis.crypto ?? null, keyStore = null } = {}) {
  const clean = String(plaintext ?? '');
  const masterKey = await getMasterKey({ cryptoObj, keyStore, createIfMissing: true });
  const iv = cryptoObj.getRandomValues(new Uint8Array(IV_BYTES));
  const params = {
    name: AES_GCM_ALG,
    iv,
    ...(aad ? { additionalData: encoder.encode(`${AAD_PREFIX}${aad}`) } : {}),
  };
  const cipherBuf = await cryptoObj.subtle.encrypt(params, masterKey, encoder.encode(clean));
  return {
    alg: AES_GCM_ALG,
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipherBuf)),
  };
}

/**
 * Decrypt an AES-GCM envelope back to its plaintext string.
 * Throws if the master key is missing or the envelope/AAD fails GCM authentication.
 * @param {{ alg: string, iv: string, ct: string }} envelope
 * @param {{ aad?: string, cryptoObj?: Crypto | null, keyStore?: object | null }} [opts]
 */
export async function decryptSecret(envelope, { aad = '', cryptoObj = globalThis.crypto ?? null, keyStore = null } = {}) {
  if (!isEncryptedEnvelope(envelope)) {
    throw new Error('Invalid encrypted secret envelope');
  }
  const masterKey = await getMasterKey({ cryptoObj, keyStore, createIfMissing: false });
  if (!masterKey) {
    throw new Error('Master encryption key not found');
  }
  const iv = base64ToBytes(envelope.iv);
  const ct = base64ToBytes(envelope.ct);
  const params = {
    name: AES_GCM_ALG,
    iv,
    ...(aad ? { additionalData: encoder.encode(`${AAD_PREFIX}${aad}`) } : {}),
  };
  const plainBuf = await cryptoObj.subtle.decrypt(params, masterKey, ct);
  return decoder.decode(plainBuf);
}
