import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  PROVIDER_PRESETS,
  assertSafeBaseUrl,
  createProfile,
  stripThinking,
  createThinkStreamFilter,
  chatCompletion,
  listModels,
  SETTINGS_STORAGE_KEY,
  API_KEY_STORAGE_KEY,
  LEGACY_API_KEY_STORAGE_KEY,
  maskApiKey,
  keyForPreset,
  loadLlmSettings,
  loadLlmConfig,
  saveLlmConfig,
  clearLlmKey,
  profileFromConfig,
  isProfileReady,
  createMemoryKeyStore,
  encryptSecret,
  decryptSecret,
  buildNpcNode,
  displayTitleFor,
  buildTurnContext,
  canSpeak,
  canPense,
  selectGateBranch,
  buildSpeakMessages,
  buildPenseMessages,
  buildVictoryMessages,
  CANON_VICTORY_MONOLOGUE,
  parsePenseOutput,
  speakWithNpc,
  penseAtNpc,
  victoryMonologue,
  VisitSession,
  formatContextLength,
  formatPricing,
  isTextChatModel,
  normalizeModelEntry,
  normalizeModelList,
  filterModels,
} from '../src/llm/index.js';
import { resolveSettingsEnabled } from '../src/llm/ui.js';
import { CLASS } from '../src/data.js';
import { executeCommand, restTick } from '../src/verbs.js';
import { Session } from '../src/record.js';
import { IDLE } from '../src/input.js';
import { moduleGraph } from '../tools/build-site.mjs';
import { talkFixture, timeFixture, questState, menuReads, page, give, J } from './helpers.js';

const NPCS = readFileSync(new URL('../docs/spec/data/npcs.jsonl', import.meta.url), 'utf8')
  .trim()
  .split(/\r?\n/)
  .map((line) => JSON.parse(line));

const npcById = (id) => {
  const npc = NPCS.find((n) => n.id === id);
  assert.ok(npc, `NPC ${id} should exist in npcs.jsonl`);
  return npc;
};

function sseFetch(chunks) {
  const encoder = new TextEncoder();
  return async () => ({
    ok: true,
    status: 200,
    body: new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
  });
}

test('createProfile merges presets, custom overrides and trims trailing slashes', () => {
  const vllm = createProfile({ preset: 'vllm', baseUrl: 'http://127.0.0.1:8000/v1///' });
  assert.equal(vllm.baseUrl, 'http://127.0.0.1:8000/v1');
  assert.equal(vllm.model, PROVIDER_PRESETS.vllm.model);
  assert.equal(vllm.apiKey, 'sk-vllm');

  const or = createProfile({
    preset: 'openrouter',
    model: 'google/gemma-3-4b-it',
    apiKey: 'or-secret',
  });
  assert.equal(or.baseUrl, 'https://openrouter.ai/api/v1');
  assert.equal(or.extraHeaders['X-Title'], 'Below the Root (LLM Fork)');
  assert.equal(or.model, 'google/gemma-3-4b-it');
});

test('stripThinking and streaming think filter suppress reasoning blocks cleanly', () => {
  assert.equal(
    stripThinking('<think>internal plan</think>\nSeek the Forgotten Key.'),
    'Seek the Forgotten Key.',
  );
  assert.equal(
    stripThinking('<|channel>thought\nsecret\n<channel|>Peace to you, quester.'),
    'Peace to you, quester.',
  );

  const filter = createThinkStreamFilter();
  const streamed = [
    '<thi', 'nk>hidden reasoning</th', 'ink>Hello ', 'quester<thought>x</thought>!',
  ].map((part) => filter.push(part)).join('');
  const flushed = filter.flush();
  assert.equal((streamed + flushed.tail).trim(), 'Hello quester!');
});

test('chatCompletion streams SSE deltas and collects usage across providers', async () => {
  let seenBody = null;
  let seenAuth = null;
  const baseFetch = sseFetch([
    'data: {"model":"test-gemma","choices":[{"delta":{"reasoning":"pondering"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"<think>nope</think>Peace "}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"and joy!"}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"total_tokens":19}}\n\n',
    'data: [DONE]\n\n',
  ]);
  const fetchFn = async (url, init) => {
    seenBody = JSON.parse(init.body);
    seenAuth = init.headers.Authorization;
    assert.equal(url, 'http://127.0.0.1:8000/v1/chat/completions');
    return baseFetch();
  };

  const deltas = [];
  const res = await chatCompletion(createProfile({ preset: 'vllm' }), {
    messages: [{ role: 'user', content: 'Hail' }],
    presencePenalty: 0.3,
    frequencyPenalty: 0.35,
    stream: true,
    onDelta: (d) => deltas.push(d),
    fetchFn,
  });

  assert.equal(seenAuth, 'Bearer sk-vllm');
  assert.equal(seenBody.stream, true);
  assert.equal(seenBody.presence_penalty, 0.3);
  assert.equal(seenBody.frequency_penalty, 0.35);
  assert.equal(deltas.join(''), 'Peace and joy!');
  assert.equal(res.text, 'Peace and joy!');
  assert.equal(res.reasoning, 'pondering');
  assert.equal(res.usage.total_tokens, 19);
});

