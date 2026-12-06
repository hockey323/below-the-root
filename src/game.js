// the frame tick and the shell around the room loop (docs/spec/shell.md, The outer loop)

import { CLASS } from './data.js';
import { newPlayer, step, figureOf, haltAtEdge, idleFrame } from './player.js';
import { enterRoom, leaveByEdge, useDoor } from './world.js';
import { runMenu, restTick } from './verbs.js';
import { DemoInput, buttonPress, anyInput, isIdle } from './input.js';
import { newPanel, say, sayWrapped, clearPanel } from './panel.js';
import { newFlags, creatureTick, creatureFigure } from './creatures.js';
import { newClock, clockTick, loseDay, kidnap, DREAM } from './clock.js';
import { startTune, TUNE } from './audio.js';
import { newProgress } from './progress.js';
import { defaultCheats, anyCheatActive } from './cheats.js';

const ATTACK = { attack_salaat: 'attacked_salaat', attack_nekom: 'attacked_nekom' };
const COLLAPSE = { food: 'FOOD', rest: 'REST' };
const CLEAR_PAGE = 5;

// every slot of every class, placed or free: a sale mints into a free token slot
export function newObjects(data) {
  const placed = new Map(data.objects.map((o) => [o.object, o]));
  const out = [];
  for (const cls of data.items) {
    const [lo, hi] = cls.object_ids;
    for (let id = lo; id <= hi; id++) {
      const o = placed.get(id);
      out.push(o ? { ...o, exists: true, carried: false }
        : { object: id, class: cls.class, name: cls.name, room: -1, col: 0, row: 0,
          chars: data.objectChars[cls.class], exists: false, carried: false });
    }
  }
  return out;
}

export function newState(data, input, opts = {}) {
  return {
    data,
    room: null,
    screen: null,
    objects: newObjects(data),
    tick: 0, simticks: 0, visit: 0, resting: null,
    stall: 0, tuneWait: null,
    active: false,
    stop: null,
    input,
    demo: null,
    rng: opts.rng || Math.random,
    events: [],
    panel: newPanel(),
    player: newPlayer(opts.sheet || 'player0', opts.stamina ?? 20),
    creature: null,
    flags: newFlags(),
    clock: newClock(),
    nidPlace: null,
    sample: false,
    offered: null,
    paid: false,
    fallaKey: false,
    berriesOffered: 0,
    visions: 0,
    animalsPensed: 0,
    lamp: null,
    dream: DREAM.none,
    timeUp: false,
    character: null,
    pointer: null,
    itemPicker: null,
    verb: null,
    commandMenuOpen: false,
    verbWait: 0,
    restDelayCut: false,
    ended: null,
    quest: false, questNumber: 0,
    title: false,
    menuSel: 0,
    attract: 'loop',
    stick: null,
    figures: [],
    progress: newProgress(),
    cheats: defaultCheats(),
    cheated: false,
  };
}

function applyCharacter(state, character) {
  const p = state.player;
  const s = character.start;
  Object.assign(p, {
    name: character.name.toUpperCase(), people: character.people, sheet: character.sprite_sheet,
    stamina: s.stamina, food: s.food, foodCap: s.food_cap, rest: s.rest, restCap: s.rest_cap,
    spiritLimit: s.spirit_limit, spiritEnergy: s.spirit_energy,
    standingKindar: s.standing_kindar, standingErdling: s.standing_erdling,
  });
  state.nidPlace = character.nid_place;
}

// shell.md, Character select: a new quest over whatever was there
export function startQuest(state, character) {
  state.questNumber = (state.questNumber || 0) + 1;
  Object.assign(state, {
    objects: newObjects(state.data), flags: newFlags(), clock: newClock(),
    simticks: 0, visit: 0, resting: null, title: false, stop: null,
    stall: 0, tuneWait: null, verbWait: 0, commandMenuOpen: false, itemPicker: null,
    character: character.id, sample: false, fallaKey: false, berriesOffered: 0,
    visions: 0, animalsPensed: 0, lamp: null, dream: DREAM.none, timeUp: false, ended: null, quest: true,
    player: newPlayer(character.sprite_sheet, character.start.stamina),
    progress: newProgress(),
    cheated: anyCheatActive(state.cheats),
  });
  const p = state.player;
  applyCharacter(state, character);
  p.indoors = true;
  p.facing = 1;
  p.frame = idleFrame(p);
  const room = state.data.roomById.get(character.nid_place.room);
  enterRoom(state, room, character.nid_place.col, character.nid_place.row);
  state.active = true;
}

