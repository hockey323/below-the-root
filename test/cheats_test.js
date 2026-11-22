import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { J, talkFixture, timeFixture, questState, menuReads as menu, place, give, page, stick as reader } from './helpers.js';
import { moduleGraph } from '../tools/build-site.mjs';
import { CLASS } from '../src/data.js';
import { carriedOf, carried, canCarry } from '../src/inventory.js';
import { step } from '../src/player.js';
import { TICKS_PER_HOUR, spend } from '../src/clock.js';
import { creatureTick, flagsOf } from '../src/creatures.js';
import { isLit, useDoor } from '../src/world.js';
import { tick } from '../src/game.js';
import { Session, Autosave } from '../src/record.js';
import { IDLE } from '../src/input.js';
import {
  WARP_DESTINATIONS,
  defaultCheats,
  loadCheatConfig,
  saveCheatConfig,
  grantItem,
  clearCarried,
  adjustSpiritLimit,
  setMaxSpirit,
  refillStats,
  applyStaminaBoost,
  setStanding,
  setTimeOfDay,
  resetCurrentNpc,
  warpToRoom,
} from '../src/cheats.js';

test('grantItem moves unique 1-of-1 items into inventory without duplicating slots and unlocks Falla key', async () => {
  const { data, pomma } = await talkFixture();
  const s = questState(data, pomma);

  for (const cls of [CLASS.WAND, CLASS.SPIRIT_LAMP, CLASS.BELL, CLASS.TEMPLE_KEY, CLASS.FALLA_KEY]) {
    const res = grantItem(s, cls);
    assert.equal(res.ok, true);
    assert.equal(s.objects.filter(o => o.class === cls).length, 1);
    assert.ok(carriedOf(s, cls));
  }
  assert.equal(s.fallaKey, true);
  assert.equal(grantItem(s, CLASS.WAND).alreadyCarried, true);

  const elix = grantItem(s, CLASS.ELIXER);
  assert.equal(elix.ok, true);
  assert.ok(carriedOf(s, CLASS.ELIXER));

  const tok = grantItem(s, CLASS.TOKEN, 5);
  assert.equal(tok.ok, true);
  assert.equal(tok.count, 5);
  assert.equal(carried(s).filter(o => o.class === CLASS.TOKEN).length, 5);

  const removed = clearCarried(s);
  assert.ok(removed >= 10);
  assert.equal(carried(s).length, 0);
  // Unique quest items return to their world placement rather than disappearing.
  assert.equal(s.objects.find(o => o.class === CLASS.WAND).exists, true);
});

test('unbreakableShuba prevents Shuba tearing on knockdown falls', async () => {
  const { data, pomma } = await talkFixture();
  const s = questState(data, pomma);
  s.rng = () => 0; // guarantees 1-in-16 tear roll triggers unless blocked
  give(s, CLASS.SHUBA);
  place(s, 4, 10, 10);
  s.screen[11 * 40 + 10] = 117; // solid floor below

  s.cheats.unbreakableShuba = true;
  s.player.fallen = 6;
  step(s);
  assert.ok(s.player.knockdown > 0);
  assert.ok(carriedOf(s, CLASS.SHUBA), 'shuba preserved when cheat is enabled');

  s.player.knockdown = 0;
  s.cheats.unbreakableShuba = false;
  s.player.fallen = 6;
  step(s);
  assert.equal(carriedOf(s, CLASS.SHUBA), null, 'shuba tears when cheat is disabled');
});

test('maxFoodRest keeps food and rest maxed across clock hours and effort spend', async () => {
  const { ticks, data, pomma } = await timeFixture();
  const s = questState(data, pomma);
  const p = s.player;
  s.cheats.maxFoodRest = true;
  p.food = 1;
  p.rest = 1;

  ticks(s, TICKS_PER_HOUR);
  assert.equal(p.food, p.foodCap);
  assert.equal(p.rest, p.restCap);

  spend(s, 512);
  assert.equal(p.food, p.foodCap);
  assert.equal(p.rest, p.restCap);
});

test('infiniteSpirit preserves energy across PENSE, HEAL, and Wand of Befal banishes', async () => {
  const { run, faceCreature, data, neric } = await talkFixture();
  const s = questState(data, neric);
  s.cheats.infiniteSpirit = true;
  setMaxSpirit(s, 35);
  assert.equal(s.player.spiritLimit, 35);
  assert.equal(s.player.spiritEnergy, 35);

  faceCreature(s, 4);
  run(s, menu('PENSE'));
  assert.equal(s.player.spiritEnergy, 35);

  run(s, menu('HEAL'));
  assert.equal(s.player.spiritEnergy, 35);

  grantItem(s, CLASS.WAND);
  const wandIdx = carried(s).filter(o => s.data.items[o.class].usable).findIndex(o => o.class === CLASS.WAND);
  run(s, [...menu('USE'), ...page(wandIdx), J.idle, J.idle]);
  assert.equal(s.creature, null);
  assert.equal(s.player.spiritLimit, 35);
  assert.equal(s.player.spiritEnergy, 35);
});