test('prompt builder selects gate branches, respects silent roles, and builds prompts directly from npcs.jsonl', () => {
  const falla = npcById(71);
  const villager = npcById(2);
  const trap = npcById(8);
  const lapan = npcById(94);
  const snake = npcById(95);
  const ambusher = npcById(79);

  assert.equal(canSpeak(falla), true);
  assert.equal(canSpeak(lapan), false);
  assert.equal(canSpeak(ambusher), false);
  assert.equal(canSpeak(snake), false);
  assert.equal(canPense(lapan), true);
  assert.equal(canPense(ambusher), true);
  assert.equal(canPense(snake), false);

  assert.equal(selectGateBranch(villager, true), 'gate_passed');
  assert.equal(selectGateBranch(villager, false), 'gate_failed');

  const deniedMsgs = buildSpeakMessages(villager, 'Have you food?', {
    gatePassed: false,
    player: { name: 'Herd', people: 'Erdling' },
  });
  assert.match(deniedMsgs[0].content, /DENIED/);
  assert.match(deniedMsgs[0].content, /empty-handed/i);
  assert.match(deniedMsgs[0].content, /sir or madam/i);
  assert.match(deniedMsgs[0].content, /Herd \(Erdling\)/);
  assert.equal(deniedMsgs[1].content, 'Have you food?');

  const kid = npcById(59);
  const nidGiver = npcById(1);

  const fallaMsgs = buildSpeakMessages(falla, '');
  assert.match(fallaMsgs[0].content, /high in the Grund boughs/);
  assert.match(fallaMsgs[0].content, /Lodging boundary/);
  assert.doesNotMatch(fallaMsgs[0].content, /root dwelling|Room 72|#71|sun-dappled/);

  const personas = JSON.parse(
    readFileSync(new URL('../docs/spec/data/npc-personas.json', import.meta.url), 'utf8'),
  ).personas;
  const neshom = { ...npcById(51), persona: personas['51'] };
  const neshomMsgs = buildSpeakMessages(neshom, 'What does the spirit bell do?');
  assert.match(neshomMsgs[0].content, /hidden doorway in the rock wall/);
  assert.match(neshomMsgs[0].content, /Voice & demeanor:/);
  assert.match(neshomMsgs[0].content, /MANDATORY OPENING REQUIREMENT/);

  const fallaEnriched = { ...npcById(71), persona: personas['71'] };
  const fallaTurn1 = buildSpeakMessages(fallaEnriched, '');
  assert.match(fallaTurn1[0].content, /MANDATORY OPENING REQUIREMENT/);
  assert.match(fallaTurn1[0].content, /belongs to them/i);
  assert.match(fallaTurn1[0].content, /Verified item & direction knowledge/);
  const fallaTurn2 = buildSpeakMessages(fallaEnriched, 'Where is it?', {
    history: [
      { role: 'user', content: 'Hello.' },
      { role: 'assistant', content: 'Seek the Forgotten Key; it belongs to you now.' },
    ],
  });
  assert.doesNotMatch(fallaTurn2[0].content, /MANDATORY OPENING REQUIREMENT/);

  const kidMsgs = buildSpeakMessages(kid, '');
  assert.match(kidMsgs[0].content, /Green-Sky child \(long hair\)/);
  assert.match(kidMsgs[0].content, /Voice: speak like an earnest/);
  assert.match(kidMsgs[0].content, /Lodging boundary/);
  assert.match(kidMsgs[0].content, /Never invent directions, landmarks/i);

  const nidMsgs = buildSpeakMessages(nidGiver, '');
  assert.doesNotMatch(nidMsgs[0].content, /Lodging boundary/);
  assert.match(nidMsgs[0].content, /Commerce boundary/);

  const herald = npcById(70);
  const merchantNpc = npcById(40);
  assert.match(buildSpeakMessages(herald, '')[0].content, /Commerce boundary/);
  const merchantSystem = buildSpeakMessages(merchantNpc, '')[0].content;
  assert.doesNotMatch(merchantSystem, /Commerce boundary/);
  assert.match(merchantSystem, /buy back ordinary spare gear or provisions/i);
  assert.match(merchantSystem, /never sacred relics, keys, or strange elixers/i);

  const followUpMsgs = buildSpeakMessages(falla, 'Tell me more.', {
    history: [
      { role: 'user', content: 'Hello.' },
      { role: 'assistant', content: 'Welcome, friend.' },
    ],
  });
  assert.match(followUpMsgs[0].content, /do NOT repeat these catchphrases/i);

  const trapSpeak = buildSpeakMessages(trap, '');
  assert.match(trapSpeak[0].content, /NEVER confess your plot aloud/);
  assert.doesNotMatch(trapSpeak[0].content, /Lodging boundary/);
  assert.match(trapSpeak[1].content, /opening greeting/i);

  const lapanPense = buildPenseMessages({
    ...lapan,
    persona: { archetype: 'Shy woodland lapan', surroundings: 'Mossy high branch.' },
  });
  assert.match(lapanPense[0].content, /CRITICAL ANIMAL CONSTRAINT/);
  assert.doesNotMatch(lapanPense[0].content, /Character background:/);
  assert.match(lapanPense[0].content, /Surroundings: Mossy high branch\./);
  assert.match(lapanPense[0].content, /rabbit-like/);
  assert.match(lapanPense[0].content, /WARMTH/);

  const fallaPense = buildPenseMessages(fallaEnriched);
  assert.match(fallaPense[0].content, /Character background:/);
  assert.match(fallaPense[0].content, /Surroundings:/);
});

test('speakWithNpc sanitizes output, skips silent creatures, and falls back to canon lines on errors', async () => {
  const falla = npcById(71);
  const snake = npcById(95);
  const profile = createProfile({ preset: 'vllm' });

  const snakeReply = await speakWithNpc(snake, {
    prompt: 'Hello?',
    profile,
    fetchFn: async () => { throw new Error('Should never hit network for silent snake'); },
  });
  assert.equal(snakeReply.skippedLlm, true);
  assert.equal(snakeReply.text, 'NO RESPONSE');

  const okReply = await speakWithNpc(falla, {
    prompt: 'Where is the chamber?',
    profile,
    fetchFn: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        model: 'huihui-gemma-4-e4b-it-abliterated',
        choices: [{ message: { content: '*speaks softly* "D\'ol Falla: Follow the upper boughs toward the forgotten seal."' } }],
      }),
    }),
  });
  assert.equal(okReply.ok, true);
  assert.equal(okReply.usedFallback, false);
  assert.equal(okReply.text, 'Follow the upper boughs toward the forgotten seal.');

  const failedReply = await speakWithNpc(falla, {
    prompt: 'Where is the chamber?',
    profile,
    fetchFn: async () => ({ ok: false, status: 503, text: async () => 'model loading' }),
  });
  assert.equal(failedReply.ok, false);
  assert.equal(failedReply.usedFallback, true);
  assert.equal(failedReply.text, "D'OL FALLA: SEEK THE FORGOTTEN KEY IT NOW BELONGS TO YOU");
});

test('penseAtNpc parses structured emotion/thought and preserves baseline fallback on failure', async () => {
  const trap = npcById(8);
  const lapan = npcById(94);
  const profile = createProfile({ preset: 'vllm' });

  const parsed = parsePenseOutput('EMOTION: COVERT GREED\nTHOUGHT: Rest soon, wanderer, and those shiny tokens are mine.', trap.dialog.gate_passed.pense);
  assert.equal(parsed.usedFallback, false);
  assert.equal(parsed.emotion, 'COVERT GREED');
  assert.equal(parsed.thought, 'Rest soon, wanderer, and those shiny tokens are mine.');

  const animalPense = await penseAtNpc(lapan, {
    profile,
    fetchFn: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: 'EMOTION: GENTLE WARMTH\nFELT: A flutter of fur and sun-warmed bark.' } }],
      }),
    }),
  });
  assert.equal(animalPense.ok, true);
  assert.equal(animalPense.isAnimal, true);
  assert.equal(animalPense.emotion, 'GENTLE WARMTH');
  assert.equal(animalPense.thought, 'A flutter of fur and sun-warmed bark.');

  const fallbackPense = await penseAtNpc(trap, {
    profile,
    fetchFn: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.equal(fallbackPense.ok, false);
  assert.equal(fallbackPense.usedFallback, true);
  assert.equal(fallbackPense.emotion, 'AVARICE');
  assert.equal(fallbackPense.thought, 'SLEEP WELL, FOOL');
});

