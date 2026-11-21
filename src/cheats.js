import { CLASS } from './data.js';
import { carried, destroy, mintToken } from './inventory.js';
import { enterRoom, repaintObjectCells, isSupport, role, tile, COLS, ROWS } from './world.js';
import { idleFrame } from './player.js';
import { spawnCreature, flagsOf } from './creatures.js';
import { refill, DREAM } from './clock.js';
import { acquired } from './progress.js';
import { NAMED_ROOMS } from './llm/npc-data.js';

export const CHEATS_STORAGE_KEY = 'btr.cheats.v1';

export const CHEAT_TOGGLES = Object.freeze([
  { key: 'unbreakableShuba', label: 'Shuba never tears' },
  { key: 'maxFoodRest', label: 'Food & Rest stay maxed' },
  { key: 'infiniteSpirit', label: 'Infinite Spirit Energy' },
  { key: 'ignoreWeight', label: 'Ignore carry weight limit' },
  { key: 'unbreakableBeak', label: 'Unbreakable Trencher Beak' },
  { key: 'pacifyHazards', label: 'Ignore snakes, traps & water' },
  { key: 'alwaysLit', label: 'Always lit underground' },
  { key: 'bypassGates', label: 'Bypass NPC gates & locked doors' },
  { key: 'freezeClock', label: 'Freeze day & time' },
]);

export const UNIQUE_CLASSES = new Set([
  CLASS.BELL,
  CLASS.SPIRIT_LAMP,
  CLASS.WAND,
  CLASS.TEMPLE_KEY,
  CLASS.FALLA_KEY,
]);

export const CHEAT_RARE_ITEMS = Object.freeze([
  { cls: CLASS.WAND, label: 'Wand of Befal' },
  { cls: CLASS.BEAK, label: 'Trencher Beak' },
  { cls: CLASS.ELIXER, label: 'Strange Elixer' },
  { cls: CLASS.SPIRIT_LAMP, label: 'Spirit Lamp' },
  { cls: CLASS.BELL, label: 'Spirit Bell' },
  { cls: CLASS.TEMPLE_KEY, label: 'Temple Key' },
  { cls: CLASS.FALLA_KEY, label: "D'ol Falla's Key" },
]);

export const CHEAT_SUPPLY_ITEMS = Object.freeze([
  { cls: CLASS.SHUBA, label: 'Shuba' },
  { cls: CLASS.ROPE, label: 'Vine Rope' },
  { cls: CLASS.BERRIES, label: 'Wissenberries' },
  { cls: CLASS.HONEYLAMP, label: 'Honeylamp' },
  { cls: CLASS.BREAD, label: 'Pan Bread' },
  { cls: CLASS.FRUIT, label: 'Fruit & Nuts' },
  { cls: CLASS.LAPAN, label: 'Roast Lapan' },
  { cls: CLASS.TOKEN, label: '+5 Tokens', count: 5 },
]);

export const WARP_DESTINATIONS = Object.freeze([
  ...Object.entries(NAMED_ROOMS).map(([code, label]) => ({ code, label: `${label} (${code})` })),
  { code: 'Q0', label: 'Barter Merchant (Q0)' },
  { code: '01', label: 'Toll Keeper (01)' },
  { code: '0B', label: 'Passage Guard (0B)' },
  { code: '32', label: 'Sima / Animal (32)' },
  { code: '40', label: 'Gift Giver (40)' },
  { code: 'C0', label: 'Plain Talker (C0)' },
  { code: 'K0', label: 'Deceptive Host (K0)' },
  { code: '35', label: 'Ambusher (35)' },
]);

/** Return a fresh cheat flags object with every toggle disabled. */
export function defaultCheats() {
  const out = {};
  for (const { key } of CHEAT_TOGGLES) out[key] = false;
  return out;
}

/** Return true if any continuous cheat toggle is enabled. */
export function anyCheatActive(cheats) {
  return Boolean(cheats && CHEAT_TOGGLES.some(({ key }) => Boolean(cheats[key])));
}

/** Return true if a specific continuous cheat is active (never active during demos). */
export function cheatOn(state, key) {
  return Boolean(!state?.demo && state?.cheats?.[key]);
}

/** Load persisted cheat toggles from browser storage. */
export function loadCheatConfig(storage = globalThis.localStorage) {
  const cheats = defaultCheats();
  try {
    const raw = storage?.getItem?.(CHEATS_STORAGE_KEY);
    if (!raw) return cheats;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      for (const { key } of CHEAT_TOGGLES) cheats[key] = Boolean(parsed[key]);
    }
  } catch { /* ignore unavailable or corrupt storage */ }
  return cheats;
}