test('ignoreWeight bypasses carry limit and unbreakableBeak keeps Trencher Beak intact', async () => {
  const { run, data, pomma } = await talkFixture();
  const s = questState(data, pomma);
  s.rng = () => 0; // guarantees 1-in-16 beak break unless protected
  for (let i = 0; i < 8; i++) grantItem(s, CLASS.SHUBA);
  assert.equal(canCarry(s, 5), false);
  s.cheats.ignoreWeight = true;
  assert.equal(canCarry(s, 5), true);

  s.cheats.unbreakableBeak = true;
  grantItem(s, CLASS.BEAK);
  place(s, 4, 10, 10, 1);
  const bramble = data.tiles.find(t => t && t.role === 'bramble').code;
  s.screen[10 * 40 + 11] = bramble;
  const beakIdx = carried(s).filter(o => s.data.items[o.class].usable).findIndex(o => o.class === CLASS.BEAK);
  assert.equal(run(s, [...menu('USE'), ...page(beakIdx), J.idle, J.idle])[0], 'THE BEAK CUTS SLOWLY');
  assert.ok(carriedOf(s, CLASS.BEAK));
});

test('pacifyHazards stops hostile contact, ambushes, and drowning while alwaysLit lights caves', async () => {
  const { data, pomma } = await talkFixture();
  const s = questState(data, pomma);
  s.cheats.pacifyHazards = true;

  // Hostile creature contact does not queue a knockdown.
  const snakeRoom = data.creatures.find(c => c.kind === 'hostile_animal').room;
  place(s, snakeRoom, 10, 10, 1);
  s.creature.col = s.player.col + 1;
  s.creature.row = s.player.row;
  s.creature.facing = -1;
  s.creature.countdown = 1;
  creatureTick(s);
  assert.equal(s.player.fallen, 0);

  // Ambusher does not trigger stop.ambush.
  const ambushRoom = data.creatures.find(c => c.movement === 'ambusher').room;
  place(s, ambushRoom, 10, 10, 1);
  if (s.creature) {
    s.player.col = s.creature.col;
    s.player.row = s.creature.row;
    s.creature.countdown = 1;
    creatureTick(s);
    assert.equal(s.stop, null);
  }

  // Stepping onto a water tile lets the player walk on top of the water instead of drowning or falling out of the map.
  const water = data.tiles.find(t => t && t.role === 'water').code;
  place(s, 4, 10, 10, 1);
  s.screen[10 * 40 + 11] = water;
  s.screen[11 * 40 + 10] = 117;
  s.screen[11 * 40 + 11] = 117;
  s.input = reader(() => J.right);
  step(s);
  step(s);
  assert.equal(s.stop, null);
  assert.deepEqual([s.player.col, s.player.row], [11, 9]);

  // Walking across bottom-row water in 4B keeps the player on the surface instead of dropping through row 19.
  const room4B = data.roomByCode.get('4B').room;
  place(s, room4B, 28, 17, -1);
  s.input = reader(() => J.left);
  for (let i = 0; i < 8; i++) step(s);
  assert.equal(s.room.code, '4B');
  assert.equal(s.stop, null);
  assert.equal(s.player.row, 17);
  assert.ok(s.player.col < 28 && s.player.col > 21);
  for (let i = 0; i < 8; i++) step(s);
  assert.equal(s.room.code, '4B');
  assert.equal(s.stop, null);
  assert.equal(s.player.row, 16); // stepped up onto the far platform at col 21

  // Falling and gliding onto water in U4 lands cleanly on the surface without drowning or falling through to U5.
  const roomU4 = data.roomByCode.get('U4').room;
  place(s, roomU4, 37, 13, 1);
  give(s, CLASS.SHUBA);
  s.input = reader(() => J.right);
  for (let i = 0; i < 6; i++) step(s);
  assert.equal(s.room.code, 'U4');
  assert.equal(s.stop, null);
  assert.equal(s.player.row, 16);
  assert.equal(s.player.fallen, 0);

  // Gliding sideways into a vertical waterfall (O3) blocks entry and continues falling cleanly without hovering or climbing out.
  const roomO3 = data.roomByCode.get('O3').room;
  place(s, roomO3, 17, 14, 1);
  s.player.fallen = 3;
  s.input = reader(() => J.right);
  for (let i = 0; i < 4; i++) step(s);
  assert.equal(s.room.code, 'O3');
  assert.equal(s.stop, null);
  assert.equal(s.player.col, 17);
  assert.ok(s.player.row > 14);

  // Underground rooms are lit with alwaysLit.
  const caveRoom = data.rooms.find(r => r.underground);
  place(s, caveRoom.room, 10, 10);
  assert.equal(isLit(s), false);
  s.cheats.alwaysLit = true;
  assert.equal(isLit(s), true);
});