test('VisitSession keeps multi-turn context per screen stay and resets on visit/mode boundaries', async () => {
  const merchant = npcById(40);
  const falla = npcById(71);
  const profile = createProfile({ preset: 'vllm' });
  const seenRequests = [];

  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    seenRequests.push(body.messages);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: 'mock',
        choices: [{ message: { content: `Turn ${seenRequests.length} reply.` } }],
      }),
    };
  };

  const session = new VisitSession({ maxMessages: 4 });
  await session.speak(merchant, { visit: 1, prompt: '', profile, fetchFn: mockFetch });
  session.recordEvent('Quester bought A ROAST LAPAN for 1 token');
  await session.speak(merchant, { visit: 1, prompt: 'Is it fresh?', profile, fetchFn: mockFetch });

  assert.equal(seenRequests[1].length, 4);
  assert.equal(seenRequests[1][1].role, 'user');
  assert.equal(seenRequests[1][2].role, 'assistant');
  assert.equal(seenRequests[1][2].content, 'Turn 1 reply.');
  assert.match(seenRequests[1][0].content, /Quester bought A ROAST LAPAN/);

  // Turn 3 stays capped to maxMessages (4) and retains alternating user/assistant order.
  await session.speak(merchant, { visit: 1, prompt: 'Thanks!', profile, fetchFn: mockFetch });
  const hist = session.getHistory();
  assert.equal(hist.length, 4);
  assert.equal(hist[0].role, 'user');
  assert.equal(hist[1].role, 'assistant');

  // Leaving and re-entering the screen (visit 2) clears history in 'visit' mode.
  await session.speak(merchant, { visit: 2, prompt: 'Back again!', profile, fetchFn: mockFetch });
  assert.equal(seenRequests[3].length, 2);
  assert.doesNotMatch(seenRequests[3][0].content, /Quester bought A ROAST LAPAN/);

  // Switching to 'quest' mode keeps context across room visits for the same NPC,
  // while still resetting when moving to a different NPC.
  session.setMode('quest');
  await session.speak(merchant, { visit: 3, prompt: 'Still remember me?', profile, fetchFn: mockFetch });
  assert.equal(seenRequests[4].length, 4);

  const npcSwap = session.sync({ questNumber: 1, visit: 4, npcId: falla.id });
  assert.deepEqual(npcSwap, { reset: true, reason: 'npc_changed' });
  assert.equal(session.getHistory().length, 0);

  // Serialization preserves mode, coordinates, messages, and events cleanly.
  session.recordSpeak('Hail elder', 'Peace to you.');
  session.recordEvent('Passed wisdom check');
  const restored = VisitSession.fromJSON(session.toJSON());
  assert.equal(restored.mode, 'quest');
  assert.deepEqual(restored.getHistory(), session.getHistory());
  assert.deepEqual(restored.events, ['Passed wisdom check']);
});

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    dump: () => Object.fromEntries(map),
  };
}

test('assertSafeBaseUrl enforces HTTPS on remote endpoints and allows loopback HTTP only', async () => {
  assert.equal(assertSafeBaseUrl('https://openrouter.ai/api/v1///'), 'https://openrouter.ai/api/v1');
  assert.equal(assertSafeBaseUrl('http://127.0.0.1:8000/v1/'), 'http://127.0.0.1:8000/v1');
  assert.equal(assertSafeBaseUrl('http://localhost:11434/v1'), 'http://localhost:11434/v1');
  assert.equal(assertSafeBaseUrl('http://[::1]:8000/v1'), 'http://[::1]:8000/v1');

  for (const bad of ['http://example.com/v1', 'http://192.168.1.5:8000/v1', 'javascript:alert(1)', 'file:///etc/passwd', 'not-a-url', '']) {
    assert.throws(() => assertSafeBaseUrl(bad));
  }

  let fetched = false;
  const neverFetch = async () => { fetched = true; return { ok: true, json: async () => ({}) }; };
  await assert.rejects(() => chatCompletion(
    createProfile({ preset: 'custom', baseUrl: 'http://example.com/v1', model: 'm', apiKey: 'secret' }),
    { messages: [{ role: 'user', content: 'hi' }], fetchFn: neverFetch },
  ), /HTTPS/);
  await assert.rejects(() => listModels(
    createProfile({ preset: 'custom', baseUrl: 'http://example.com/v1', apiKey: 'secret' }),
    { fetchFn: neverFetch },
  ), /HTTPS/);
  assert.equal(fetched, false);
});

test('keystore encrypts secrets with a non-extractable AES-GCM key, fresh IVs, and provider-bound AAD', async () => {
  const keyStore = createMemoryKeyStore();
  const secret = 'sk-or-v1-secret-token-7a9f';

  const env1 = await encryptSecret(secret, { aad: 'openrouter', keyStore });
  const env2 = await encryptSecret(secret, { aad: 'openrouter', keyStore });

  assert.equal(env1.alg, 'AES-GCM');
  assert.notEqual(env1.iv, env2.iv, 'each encryption must generate a fresh IV');
  assert.notEqual(env1.ct, env2.ct, 'ciphertexts must differ under random IVs');
  assert.doesNotMatch(JSON.stringify(env1), /secret-token|7a9f|sk-or/);

  // Stored master key must be non-extractable so raw key bytes cannot be exported via JS.
  const masterKey = await keyStore.get();
  assert.ok(masterKey);
  assert.equal(masterKey.extractable, false);
  await assert.rejects(() => globalThis.crypto.subtle.exportKey('raw', masterKey));

  // Matching AAD decrypts cleanly; wrong AAD or tampered ciphertext fails GCM authentication.
  assert.equal(await decryptSecret(env1, { aad: 'openrouter', keyStore }), secret);
  assert.equal(await decryptSecret(env2, { aad: 'openrouter', keyStore }), secret);
  await assert.rejects(() => decryptSecret(env1, { aad: 'custom', keyStore }));
  const tampered = { ...env1, ct: `${env1.ct.slice(0, -2)}AA` };
  await assert.rejects(() => decryptSecret(tampered, { aad: 'openrouter', keyStore }));
});