/** Persist cheat toggles to browser storage. */
export function saveCheatConfig(cheats, storage = globalThis.localStorage) {
  const clean = defaultCheats();
  if (cheats && typeof cheats === 'object') {
    for (const { key } of CHEAT_TOGGLES) clean[key] = Boolean(cheats[key]);
  }
  try {
    storage?.setItem?.(CHEATS_STORAGE_KEY, JSON.stringify(clean));
  } catch { /* ignore unavailable storage */ }
  return clean;
}

/** Keep continuous cheat invariants (maxed food/rest/spirit) applied to player stats. */
export function enforceContinuousCheats(state) {
  const p = state?.player;
  const cheats = state?.cheats;
  if (!p || !cheats) return;
  if (cheats.maxFoodRest) {
    p.food = p.foodCap;
    p.rest = p.restCap;
  }
  if (cheats.infiniteSpirit) {
    p.spiritEnergy = p.spiritLimit;
  }
}

function takeWorldObject(state, o) {
  const wasHere = o.exists && !o.carried && state.room && o.room === state.room.room;
  const prevCol = o.col;
  const prevRow = o.row;
  o.exists = true;
  o.carried = true;
  if (wasHere && state.screen) repaintObjectCells(state, prevCol, prevRow);
  acquired(state, o);
}

/** Grant one or more items of `itemClass` into the player's inventory. */
export function grantItem(state, itemClass, count = 1) {
  if (!state?.objects || !state.data) return { ok: false, reason: 'No active quest' };

  if (itemClass === CLASS.TOKEN) {
    let added = 0;
    for (let i = 0; i < count; i++) {
      let slot = mintToken(state);
      if (!slot) {
        slot = state.objects.find((o) => o.class === CLASS.TOKEN && o.exists && !o.carried);
        if (!slot) break;
        takeWorldObject(state, slot);
      } else {
        acquired(state, slot);
      }
      added += 1;
    }
    if (!added) return { ok: false, count: 0, reason: 'Token purse full (75/75)' };
    state.cheated = true;
    return { ok: true, count: added };
  }

  if (UNIQUE_CLASSES.has(itemClass)) {
    const o = state.objects.find((x) => x.class === itemClass);
    if (!o) return { ok: false, reason: 'Item unavailable' };
    if (itemClass === CLASS.FALLA_KEY) state.fallaKey = true;
    if (o.exists && o.carried) return { ok: true, alreadyCarried: true, item: o };
    takeWorldObject(state, o);
    state.cheated = true;
    return { ok: true, item: o };
  }

  let added = 0;
  let last = null;
  for (let i = 0; i < count; i++) {
    const slot = state.objects.find((x) => x.class === itemClass && !x.exists)
      || state.objects.find((x) => x.class === itemClass && !x.carried);
    if (!slot) break;
    takeWorldObject(state, slot);
    last = slot;
    added += 1;
  }
  if (!added) return { ok: false, count: 0, reason: 'No free item slots remain' };
  state.cheated = true;
  return { ok: true, count: added, item: last };
}

/** Clear carried items; unique quest items return to their original placement rather than vanishing. */
export function clearCarried(state) {
  if (!state?.objects || !state.data) return 0;
  let removed = 0;
  const originals = new Map(state.data.objects.map((o) => [o.object, o]));
  for (const o of carried(state)) {
    if (state.lamp && state.lamp.object === o.object) state.lamp = null;
    const orig = UNIQUE_CLASSES.has(o.class) ? originals.get(o.object) : null;
    if (orig) {
      o.carried = false;
      o.exists = true;
      o.room = orig.room;
      o.col = orig.col;
      o.row = orig.row;
      if (state.room && o.room === state.room.room && state.screen) repaintObjectCells(state, o.col, o.row);
    } else {
      destroy(o);
    }
    removed += 1;
  }
  if (removed) state.cheated = true;
  return removed;
}

/** Adjust permanent Spirit Limit and clamp/top-up current Spirit Energy. */
export function adjustSpiritLimit(state, delta) {
  const p = state?.player;
  if (!p) return null;
  p.spiritLimit = Math.max(0, Math.min(99, p.spiritLimit + delta));
  p.spiritEnergy = delta > 0 ? p.spiritLimit : Math.min(p.spiritLimit, p.spiritEnergy);
  state.cheated = true;
  return p.spiritLimit;
}

/** Set Spirit Limit to at least 35 (all spirit skills unlocked) and refill Spirit Energy. */
export function setMaxSpirit(state, target = 35) {
  const p = state?.player;
  if (!p) return null;
  p.spiritLimit = Math.max(target, p.spiritLimit);
  p.spiritEnergy = p.spiritLimit;
  state.cheated = true;
  return p.spiritLimit;
}

/** Refill Food, Rest, and Spirit Energy to current caps. */
export function refillStats(state) {
  if (!state?.player) return;
  refill(state);
  state.cheated = true;
}