test('bypassGates passes standing gates and locked doors, freezeClock pauses time, and resetCurrentNpc respawns', async () => {
  const { run, faceCreature, data, neric } = await talkFixture();
  const s = questState(data, neric);

  // Neric starts with Kindar 3, Erdling 0. Pick a gate_failed NPC requiring >= 4 or erdling >= 3.
  const gatedNpc = data.creatures.find(c => c.kind === 'gift_giver' && c.gate.stat === 'standing_erdling' && c.gate.level >= 3);
  assert.ok(gatedNpc);
  faceCreature(s, gatedNpc.room);
  const failedMsg = data.messages[gatedNpc.dialog.gate_failed.speak[0]];
  assert.equal(run(s, menu('SPEAK'))[0], failedMsg);

  resetCurrentNpc(s);
  s.cheats.bypassGates = true;
  const passedMsg = data.messages[gatedNpc.dialog.gate_passed.speak[0]];
  assert.equal(run(s, menu('SPEAK'))[0], passedMsg);

  // Locked door opens with bypassGates.
  const lockedRoom = data.rooms.find(r => r.doors?.some(d => d?.lock));
  const lockedIndex = lockedRoom.doors.findIndex(d => d?.lock);
  place(s, lockedRoom.room, 10, 10);
  assert.equal(useDoor(s, lockedIndex + 1), true);
  assert.equal(s.room.room, lockedRoom.doors[lockedIndex].to_room);

  // Banished NPC respawns on resetCurrentNpc.
  place(s, gatedNpc.room, 10, 10);
  flagsOf(s, gatedNpc).banished = true;
  s.creature = null;
  assert.equal(resetCurrentNpc(s), true);
  assert.ok(s.creature);

  // freezeClock prevents time advancement.
  s.cheats.freezeClock = true;
  s.clock.ticks = TICKS_PER_HOUR - 1;
  s.active = true;
  tick(s);
  assert.equal(s.clock.hour, 0);
});

test('stat helpers, standing steppers, time selector, and warpToRoom place the player safely', async () => {
  const { data, neric } = await talkFixture();
  const s = questState(data, neric);

  adjustSpiritLimit(s, 10);
  assert.equal(s.player.spiritLimit, 15);
  applyStaminaBoost(s, 5);
  assert.equal(s.player.stamina, 25);
  assert.equal(s.player.foodCap, 12);
  s.player.food = 1;
  refillStats(s);
  assert.equal(s.player.food, 12);
  setStanding(s, 'standingKindar', 5);
  setStanding(s, 'standingErdling', 4);
  assert.deepEqual([s.player.standingKindar, s.player.standingErdling], [5, 4]);
  setTimeOfDay(s, 6);
  assert.equal(s.clock.hour, 6);

  for (const dest of WARP_DESTINATIONS) {
    const res = warpToRoom(s, dest.code);
    assert.equal(res.ok, true, `warp to ${dest.code}`);
    assert.equal(s.room.code, dest.code);
    assert.equal(s.player.indoors, !s.room.outdoor_bit);
  }
  assert.equal(warpToRoom(s, 'ZZ').ok, false);
});

test('cheat config storage and cheated Session autosave re-anchor reload cleanly', async () => {
  const { data, pomma } = await talkFixture();
  const store = new Map();
  const storage = {
    getItem: k => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
  };
  const saved = saveCheatConfig({ ...defaultCheats(), unbreakableShuba: true, maxFoodRest: true }, storage);
  assert.equal(saved.unbreakableShuba, true);
  assert.equal(loadCheatConfig(storage).unbreakableShuba, true);
  assert.equal(loadCheatConfig(storage).infiniteSpirit, false);

  const stick = { read: () => IDLE, pace: 0, reset() {}, handoff() {}, fresh() { return true; } };
  const session = new Session(data, stick, { initial: { mode: 'quest', character: pomma.id }, seed: 7 });
  grantItem(session.state, CLASS.WAND);
  warpToRoom(session.state, '72');
  session.reanchorCheat();

  const autosave = new Autosave(storage);
  assert.equal(autosave.save(session).written, true);
  const stored = JSON.parse(store.get('btr.autosave.v3'));
  const restored = Session.replay(data, stick, stored);
  assert.equal(restored.state.room.code, '72');
  assert.ok(carriedOf(restored.state, CLASS.WAND));
});

test('build-site moduleGraph includes cheats.js and cheats-ui.js', () => {
  const read = name => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8');
  const graph = moduleGraph(read, 'main.js');
  assert.ok(graph.includes('cheats.js'));
  assert.ok(graph.includes('cheats-ui.js'));
});