test('config encrypts API keys per provider in localStorage, preserves keys on model change, and migrates legacy plaintext', async () => {
  const local = memoryStorage();
  const session = memoryStorage();
  const keyStore = createMemoryKeyStore();
  const storages = { local, session, keyStore };

  const initial = await loadLlmConfig(storages);
  assert.equal(initial.enabled, false);
  assert.equal(initial.preset, 'openrouter');
  assert.equal(initial.rememberKey, true);
  assert.equal(initial.apiKey, '');
  assert.equal(initial.keySource, 'none');

  // Default: key is stored encrypted in localStorage, never plaintext anywhere.
  const saved = await saveLlmConfig({
    enabled: true,
    preset: 'openrouter',
    model: 'mistralai/mistral-nemo',
    apiKey: 'sk-or-test-key-7a9f',
  }, storages);
  assert.equal(saved.keySource, 'local');
  assert.equal(saved.keyEncrypted, true);
  assert.equal(saved.apiKey, 'sk-or-test-key-7a9f');
  assert.equal(session.getItem(API_KEY_STORAGE_KEY), null);
  assert.ok(local.getItem(API_KEY_STORAGE_KEY));
  assert.doesNotMatch(local.getItem(API_KEY_STORAGE_KEY), /sk-or-test-key|7a9f/);
  assert.doesNotMatch(local.getItem(SETTINGS_STORAGE_KEY), /sk-or-test-key|7a9f/);
  assert.equal(maskApiKey(saved.apiKey), '••••7a9f');
  assert.equal(maskApiKey('abc'), '••••');
  assert.equal(maskApiKey(''), '');

  // Synchronous settings check detects stored encrypted key before async decryption finishes.
  const syncPreview = loadLlmSettings({ local, session });
  assert.equal(syncPreview.hasStoredKey, true);
  assert.deepEqual(syncPreview.storedPresets, ['openrouter']);

  // Changing ONLY the model keeps the existing encrypted API key untouched.
  const modelChanged = await saveLlmConfig({
    model: 'google/gemini-3.1-pro-preview',
  }, storages);
  assert.equal(modelChanged.model, 'google/gemini-3.1-pro-preview');
  assert.equal(modelChanged.apiKey, 'sk-or-test-key-7a9f');
  assert.equal(modelChanged.keySource, 'local');

  // Reloading in a fresh tab (empty sessionStorage) decrypts the saved key automatically.
  const reloaded = await loadLlmConfig({ local, session: memoryStorage(), keyStore });
  assert.equal(reloaded.model, 'google/gemini-3.1-pro-preview');
  assert.equal(reloaded.apiKey, 'sk-or-test-key-7a9f');
  assert.equal(reloaded.keyEncrypted, true);

  // Switching to Ollama does NOT leak OpenRouter's key, and switching back preserves OpenRouter's key.
  const onOllama = await saveLlmConfig({ preset: 'ollama', model: 'gemma4:e4b' }, storages);
  assert.equal(onOllama.apiKey, '');
  assert.equal(profileFromConfig(onOllama).apiKey, 'ollama');
  assert.equal(keyForPreset(onOllama, 'openrouter'), 'sk-or-test-key-7a9f');

  // Adding a Custom provider key keeps both providers isolated; forgetting Custom preserves OpenRouter.
  const onCustom = await saveLlmConfig({
    preset: 'custom',
    baseUrl: 'https://api.example.com/v1',
    model: 'my-model',
    apiKey: 'sk-custom-4321',
  }, storages);
  assert.equal(onCustom.apiKey, 'sk-custom-4321');
  assert.equal(keyForPreset(onCustom, 'openrouter'), 'sk-or-test-key-7a9f');

  const afterClearCustom = await clearLlmKey(storages, { preset: 'custom' });
  assert.equal(keyForPreset(afterClearCustom, 'custom'), '');
  assert.equal(keyForPreset(afterClearCustom, 'openrouter'), 'sk-or-test-key-7a9f');

  // Replacing OpenRouter's key updates only OpenRouter without changing the chosen model.
  const rotated = await saveLlmConfig({
    preset: 'openrouter',
    model: 'google/gemini-3.1-pro-preview',
    apiKey: 'sk-or-rotated-9999',
  }, storages);
  assert.equal(rotated.apiKey, 'sk-or-rotated-9999');
  assert.equal(rotated.model, 'google/gemini-3.1-pro-preview');

  // Opting into tab-only moves ciphertext to sessionStorage and actively wipes localStorage.
  const tabOnly = await saveLlmConfig({ rememberKey: false }, storages);
  assert.equal(tabOnly.keySource, 'session');
  assert.equal(local.getItem(API_KEY_STORAGE_KEY), null);
  assert.ok(session.getItem(API_KEY_STORAGE_KEY));
  assert.doesNotMatch(session.getItem(API_KEY_STORAGE_KEY), /sk-or-rotated|9999/);

  // Opting back into localStorage migrates ciphertext back and wipes sessionStorage.
  const backToLocal = await saveLlmConfig({ rememberKey: true }, storages);
  assert.equal(backToLocal.keySource, 'local');
  assert.equal(session.getItem(API_KEY_STORAGE_KEY), null);
  assert.ok(local.getItem(API_KEY_STORAGE_KEY));

  // If the browser keystore is wiped, loadLlmConfig degrades cleanly without crashing.
  await keyStore.delete();
  const afterKeyWipe = await loadLlmConfig(storages);
  assert.equal(afterKeyWipe.apiKey, '');
  assert.deepEqual(afterKeyWipe.unreadablePresets, ['openrouter']);

  // Forget key wipes all slots cleanly.
  const forgotten = await clearLlmKey(storages);
  assert.equal(forgotten.apiKey, '');
  assert.equal(forgotten.keySource, 'none');
  assert.equal(session.getItem(API_KEY_STORAGE_KEY), null);
  assert.equal(local.getItem(API_KEY_STORAGE_KEY), null);

  // Legacy plaintext `btr.llm.key.v1` is automatically migrated to encrypted `btr.llm.keys.v2` and deleted.
  const legacyLocal = memoryStorage();
  const legacySession = memoryStorage();
  const legacyKeyStore = createMemoryKeyStore();
  legacyLocal.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({
    enabled: true,
    preset: 'openrouter',
    model: 'google/gemini-3.1-pro-preview',
    rememberKey: true,
  }));
  legacyLocal.setItem(LEGACY_API_KEY_STORAGE_KEY, 'sk-or-legacy-plain-1234');
  const migrated = await loadLlmConfig({ local: legacyLocal, session: legacySession, keyStore: legacyKeyStore });
  assert.equal(migrated.apiKey, 'sk-or-legacy-plain-1234');
  assert.equal(migrated.keySource, 'local');
  assert.equal(migrated.keyEncrypted, true);
  assert.equal(legacyLocal.getItem(LEGACY_API_KEY_STORAGE_KEY), null);
  assert.ok(legacyLocal.getItem(API_KEY_STORAGE_KEY));
  assert.doesNotMatch(legacyLocal.getItem(API_KEY_STORAGE_KEY), /legacy-plain|1234/);

  // When Web Crypto is unavailable, plaintext is NEVER written to localStorage or sessionStorage.
  const noCryptoLocal = memoryStorage();
  const noCryptoSession = memoryStorage();
  const memOnly = await saveLlmConfig({
    enabled: true,
    preset: 'openrouter',
    model: 'm',
    apiKey: 'sk-or-never-plain',
  }, { local: noCryptoLocal, session: noCryptoSession, cryptoObj: null });
  assert.equal(memOnly.apiKey, 'sk-or-never-plain');
  assert.equal(memOnly.keySource, 'memory');
  assert.equal(memOnly.storageUnavailable, true);
  assert.equal(noCryptoLocal.getItem(API_KEY_STORAGE_KEY), null);
  assert.equal(noCryptoSession.getItem(API_KEY_STORAGE_KEY), null);
  assert.doesNotMatch(noCryptoLocal.getItem(SETTINGS_STORAGE_KEY), /never-plain/);

  assert.equal(isProfileReady(profileFromConfig({ preset: 'openrouter', model: 'm', apiKey: '' })), false);
  assert.equal(isProfileReady(profileFromConfig({ preset: 'openrouter', model: 'm', apiKey: 'k' })), true);
  assert.equal(isProfileReady(profileFromConfig({ preset: 'vllm', model: '', apiKey: '' })), true);
});