// the sample quest: a sixth character, a shuba already in hand, the two scripts chasing each other
export function startDemo(state, name = 'quest') {
  const data = state.data;
  const script = data.demo.scripts.find((s) => s.name === name);
  const shuba = state.objects.filter((o) => o.class === CLASS.SHUBA).sort((a, b) => a.object - b.object)[0];
  if (shuba) shuba.carried = true;
  state.input = new DemoInput(script, state);
  state.demo = script;
  state.sample = true;
  const p = state.player;
  Object.assign(p, newPlayer(p.sheet, 20));
  applyCharacter(state, data.characters[data.demo.demo_character.character_slot] || data.characters[2]);
  Object.assign(p, { stamina: 20, spiritLimit: 10, spiritEnergy: 10 });
  p.facing = script.facing === 'right' ? 1 : -1;
  p.crawling = !!script.crawling;
  p.indoors = !!script.indoors;
  p.frame = idleFrame(p);
  enterRoom(state, data.roomById.get(script.room), script.start_col, script.start_row);
  state.active = true;
}

export function tick(state) {
  if (state.stall > 0) {
    state.stall -= 1;
    if (!state.stall) state.tuneWait = null;
    return;
  }
  if (state.demo) state.tick += 1;
  if (state.verb) return driveVerb(state);
  if (state.noticePending) return startVerb(state, dismissNotice(state));
  if (!state.active || (!state.demo && (state.progress.won || state.timeUp))) return;
  if (!state.demo) state.tick += 1;
  // Events consumed in this update use its starting tick. Increment only after
  // every gameplay effect, including room transitions, has finished.
  const quest = state.quest && !state.demo;
  try { gameplayUpdate(state); }
  finally { if (quest) state.simticks += 1; }
}

function gameplayUpdate(state) {
  if (state.resting) {
    restTick(state);
    if (state.stop) stopped(state);
    return;
  }
  clockTick(state);
  creatureTick(state);
  if (state.stop) return stopped(state);
  const p = state.player;
  p.counter += 1;
  if (p.counter < p.period) return;
  p.counter = 0;
  step(state);
  if (state.stop) stopped(state);
}

function stopped(state) {
  state.active = false;
  resolveStop(state);
}

// the script is over, or the button cut it short: the stick is a stick again and the shell owns the screen
export function endDemo(state) {
  Object.assign(state, { demo: null, input: state.stick || state.input, active: false, stall: 0, tuneWait: null, stop: null, verb: null, itemPicker: null });
}

// a verb or shell message is a generator: one read per yield, paced for a hand unless the yield names its wait
export function startVerb(state, gen, carryMovement = false) {
  state.verbCarryMovement = carryMovement;
  state.verbUnread = false;
  state.commandMenuOpen = false;
  state.itemPicker = null;
  state.verb = gen;
  state.verbWait = 0;
  advanceVerb(state, gen.next());
}

function* dismissNotice(state) {
  state.noticePending = false;
  yield* anyInput();
  state.verbUnread = !state.demo;
  clearPanel(state);
}

function driveVerb(state) {
  if (state.verbWait > 0) {
    state.verbWait -= 1;
    return;
  }
  advanceVerb(state, state.verb.next(state.input.read('v', state.verbPolicy)));
}

function advanceVerb(state, r) {
  if (r.done) return endVerb(state);
  state.verbPolicy = r.value?.policy || 'press';
  state.verbWait = (typeof r.value === 'number' ? r.value : undefined) ?? (state.input.pace || 0);
}