/** Boost Stamina (and derived Food/Rest caps and carry capacity) without spawning an elixir. */
export function applyStaminaBoost(state, delta = 5) {
  const p = state?.player;
  if (!p) return null;
  p.stamina = Math.max(10, Math.min(99, p.stamina + delta));
  p.foodCap = p.restCap = Math.floor(p.stamina / 2);
  p.food = p.foodCap;
  p.rest = p.restCap;
  state.cheated = true;
  return p.stamina;
}

/** Set Kindar or Erdling standing (`standingKindar` / `standingErdling`) clamped to 0..10. */
export function setStanding(state, statKey, value) {
  const p = state?.player;
  if (!p || (statKey !== 'standingKindar' && statKey !== 'standingErdling')) return null;
  p[statKey] = Math.max(0, Math.min(10, Math.trunc(value)));
  state.cheated = true;
  return p[statKey];
}

/** Set time-of-day slot (0..7) and reset sub-hour ticks. */
export function setTimeOfDay(state, hour) {
  if (!state?.clock) return null;
  const h = Math.max(0, Math.min(7, Math.trunc(hour)));
  state.clock.hour = h;
  state.clock.ticks = 0;
  state.cheated = true;
  return h;
}

/** Reset the current room's NPC gift/daily/banished flags and respawn the creature if absent. */
export function resetCurrentNpc(state) {
  if (!state?.room || !state.data) return false;
  state.offered = null;
  state.paid = false;
  const def = state.creature?.def || state.data.creatureByRoom.get(state.room.room);
  if (!def) {
    state.cheated = true;
    return false;
  }
  const flags = flagsOf(state, def);
  flags.banished = false;
  flags.day = 0;
  flags.gift = false;
  flags.hour = def.movement === 'ambusher' ? state.clock.hour : 0;
  if (!state.creature) spawnCreature(state);
  state.cheated = true;
  return Boolean(state.creature);
}

function isPassableStandingCell(state, room, col, row) {
  if (col < 0 || col >= COLS || row < 2 || row >= ROWS - 1) return false;
  const code = room.tiles[row][col];
  const r = role(state, code);
  if (r === 'wall' || r === 'bramble' || r === 'water' || tile(state, code)?.solid) return false;
  for (const hr of [row - 1, row - 2]) {
    const hcode = room.tiles[hr][col];
    if (role(state, hcode) === 'wall' || tile(state, hcode)?.solid) return false;
  }
  return isSupport(state, room.tiles[row + 1][col]);
}

/** Choose a safe supported standing position in `room`, preferring spots near its NPC. */
export function findSafeLanding(state, room) {
  const def = state.data.creatureByRoom.get(room.room);
  if (def) {
    const c0 = def.start.col;
    const r0 = def.start.row;
    const cols = [c0 - 2, c0 + 2, c0 - 1, c0 + 1, c0];
    const rows = [r0, r0 - 1, r0 + 1];
    for (const r of rows) {
      for (const c of cols) {
        if (isPassableStandingCell(state, room, c, r)) {
          return { col: c, row: r, facing: c <= c0 ? 1 : -1 };
        }
      }
    }
  }
  const centerCols = [];
  for (let d = 0; d <= 20; d++) {
    if (20 - d >= 0) centerCols.push(20 - d);
    if (d > 0 && 20 + d < COLS) centerCols.push(20 + d);
  }
  for (let r = ROWS - 2; r >= 2; r--) {
    for (const c of centerCols) {
      if (isPassableStandingCell(state, room, c, r)) {
        return { col: c, row: r, facing: 1 };
      }
    }
  }
  return { col: 20, row: 14, facing: 1 };
}

/** Warp immediately to a room by 2-char code (e.g. '72') or numeric room id. */
export function warpToRoom(state, roomCodeOrId) {
  if (!state?.data || !state.player) return { ok: false, reason: 'No active quest' };
  const raw = String(roomCodeOrId ?? '').trim();
  if (!raw) return { ok: false, reason: 'Enter a room code (e.g. 72)' };
  const room = state.data.roomByCode.get(raw.toUpperCase())
    || (/^\d+$/.test(raw) ? state.data.roomById.get(Number(raw)) : null);
  if (!room) return { ok: false, reason: `Unknown room: ${raw}` };

  const p = state.player;
  const landing = findSafeLanding(state, room);
  state.resting = null;
  state.stop = null;
  state.verb = null;
  state.commandMenuOpen = false;
  state.itemPicker = null;
  state.pointer = null;
  state.dream = room.room === 190 || room.room === 191 ? DREAM.clouds : DREAM.none;
  p.indoors = !room.outdoor_bit;
  p.facing = landing.facing;
  p.knockdown = 0;
  p.leaping = p.gliding = p.running = p.crawling = false;
  p.stride = 0;
  p.fallen = 0;
  p.period = 8;
  p.frame = idleFrame(p);
  enterRoom(state, room, landing.col, landing.row);
  state.active = true;
  state.cheated = true;
  return { ok: true, room };
}