test('buildNpcNode matches every npcs.jsonl entry and attaches personas + grounded titles', async () => {
  const { data, pomma } = await talkFixture();
  const personas = JSON.parse(
    readFileSync(new URL('../docs/spec/data/npc-personas.json', import.meta.url), 'utf8'),
  );
  const titleArtRooms = new Set(['T3', 'U3', 'T4', 'U4']);
  const built = data.creatures
    .filter((def) => !titleArtRooms.has(data.roomById.get(def.room).code))
    .map((def) => buildNpcNode(data, def));

  assert.equal(built.length, NPCS.length);
  for (let i = 0; i < NPCS.length; i++) {
    assert.deepEqual(built[i], NPCS[i], `mismatch for creature #${NPCS[i].id}`);
  }

  const neshomDef = data.creatureByState.get(51);
  const neshom = buildNpcNode(data, neshomDef, personas);
  assert.ok(neshom.persona?.knows?.length > 0);
  assert.equal(displayTitleFor(neshom), "D'ol Neshom");
  assert.equal(displayTitleFor(buildNpcNode(data, data.creatureByState.get(40))), 'Barter Merchant');
  assert.equal(displayTitleFor(buildNpcNode(data, data.creatureByState.get(59))), 'Green-Sky Child');
  assert.equal(displayTitleFor(buildNpcNode(data, data.creatureByState.get(94))), 'Lapan');

  const s = questState(data, pomma);
  const ctx = buildTurnContext(s, data.creatureByState.get(40), { gatePassed: true, actionOutcome: 'Greeted' });
  assert.equal(ctx.player.name, 'Pomma');
  assert.equal(ctx.player.people, 'Kindar');
  assert.match(ctx.paramsNote, /Stocks .* for 1 token/);
  assert.equal(ctx.actionOutcome, 'Greeted');

  const neshomCtx = buildTurnContext(s, neshomDef);
  const wiseChildCtx = buildTurnContext(s, data.creatureByState.get(60));
  assert.match(neshomCtx.paramsNote ?? '', /Can offer A SPIRIT BELL/);
  assert.doesNotMatch(wiseChildCtx.paramsNote ?? '', /Can offer/);
});

test('dialog and verbs emit single { llm } events in live play and zero during demos or apply replay', async () => {
  const { run, faceCreature, data, pomma } = await talkFixture();

  // Direct executeCommand (applying: true) emits zero { llm } events.
  const applyState = questState(data, pomma);
  faceCreature(applyState, 4);
  applyState.events.length = 0;
  executeCommand(applyState, 'SPEAK');
  assert.equal(applyState.events.filter((e) => 'llm' in e).length, 0);

  // Demo mode emits zero { llm } events.
  const demoState = questState(data, pomma);
  faceCreature(demoState, 4);
  demoState.demo = { name: 'quest' };
  demoState.events.length = 0;
  run(demoState, menuReads('SPEAK'));
  assert.equal(demoState.events.filter((e) => 'llm' in e).length, 0);

  // Live Session chooseCommand emits exactly ONE { llm } speak event (not duplicated by apply + draft).
  const stick = { read: () => IDLE, pace: 0, reset() {}, handoff() {}, fresh() { return true; } };
  const liveSession = new Session(data, stick, { initial: { mode: 'quest', character: 0, room: 19 } });
  const liveState = liveSession.state;
  const c = liveState.creature;
  c.facing = -1;
  c.countdown = 1e9;
  liveState.player.col = c.col - 2;
  liveState.player.row = c.row;
  liveState.player.facing = 1;
  liveState.events.length = 0;
  const script = [...menuReads('SPEAK'), J.idle, J.fire, J.idle, J.fire, J.up];
  let idx = 0;
  liveState.input = {
    pace: 0,
    read: () => script[idx++] || J.up,
  };
  liveState.stop = { reason: 'menu' };
  liveState.active = true;
  let seenLlm = [];
  for (let i = 0; i < 400; i++) {
    liveSession.step();
    seenLlm.push(...liveState.events.filter((e) => 'llm' in e).map((e) => e.llm));
    liveState.events.length = 0;
    if (i > 5 && !liveState.verb) break;
  }
  assert.equal(seenLlm.length, 1);
  assert.equal(seenLlm[0].kind, 'speak');
  assert.equal(seenLlm[0].creatureId, c.def.state_id);
  assert.doesNotMatch(seenLlm[0].outcome, /SPIRIT BELL/);

  // Distant PENSE emits depth: 'emotion'; adjacent animal PENSE emits depth: 'message' + animalReward.
  const farState = questState(data, pomma);
  faceCreature(farState, 4);
  farState.player.col = 2;
  farState.events.length = 0;
  run(farState, menuReads('PENSE'));
  const farLlm = farState.events.filter((e) => 'llm' in e).map((e) => e.llm);
  assert.equal(farLlm.length, 1);
  assert.equal(farLlm[0].kind, 'pense');
  assert.equal(farLlm[0].depth, 'emotion');

  const animalState = questState(data, pomma);
  faceCreature(animalState, 67);
  animalState.events.length = 0;
  run(animalState, menuReads('PENSE'));
  const animalLlm = animalState.events.filter((e) => 'llm' in e).map((e) => e.llm);
  assert.equal(animalLlm.length, 1);
  assert.equal(animalLlm[0].depth, 'message');
  assert.equal(animalLlm[0].animalReward, true);

  // BUY emits a visit event note.
  const buyState = questState(data, pomma);
  faceCreature(buyState, 26);
  give(buyState, CLASS.TOKEN);
  buyState.events.length = 0;
  run(buyState, menuReads('BUY'));
  const buyLlm = buyState.events.filter((e) => 'llm' in e).map((e) => e.llm);
  assert.equal(buyLlm.length, 1);
  assert.equal(buyLlm[0].kind, 'event');
  assert.match(buyLlm[0].note, /paid 1 token to buy/i);

  // Resting in #27's trap nid (room U1) emits a stolen-token event note on restTick.
  const tf = await timeFixture();
  const trapState = questState(tf.data, tf.pomma);
  const u1 = tf.data.roomByCode.get('U1').room;
  tf.underNid(trapState, u1);
  give(trapState, CLASS.TOKEN);
  trapState.offered = 'nid';
  trapState.resting = { ticks: 8 * 20 - 1 };
  trapState.input = { read: () => IDLE };
  trapState.events.length = 0;
  restTick(trapState);
  const trapLlm = trapState.events.filter((e) => 'llm' in e).map((e) => e.llm);
  assert.equal(trapLlm.length, 1);
  assert.equal(trapLlm[0].kind, 'event');
  assert.equal(trapLlm[0].creatureId, 27);
  assert.match(trapLlm[0].note, /stole their token/i);
});

