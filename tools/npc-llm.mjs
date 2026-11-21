#!/usr/bin/env node
/**
 * Standalone CLI harness for testing NPC dialogue (`SPEAK` / `PENSE`) directly against
 * `docs/spec/data/npcs.jsonl` JSON nodes using vLLM, Ollama, or OpenRouter.
 *
 * Examples:
 *   node tools/npc-llm.mjs --list
 *   node tools/npc-llm.mjs --id 71 --prompt "Where is Raamo?"
 *   node tools/npc-llm.mjs --id 8 --mode pense
 *   node tools/npc-llm.mjs --id 71 -i --stream
 *   node tools/npc-llm.mjs --provider openrouter --model google/gemma-3-4b-it --id 71
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { createProfile, listModels, VisitSession, buildSpeakMessages, buildPenseMessages } from '../src/llm/index.js';

const DATA_DIR = new URL('../docs/spec/data/', import.meta.url);
const ENV_LOCAL_FILE = new URL('../.env.local', import.meta.url);
const SESSION_FILE = join(tmpdir(), 'btr-npc-llm-session.json');

function loadEnvLocal() {
  if (!existsSync(ENV_LOCAL_FILE)) return;
  const lines = readFileSync(ENV_LOCAL_FILE, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

function loadNpcs(withPersonas = true) {
  const raw = readFileSync(new URL('npcs.jsonl', DATA_DIR), 'utf8');
  const npcs = raw.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  if (!withPersonas) return npcs;
  const personaUrl = new URL('npc-personas.json', DATA_DIR);
  if (!existsSync(personaUrl)) return npcs;
  const personas = JSON.parse(readFileSync(personaUrl, 'utf8')).personas ?? {};
  for (const npc of npcs) {
    if (personas[String(npc.id)]) {
      npc.persona = personas[String(npc.id)];
    }
  }
  return npcs;
}

function loadJson(filename) {
  return JSON.parse(readFileSync(new URL(filename, DATA_DIR), 'utf8'));
}

function resolveNpc(npcs, opts) {
  if (opts.id !== undefined) {
    const id = Number(opts.id);
    return npcs.find((n) => n.id === id) ?? null;
  }
  if (opts.room !== undefined) {
    const raw = String(opts.room).toUpperCase();
    return npcs.find((n) => n.location.code.toUpperCase() === raw || String(n.location.room) === String(opts.room)) ?? null;
  }
  if (opts.name !== undefined) {
    const q = String(opts.name).toLowerCase();
    return npcs.find((n) => n.name && n.name.toLowerCase().includes(q)) ?? null;
  }
  if (opts.role !== undefined) {
    const q = String(opts.role).toLowerCase();
    return npcs.find((n) => n.role.toLowerCase() === q) ?? null;
  }
  return npcs.find((n) => n.name === "D'ol Falla") ?? npcs[0];
}

function resolveOptionalContext(npc, opts) {
  const context = {
    gatePassed: opts.gate !== 'fail',
  };
  if (opts.character) {
    const chars = loadJson('characters.json').characters;
    const match = chars.find((c) => c.name.toLowerCase() === String(opts.character).toLowerCase());
    if (!match) throw new Error(`Unknown character "${opts.character}"`);
    context.player = { name: match.name, people: match.people, description: match.description };
  }
  if (opts['with-room-context']) {
    const rooms = loadJson('rooms.json').rooms;
    const room = rooms.find((r) => r.room === npc.location.room);
    if (room?.signs?.length) context.roomSigns = room.signs;
    const creatures = loadJson('creatures.json').creatures;
    const def = creatures.find((c) => c.state_id === npc.id);
    const notes = [];
    const hasOfferedItem = def?.params?.offers_item_class != null
      && (room?.objects ?? []).some((o) => o.class === def.params.offers_item_class);
    if (hasOfferedItem && def?.params?.offers_item) notes.push(`Can offer ${def.params.offers_item}`);
    if (def?.params?.stock_item) notes.push(`Stocks ${def.params.stock_item} for 1 token`);
    if (def?.params?.note) notes.push(def.params.note);
    if (notes.length) context.paramsNote = notes.join('. ');
  }
  return context;
}

function resolveProfile(opts) {
  loadEnvLocal();
  const preset = opts.provider ?? 'openrouter';
  const envKey = preset === 'openrouter'
    ? (process.env.OPENROUTER_API_KEY ?? process.env.OPENAI_API_KEY)
    : preset === 'vllm'
      ? process.env.VLLM_API_KEY
      : process.env.OPENAI_API_KEY;
  const envModel = preset === 'openrouter' ? process.env.OPENROUTER_MODEL : undefined;
  return createProfile({
    preset,
    ...(opts['base-url'] ? { baseUrl: opts['base-url'] } : {}),
    ...(opts.model ? { model: opts.model } : envModel ? { model: envModel } : {}),
    ...(opts['api-key'] ? { apiKey: opts['api-key'] } : envKey ? { apiKey: envKey } : {}),
  });
}

function printNpcList(npcs) {
  console.log('ID   Room  Role                      Name / Canon Sample');
  console.log('---  ----  ------------------------  ----------------------------------------');
  for (const n of npcs) {
    const label = n.name || (n.dialog.gate_passed.speak[0] ?? n.dialog.gate_passed.pense?.emotion ?? '(silent)');
    console.log(
      `${String(n.id).padEnd(3)}  ${n.location.code.padEnd(4)}  ${n.role.padEnd(24)}  ${label}`,
    );
  }
}

function loadStoredSession() {
  if (!existsSync(SESSION_FILE)) return new VisitSession();
  try {
    return VisitSession.fromJSON(JSON.parse(readFileSync(SESSION_FILE, 'utf8')));
  } catch {
    return new VisitSession();
  }
}

function saveStoredSession(session) {
  writeFileSync(SESSION_FILE, JSON.stringify(session.toJSON(), null, 2), 'utf8');
}

function clearStoredSession() {
  if (existsSync(SESSION_FILE)) rmSync(SESSION_FILE, { force: true });
}

async function runSingleTurn(npc, mode, prompt, session, visit, context, profile, opts) {
  const timeoutMs = Number(opts.timeout ?? 45000);
  const syncResult = session.sync({ questNumber: 1, visit, npcId: npc.id });
  if (syncResult.reset) {
    console.log(`[Context reset: ${syncResult.reason}]`);
  }
  if (opts.event) session.recordEvent(opts.event);

  const history = session.getHistory();
  const extraDirectives = session.getExtraDirectives(context.extraDirectives);
  const turnContext = {
    ...context,
    ...(extraDirectives ? { extraDirectives } : {}),
  };

  if (opts['show-prompt']) {
    console.log('\n--- JSON NODE ---');
    console.log(JSON.stringify(npc, null, 2));
    console.log(`\n--- CONTEXT (${history.length} msgs, mode=${session.mode}, visit=${visit}) ---`);
    const msgs = mode === 'pense'
      ? buildPenseMessages(npc, { ...turnContext, history })
      : buildSpeakMessages(npc, prompt, { ...turnContext, history });
    console.log('\n--- COMPILED MESSAGES ---');
    for (const m of msgs) {
      console.log(`[${m.role.toUpperCase()}]\n${m.content}\n`);
    }
  }

  const temperature = opts.temp !== undefined ? Number(opts.temp) : undefined;
  const maxTokens = opts['max-tokens'] !== undefined ? Number(opts['max-tokens']) : undefined;

  if (mode === 'pense') {
    const res = await session.pense(npc, {
      visit,
      context,
      profile,
      ...(temperature !== undefined ? { temperature } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      timeoutMs,
    });
    console.log(`[PENSE${res.usedFallback ? ' (FALLBACK)' : ''}] (${res.latencyMs}ms, ctx_msgs=${session.getHistory().length})`);
    console.log(`  EMOTION : ${res.emotion ?? 'NONE'}`);
    console.log(`  ${res.isAnimal ? 'FELT' : 'THOUGHT'} : ${res.thought ?? '(none)'}`);
    if (res.error) console.log(`  NOTE    : ${res.error}`);
    return res;
  }

  let streamed = false;
  const onDelta = opts.stream
    ? (chunk) => {
      if (!streamed) {
        process.stdout.write('\nNPC: ');
        streamed = true;
      }
      process.stdout.write(chunk);
    }
    : undefined;

  const res = await session.speak(npc, {
    visit,
    prompt,
    context,
    profile,
    ...(temperature !== undefined ? { temperature } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    stream: Boolean(opts.stream),
    onDelta,
    timeoutMs,
  });
  if (streamed) process.stdout.write('\n');
  else console.log(`\nNPC: ${res.text}`);
  console.log(`[meta] model=${res.model ?? 'n/a'} branch=${res.branch} latency=${res.latencyMs}ms fallback=${res.usedFallback} ctx_msgs=${session.getHistory().length}${res.error ? ` error=${res.error}` : ''}`);
  return res;
}

async function runInteractive(npc, context, initialProfile, opts) {
  let profile = initialProfile;
  let visit = Number(opts.visit ?? 1);
  const session = new VisitSession({ mode: opts.keep ? 'quest' : 'visit' });
  session.sync({ questNumber: 1, visit, npcId: npc.id });
  console.log(`Chatting with NPC #${npc.id} (${npc.name ?? npc.species}, room ${npc.location.code}, role=${npc.role}, provider=${profile.id}:${profile.model}, mode=${session.mode})`);
  console.log('Commands: /pense, /history, /reset, /leave, /keep, /visit, /event <note>, /model <id>, /provider <name>, /node, /quit. Empty line = greeting.\n');

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      const line = (await rl.question('You> ')).trim();
      if (line === '/quit' || line === '/exit') break;
      if (line === '/reset') {
        session.reset();
        console.log('[Context reset for current stay]');
        continue;
      }
      if (line === '/keep') {
        session.setMode('quest');
        console.log('[Context mode: keep across /leave transitions]');
        continue;
      }
      if (line === '/visit') {
        session.setMode('visit');
        console.log('[Context mode: reset automatically on /leave]');
        continue;
      }
      if (line === '/leave') {
        visit += 1;
        const syncRes = session.sync({ questNumber: 1, visit, npcId: npc.id });
        console.log(syncRes.reset
          ? `[Left and re-entered screen (visit=${visit}): context reset]`
          : `[Left and re-entered screen (visit=${visit}): context kept (${session.getHistory().length} msgs)]`);
        continue;
      }
      if (line === '/history') {
        console.log(`[provider=${profile.id}:${profile.model}, mode=${session.mode}, visit=${visit}, msgs=${session.getHistory().length}, events=${session.events.length}]`);
        if (session.events.length) console.log('Events:', session.events);
        for (const m of session.getHistory()) console.log(`  ${m.role}: ${m.content}`);
        continue;
      }
      if (line.startsWith('/event ')) {
        session.recordEvent(line.slice(7));
        console.log(`[Recorded visit event: ${line.slice(7).trim()}]`);
        continue;
      }
      if (line.startsWith('/model ')) {
        const nextModel = line.slice(7).trim();
        if (nextModel) {
          profile = { ...profile, model: nextModel };
          console.log(`[Switched model to ${profile.id}:${profile.model}]`);
        }
        continue;
      }
      if (line.startsWith('/provider ')) {
        const nextProvider = line.slice(10).trim();
        if (nextProvider) {
          profile = resolveProfile({ ...opts, provider: nextProvider, model: undefined });
          console.log(`[Switched provider to ${profile.id}:${profile.model || '(set with /model)'}]`);
        }
        continue;
      }
      if (line === '/node') {
        console.log(JSON.stringify(npc, null, 2));
        continue;
      }
      if (line === '/pense') {
        await runSingleTurn(npc, 'pense', '', session, visit, context, profile, opts);
        continue;
      }
      await runSingleTurn(npc, 'speak', line, session, visit, context, profile, opts);
    }
  } finally {
    rl.close();
  }
}

async function printModels(profile, filter = '') {
  const models = await listModels(profile);
  const needle = String(filter ?? '').toLowerCase();
  const filtered = needle
    ? models.filter((m) => String(m.id ?? '').toLowerCase().includes(needle))
    : models;
  console.log(`Models on ${profile.id} (${filtered.length} of ${models.length}):`);
  for (const m of filtered.slice(0, 50)) {
    const ctx = m.context_length ?? m.max_model_len ?? '';
    console.log(`  ${m.id}${ctx ? `  (ctx=${ctx})` : ''}`);
  }
  if (filtered.length > 50) {
    console.log(`  ...and ${filtered.length - 50} more (use --filter <substring> to narrow)`);
  }
}

async function main() {
  const { values: opts } = parseArgs({
    options: {
      list: { type: 'boolean', default: false },
      'list-models': { type: 'boolean', default: false },
      filter: { type: 'string', default: '' },
      id: { type: 'string' },
      room: { type: 'string' },
      name: { type: 'string' },
      role: { type: 'string' },
      mode: { type: 'string', default: 'speak' },
      prompt: { type: 'string', default: '' },
      gate: { type: 'string', default: 'pass' },
      character: { type: 'string' },
      provider: { type: 'string', default: 'openrouter' },
      'base-url': { type: 'string' },
      model: { type: 'string' },
      'api-key': { type: 'string' },
      temp: { type: 'string' },
      'max-tokens': { type: 'string' },
      timeout: { type: 'string' },
      stream: { type: 'boolean', default: false },
      interactive: { type: 'boolean', short: 'i', default: false },
      'show-prompt': { type: 'boolean', default: false },
      'with-room-context': { type: 'boolean', default: false },
      'no-persona': { type: 'boolean', default: false },
      keep: { type: 'boolean', default: false },
      reset: { type: 'boolean', default: false },
      visit: { type: 'string' },
      event: { type: 'string' },
    },
  });

  if (opts['list-models']) {
    const profile = resolveProfile(opts);
    await printModels(profile, opts.filter);
    return;
  }

  if (opts.reset) {
    clearStoredSession();
    if (!opts.interactive && !opts.prompt && opts.mode === 'speak' && !opts.list) {
      console.log('[Saved CLI context reset]');
      return;
    }
  }

  const npcs = loadNpcs(!opts['no-persona']);
  if (opts.list) {
    printNpcList(npcs);
    return;
  }

  const npc = resolveNpc(npcs, opts);
  if (!npc) throw new Error('No matching NPC found in docs/spec/data/npcs.jsonl');

  const profile = resolveProfile(opts);
  const context = resolveOptionalContext(npc, opts);

  if (opts.interactive) {
    await runInteractive(npc, context, profile, opts);
    return;
  }

  const visit = Number(opts.visit ?? 1);
  const session = opts.keep ? loadStoredSession() : new VisitSession();
  console.log(`Target: #${npc.id} ${npc.name ?? `(${npc.species})`} | room=${npc.location.code} | role=${npc.role} | provider=${profile.id} (${profile.model})`);
  await runSingleTurn(npc, opts.mode, opts.prompt, session, visit, context, profile, opts);
  if (opts.keep) saveStoredSession(session);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