function endVerb(state) {
  state.verb = null;
  state.itemPicker = null;
  state.commands?.handoff({ movement: !state.verbCarryMovement, unread: state.verbUnread });
  if (state.timeUp && !state.stop && !state.ended) state.stop = { reason: 'timeout' };
  if (state.stop) return resolveStop(state);
  state.active = !state.ended;
}

export function inControl(state) {
  return state.quest && !state.title && !state.demo && state.active && !state.verb
    && !state.stop && !state.stall && !state.ended && !state.resting;
}

export function figureBusy(p) {
  return !!(p && (p.knockdown || p.leaping || p.gliding || p.fallen > 0));
}

export function canOpenCommandMenu(state) {
  return inControl(state) && !figureBusy(state.player);
}

export function openCommandMenu(state) {
  if (!canOpenCommandMenu(state)) return false;
  startVerb(state, runMenu(state));
  return true;
}

export function closeCommandMenu(state) {
  if (!state.commandMenuOpen) return false;
  state.verb.return();
  state.commandMenuOpen = false;
  state.verbWait = 0;
  clearPanel(state);
  endVerb(state);
  return true;
}

function resolveStop(state) {
  const stop = state.stop;
  state.stop = null;
  switch (stop.reason) {
    case 'edge':
      if (!leaveByEdge(state, stop.dir)) haltAtEdge(state);
      break;
    case 'door':
      useDoor(state, stop.n);
      break;
    case 'menu':
      return startVerb(state, runMenu(state));
    case 'ambush':
      return startVerb(state, ambushed(state, stop.outcome));
    case 'drown':
      return startVerb(state, message(state, () => loseDay(state, 'YOU WERE FOUND NEAR THE WATER.', 'TIME HAS PASSED.')));
    case 'collapse':
      return startVerb(state, message(state, () => loseDay(state, `YOU SPENT A DAY RECOVERING FROM A LACK OF ${COLLAPSE[stop.cause]}`)));
    case 'bell':
      return startVerb(state, message(state, () => sayWrapped(state, 'THE SPIRIT BELL RINGS'), false), true);
    case 'timeout':
      return startVerb(state, timeOver(state));
    case 'demo_room':
      if (!state.demo) return;
      if (state.attract === 'once') return endDemo(state);
      startDemo(state, state.demo.name === 'intro' ? 'quest' : 'intro');
      return;
    case 'demo_page':
      showPage(state, stop.page);
      break;
  }
  if (state.stop) return resolveStop(state);
  state.active = true;
}

// the intro's story text; the last page only clears
function showPage(state, page) {
  const lines = state.data.demo.text_pages[page];
  if (!lines || page === CLEAR_PAGE) return clearPanel(state);
  sayWrapped(state, ...lines);
}

// shell.md: every message the shell prints waits for the button or the stick, then clears
function* message(state, print, waitForRelease = true) {
  print();
  if (waitForRelease) {
    if (!state.input.fresh?.()) while (!isIdle(yield));
  }
  yield* anyInput(waitForRelease ? 'press' : 'steer');
  clearPanel(state);
}

// creatures.md, Ambush: a kidnap costs no time, an attack costs a day
function* ambushed(state, outcome) {
  yield* message(state, () => {
    if (outcome.startsWith('kidnap')) return kidnap(state, outcome);
    loseDay(state);
    sayWrapped(state, state.data.fixed[ATTACK[outcome]].text);
  });
}

// time.md, The endings: running out of time
function* timeOver(state) {
  sayWrapped(state, 'THE LIGHT FADES INTO DARKNESS...', 'THE TIME FOR YOUR QUEST HAS ENDED.',
    'GREEN-SKY AWAITS THE RISE OF ANOTHER QUESTER.');
  startTune(state, TUNE.over);
  yield* buttonPress();
  state.timeUp = false;
  state.ended = 'timeout';
  state.quest = false;
}

export function figures(state) {
  if (!state.room || state.title) return [];
  const out = [figureOf(state)];
  const c = creatureFigure(state);
  if (c) out.push(c);
  if (state.pointer) out.push({ sheet: 'extras', frame: 0, col: state.pointer.col, row: state.pointer.row, color: 7, pointer: true });
  return out;
}