test('build-site moduleGraph resolves nested src/llm/*.js modules cleanly', () => {
  const read = (name) => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8');
  const graph = moduleGraph(read, 'main.js');
  for (const mod of [
    'main.js',
    'llm/ui.js',
    'llm/provider.js',
    'llm/keystore.js',
    'llm/config.js',
    'llm/npc-data.js',
    'llm/prompt.js',
    'llm/dialogue.js',
    'llm/session.js',
    'llm/model-picker.js',
  ]) {
    assert.ok(graph.includes(mod), `moduleGraph should include ${mod}`);
  }
});

test('model-picker normalizes model metadata, pricing, and context length', () => {
  assert.equal(formatContextLength(1_048_576), '1M');
  assert.equal(formatContextLength(128_000), '128k');
  assert.equal(formatContextLength(512), '512');
  assert.equal(formatContextLength(-1), '');
  assert.equal(formatContextLength(null), '');

  assert.equal(formatPricing({ prompt: '0', completion: '0' }), 'FREE');
  assert.equal(formatPricing({ prompt: '0.00000002', completion: '0.00000004' }), '$0.02/$0.04');
  assert.equal(formatPricing({ prompt: '0.000003', completion: '0.000015' }), '$3/$15');
  assert.equal(formatPricing({ prompt: '-1', completion: '-1' }), '');
  assert.equal(formatPricing(null), '');

  assert.deepEqual(normalizeModelEntry('  local/model-a  '), {
    id: 'local/model-a',
    name: '',
    contextLabel: '',
    pricingLabel: '',
  });
  assert.deepEqual(
    normalizeModelEntry({
      id: 'google/gemini-2.5-flash',
      name: 'Google: Gemini 2.5 Flash',
      top_provider: { context_length: 1_000_000 },
      pricing: { prompt: '0.00000015', completion: '0.00000060' },
    }),
    {
      id: 'google/gemini-2.5-flash',
      name: 'Google: Gemini 2.5 Flash',
      contextLabel: '1M',
      pricingLabel: '$0.15/$0.60',
    },
  );
  assert.deepEqual(
    normalizeModelEntry({
      id: 'huihui-gemma-4-e4b-it-abliterated',
      max_model_len: 8192,
    }),
    {
      id: 'huihui-gemma-4-e4b-it-abliterated',
      name: '',
      contextLabel: '8k',
      pricingLabel: '',
    },
  );
  assert.equal(normalizeModelEntry({ name: 'missing-id' }), null);

  const list = normalizeModelList([
    { id: 'openai/gpt-4o-mini', context_length: 128_000 },
    { id: 'anthropic/claude-sonnet-4' },
    { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', pricing: { prompt: '0', completion: '0' } },
    null,
  ]);
  assert.deepEqual(
    list.map((m) => m.id),
    ['anthropic/claude-sonnet-4', 'openai/gpt-4o-mini'],
  );
  assert.equal(list[0].name, 'Claude Sonnet 4');
  assert.equal(list[0].pricingLabel, 'FREE');
});

test('filterModels ranks exact, prefix, slug, and multi-token matches cleanly', () => {
  const models = normalizeModelList([
    { id: 'google/gemma-3-27b-it:free', name: 'Google: Gemma 3 27B (free)' },
    { id: 'mistralai/mistral-nemo', name: 'Mistral: Mistral Nemo' },
    { id: 'qwen/qwen3-coder', name: 'Qwen: Qwen3 Coder' },
    { id: 'meta-llama/llama-3.3-70b-instruct', name: 'Meta: Llama 3.3 70B' },
    { id: 'deepseek/deepseek-r1', name: 'DeepSeek: R1' },
  ]);

  const all = filterModels(models, '', { limit: 3 });
  assert.equal(all.totalMatches, 5);
  assert.equal(all.items.length, 3);

  const bySlugPrefix = filterModels(models, 'gemma');
  assert.deepEqual(bySlugPrefix.items.map((m) => m.id), ['google/gemma-3-27b-it:free']);

  const byTokens = filterModels(models, 'gemma free');
  assert.deepEqual(byTokens.items.map((m) => m.id), ['google/gemma-3-27b-it:free']);

  const byRank = filterModels(
    normalizeModelList([
      { id: 'aaa/custom-alias', name: 'Custom qwen3-coder build' },
      { id: 'bbb/fast-qwen3-coder' },
      { id: 'zzz/qwen3-coder-wrapper' },
      { id: 'qwen3-coder-next' },
      { id: 'qwen3-coder' },
    ]),
    'qwen3-coder',
  );
  assert.deepEqual(byRank.items.map((m) => m.id), [
    'qwen3-coder',
    'qwen3-coder-next',
    'zzz/qwen3-coder-wrapper',
    'bbb/fast-qwen3-coder',
    'aaa/custom-alias',
  ]);
});

test('speakWithNpc retries once when reasoning exhausts max_tokens and surfaces empty-length error', async () => {
  const falla = npcById(71);
  const profile = createProfile({ preset: 'openrouter', model: 'google/gemini-4-hydrogen', apiKey: 'sk-test' });

  const seenMaxTokens = [];
  const deltas = [];
  let attempt = 0;
  const recovered = await speakWithNpc(falla, {
    prompt: 'Hello?',
    profile,
    stream: true,
    onDelta: (d) => deltas.push(d),
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init.body);
      seenMaxTokens.push(body.max_tokens);
      attempt += 1;
      if (attempt === 1) {
        return sseFetch([
          'data: {"model":"google/gemini-4-hydrogen","choices":[{"delta":{"reasoning_details":[{"text":"Thinking through persona..."}]}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
          'data: [DONE]\n\n',
        ])();
      }
      return sseFetch([
        'data: {"model":"google/gemini-4-hydrogen","choices":[{"delta":{"content":"Seek the Forgotten Key; "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"it belongs to you now."}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ])();
    },
  });

  assert.equal(attempt, 2);
  assert.ok(seenMaxTokens[0] >= 1024);
  assert.ok(seenMaxTokens[1] >= 4096);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.usedFallback, false);
  assert.equal(recovered.finishReason, 'stop');
  assert.equal(deltas.join(''), 'Seek the Forgotten Key; it belongs to you now.');
  assert.equal(recovered.text, 'Seek the Forgotten Key; it belongs to you now.');

  let exhaustedCalls = 0;
  const exhausted = await speakWithNpc(falla, {
    prompt: 'Hello?',
    profile,
    stream: true,
    fetchFn: async () => {
      exhaustedCalls += 1;
      return sseFetch([
        'data: {"model":"google/gemini-4-hydrogen","choices":[{"delta":{"reasoning_details":[{"summary":"Long chain of thought"}]}}]}\n\n',
        'data: {"choices":[{"delta":{"content":null},"finish_reason":"length"}]}\n\n',
        'data: [DONE]\n\n',
      ])();
    },
  });

  assert.equal(exhaustedCalls, 2);
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.usedFallback, true);
  assert.equal(exhausted.finishReason, 'length');
  assert.equal(exhausted.reasoning, 'Long chain of thought');
  assert.equal(exhausted.error, 'LLM exhausted max_tokens while thinking (empty reply)');
});

test('penseAtNpc retries once on length-exhausted empty reply and reports token exhaustion cleanly', async () => {
  const trap = npcById(8);
  const profile = createProfile({ preset: 'openrouter', model: 'google/gemini-4-hydrogen', apiKey: 'sk-test' });

  const seenMaxTokens = [];
  let attempt = 0;
  const recovered = await penseAtNpc(trap, {
    profile,
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init.body);
      seenMaxTokens.push(body.max_tokens);
      attempt += 1;
      if (attempt === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            model: 'google/gemini-4-hydrogen',
            choices: [{
              finish_reason: 'length',
              message: {
                content: '',
                reasoning_details: [{ text: 'Weighing deceptive intent' }],
              },
            }],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: 'google/gemini-4-hydrogen',
          choices: [{
            finish_reason: 'stop',
            message: {
              content: 'EMOTION: COVERT GREED\nTHOUGHT: Rest soon, pilgrim.',
            },
          }],
        }),
      };
    },
  });

  assert.equal(attempt, 2);
  assert.ok(seenMaxTokens[0] >= 1024);
  assert.ok(seenMaxTokens[1] >= 4096);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.usedFallback, false);
  assert.equal(recovered.finishReason, 'stop');
  assert.equal(recovered.emotion, 'COVERT GREED');
  assert.equal(recovered.thought, 'Rest soon, pilgrim.');

  let exhaustedCalls = 0;
  const exhausted = await penseAtNpc(trap, {
    profile,
    fetchFn: async () => {
      exhaustedCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: 'google/gemini-4-hydrogen',
          choices: [{
            finish_reason: 'length',
            message: {
              content: null,
              reasoning_details: [{ summary: 'Exhausted PENSE reasoning' }],
            },
          }],
        }),
      };
    },
  });

  assert.equal(exhaustedCalls, 2);
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.usedFallback, true);
  assert.equal(exhausted.finishReason, 'length');
  assert.equal(exhausted.reasoning, 'Exhausted PENSE reasoning');
  assert.equal(exhausted.error, 'LLM exhausted max_tokens while thinking (empty PENSE)');
});

test('isTextChatModel and normalizeModelList filter out music, image, video, embedding, and batch models', () => {
  const catalog = [
    {
      id: 'google/lyria-3-pro-preview',
      architecture: { output_modalities: ['text', 'audio'] },
      endpoints: ['/api/v1/chat/completions'],
    },
    {
      id: 'openai/gpt-audio',
      architecture: { output_modalities: ['text', 'audio'] },
      endpoints: ['/api/v1/chat/completions'],
    },
    {
      id: 'google/gemini-nano-banana-2.1',
      architecture: { output_modalities: ['image', 'text'] },
      endpoints: ['/api/v1/chat/completions', '/api/v1/images'],
    },
    {
      id: 'openai/gpt-5-image',
      architecture: { modality: 'text+image->text+image' },
      endpoints: ['/api/v1/chat/completions', '/api/v1/images'],
    },
    {
      id: 'google/gemini-omni-1.2-flash',
      architecture: { output_modalities: ['text', 'video'] },
      endpoints: ['/api/v1/chat/completions', '/api/v1/videos'],
    },
    {
      id: 'google/gemini-4-hydrogen:batch',
      architecture: { output_modalities: ['text'] },
      endpoints: ['/api/v1/batches'],
    },
    'dall-e-3',
    'whisper-1',
    'text-embedding-3-small',
    'flux-pro',
    'veo-3',
    {
      id: 'google/gemini-4-hydrogen',
      architecture: { modality: 'text+image+file+audio+video->text', output_modalities: ['text'] },
      endpoints: ['/api/v1/chat/completions'],
    },
    {
      id: 'deepseek/deepseek-v4-flash-vision-exp',
      architecture: { output_modalities: ['text'] },
      endpoints: ['/api/v1/chat/completions'],
    },
    {
      id: 'qwen/qwen3.8-omni-flash',
      architecture: { output_modalities: ['text'] },
      endpoints: ['/api/v1/chat/completions'],
    },
    {
      id: 'openrouter/auto',
      architecture: { output_modalities: ['text', 'image'] },
      endpoints: ['/api/v1/chat/completions'],
    },
    'huihui-gemma-4-e4b-it-abliterated',
    'gemma4:e4b',
  ];

  assert.equal(isTextChatModel(catalog[0]), false);
  assert.equal(isTextChatModel(catalog[2]), false);
  assert.equal(isTextChatModel(catalog[4]), false);
  assert.equal(isTextChatModel(catalog[5]), false);
  assert.equal(isTextChatModel('dall-e-3'), false);
  assert.equal(isTextChatModel('google/gemini-4-hydrogen'), true);

  const filtered = normalizeModelList(catalog);
  assert.deepEqual(
    filtered.map((m) => m.id),
    [
      'deepseek/deepseek-v4-flash-vision-exp',
      'gemma4:e4b',
      'google/gemini-4-hydrogen',
      'huihui-gemma-4-e4b-it-abliterated',
      'openrouter/auto',
      'qwen/qwen3.8-omni-flash',
    ],
  );

  const unfiltered = normalizeModelList(catalog, { textChatOnly: false });
  assert.equal(unfiltered.length, catalog.length);
});

test('resolveSettingsEnabled keeps AI on when saving unless the user explicitly unchecked it', () => {
  // Fresh settings saved via Save & Play without touching the enable checkbox turn AI on.
  assert.equal(resolveSettingsEnabled({ checked: false, userTouchedEnabled: false }), true);
  // Already-enabled or explicitly checked settings stay on.
  assert.equal(resolveSettingsEnabled({ checked: true, userTouchedEnabled: false }), true);
  assert.equal(resolveSettingsEnabled({ checked: true, userTouchedEnabled: true }), true);
  // Explicitly unchecking "Enable AI Personas" disables AI (Classic 1984 mode).
  assert.equal(resolveSettingsEnabled({ checked: false, userTouchedEnabled: true }), false);
});

test('OFFER of a shuba or vine rope to Raamo emits a single victory LLM event with stats in live play only', async () => {
  const { press, run, faceCreature, data, pomma } = await talkFixture();
  const geRoom = data.roomByCode.get('GE').room;

  // Live OFFER of a shuba to Raamo emits one victory event carrying exact rescue & stat metadata.
  const liveShuba = questState(data, pomma);
  faceCreature(liveShuba, geRoom);
  liveShuba.clock.day = 4;
  give(liveShuba, CLASS.SHUBA);
  liveShuba.events.length = 0;
  run(liveShuba, [...menuReads('OFFER'), ...page(0), ...press(), ...press()]);
  const shubaVictory = liveShuba.events.filter((e) => e.llm?.kind === 'victory').map((e) => e.llm);
  assert.equal(shubaVictory.length, 1);
  assert.equal(shubaVictory[0].creatureId, 73);
  assert.equal(shubaVictory[0].offeredItem, 'A SHUBA');
  assert.equal(shubaVictory[0].day, 4);
  assert.equal(shubaVictory[0].rank, 'MASTER QUESTER');
  assert.equal(typeof shubaVictory[0].playTime, 'string');
  assert.equal(typeof shubaVictory[0].completion, 'number');
  assert.ok(shubaVictory[0].completion >= 20);
  assert.equal(shubaVictory[0].spiritLimit, liveShuba.player.spiritLimit);

  // Live OFFER of a vine rope also emits victory with accurate offeredItem & rank.
  const liveRope = questState(data, pomma);
  faceCreature(liveRope, geRoom);
  liveRope.clock.day = 30;
  give(liveRope, CLASS.ROPE);
  liveRope.events.length = 0;
  run(liveRope, [...menuReads('OFFER'), ...page(0), ...press(), ...press()]);
  const ropeVictory = liveRope.events.filter((e) => e.llm?.kind === 'victory').map((e) => e.llm);
  assert.equal(ropeVictory.length, 1);
  assert.equal(ropeVictory[0].offeredItem, 'A VINE ROPE');
  assert.equal(ropeVictory[0].rank, 'GIFTED QUESTER');

  // Demo mode emits zero victory LLM events.
  const demoState = questState(data, pomma);
  faceCreature(demoState, geRoom);
  demoState.demo = { name: 'quest' };
  give(demoState, CLASS.SHUBA);
  demoState.events.length = 0;
  run(demoState, [...menuReads('OFFER'), ...page(0), ...press(), ...press()]);
  assert.equal(demoState.events.filter((e) => 'llm' in e).length, 0);
});

test('victoryMonologue and VisitSession.victory generate Raamo gratitude grounded in offered item and prior chat', async () => {
  const personas = JSON.parse(
    readFileSync(new URL('../docs/spec/data/npc-personas.json', import.meta.url), 'utf8'),
  );
  const raamoBase = NPCS.find((n) => n.id === 73);
  assert.ok(raamoBase);
  const raamo = { ...raamoBase, persona: personas['73'] };

  const messages = buildVictoryMessages(
    raamo,
    { offeredItem: 'A SHUBA', day: 1, rank: 'MASTER QUESTER', playTime: '00:12:00', completion: 40 },
    {
      player: { name: 'Herd', people: 'Erdling', description: 'strong and earnest' },
      history: [
        { role: 'user', content: 'I shall give you my one and only shuba, Raamo.' },
        { role: 'assistant', content: 'Your kindness humbles my spirit, friend.' },
      ],
    },
  );
  assert.equal(messages[0].role, 'system');
  assert.match(messages[0].content, /a shuba/i);
  assert.match(messages[0].content, /Herd \(Erdling/);
  assert.match(messages[0].content, /Do NOT mention game statistics/i);
  assert.equal(messages[1].content, 'I shall give you my one and only shuba, Raamo.');
  assert.match(messages.at(-1).content, /hands you a shuba/i);

  // Streaming via VisitSession.victory carries prior chamber conversation forward and sanitizes output.
  const session = new VisitSession({ mode: 'visit' });
  const profile = createProfile({ preset: 'vllm' });
  const capturedBodies = [];
  const sseFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    capturedBodies.push(body);
    const chunks = body.messages.some((m) => /hands you a vine rope/i.test(m.content))
      ? ['data: {"choices":[{"delta":{"content":"\\"Raamo: "}}]}\n\n',
         'data: {"choices":[{"delta":{"content":"You have saved my life with this vine rope, Herd. "}}]}\n\n',
         'data: {"choices":[{"delta":{"content":"Green-Sky shall remember your courage.\\""},"finish_reason":"stop"}]}\n\n',
         'data: [DONE]\n\n']
      : ['data: {"choices":[{"delta":{"content":"Please help me climb out with a rope or shuba."},"finish_reason":"stop"}]}\n\n',
         'data: [DONE]\n\n'];
    const enc = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(enc.encode(c));
        controller.close();
      },
    });
    return { ok: true, status: 200, body: stream };
  };

  await session.speak(raamo, {
    questNumber: 1,
    visit: 5,
    prompt: 'Hold on, I brought a vine rope for you!',
    profile,
    stream: true,
    fetchFn: sseFetch,
  });

  const deltas = [];
  const res = await session.victory(raamo, {
    questNumber: 1,
    visit: 5,
    victory: { offeredItem: 'A VINE ROPE', day: 7, rank: 'MASTER QUESTER', playTime: '00:30:00', completion: 75 },
    context: { player: { name: 'Herd', people: 'Erdling' } },
    profile,
    stream: true,
    onDelta: (d) => deltas.push(d),
    fetchFn: sseFetch,
  });
  assert.equal(res.ok, true);
  assert.equal(res.usedFallback, false);
  assert.equal(res.text, 'You have saved my life with this vine rope, Herd. Green-Sky shall remember your courage.');
  assert.ok(deltas.length >= 2);
  assert.ok(
    capturedBodies[1].messages.some((m) => m.role === 'user' && m.content.includes('brought a vine rope')),
    'victory monologue should preserve prior Raamo chat context',
  );

  // Error falls back cleanly to canonical 1984 victory monologue.
  const fallbackRes = await victoryMonologue(raamo, {
    victory: { offeredItem: 'A SHUBA' },
    profile,
    fetchFn: async () => { throw new Error('network down'); },
  });
  assert.equal(fallbackRes.ok, false);
  assert.equal(fallbackRes.usedFallback, true);
  assert.equal(fallbackRes.text, CANON_VICTORY_MONOLOGUE);
});
