// docs/spec/creatures.md: SPEAK, PENSE, BUY, SELL, OFFER, and the spirit gift announcement

import { CLASS } from './data.js';
import { facingCreature, flagsOf, isAnimal } from './creatures.js';
import { carriedOf, destroy, mintToken, onFloor, canCarry, pickItem, weightOf, CANCELLED } from './inventory.js';
import { say, sayWrapped, print, clearPanel, PANEL_ROW } from './panel.js';
import { buttonPress } from './input.js';
import { startTune, TUNE } from './audio.js';
import { completion, playTime } from './progress.js';
import { cheatOn } from './cheats.js';

const STANDING = { standing_kindar: 'standingKindar', standing_erdling: 'standingErdling' };
const GIFT_KINDS = new Set(['gift_giver', 'blesser', 'key_revealer']);
// speech 57/64: continued sentences; other pairs retain statement breaks
const CONTINUED_SPEECH = new Set([57, 64]);

export function tell(state, name, clear = true) {
  const f = state.data.fixed[name];
  if (clear) clearPanel(state);
  print(state, f.row, f.col, f.text);
}

function reply(state, name) {
  sayWrapped(state, state.data.fixed[name].text);
}

function passes(state, def) {
  return cheatOn(state, 'bypassGates') || state.player[STANDING[def.gate.stat]] >= def.gate.level;
}

function chosen(state, def) {
  return passes(state, def) ? def.dialog.gate_passed : def.dialog.gate_failed;
}

function offersNid(def) {
  return def.params.offers === 'nid';
}

function givesItem(def) {
  return def.params.offers_item_class != null;
}

function emitLlm(state, payload) {
  if (!state.demo && !state.commandChoice?.applying) {
    state.events.push({ llm: payload });
  }
}

function speakOutcome(state, def, passed, hadGift) {
  if (!passed && def.gate.level > 0) {
    return 'Standing gate failed — you do not trust this quester enough to help; clearly refuse aid and send them away empty-handed.';
  }
  if (def.kind === 'key_revealer') {
    return "You MUST clearly tell the quester to seek the Forgotten Key AND explicitly state that it now belongs to them (they now have permission to take it).";
  }
  if (def.kind === 'blesser') {
    if (hadGift) {
      return 'You already bestowed your spiritual blessing upon this quester earlier; offer warm counsel without granting another blessing.';
    }
    const hasFloorItem = givesItem(def)
      && onFloor(state).some((o) => o.class === def.params.offers_item_class);
    const item = hasFloorItem ? state.data.items[def.params.offers_item_class]?.name : null;
    return item
      ? `You MUST clearly bestow your spiritual blessing (+5 Spirit Limit) AND explicitly tell the quester that you grant them permission to take ${item} here.`
      : 'You MUST clearly bestow your spiritual blessing upon the quester (+5 Spirit Limit).';
  }
  if (offersNid(def)) {
    return 'You MUST clearly invite the quester to rest in your guest nid.';
  }
  if (givesItem(def)) {
    const item = state.data.items[def.params.offers_item_class]?.name ?? 'a gift';
    return `You MUST clearly tell the quester they have permission to take ${item} here.`;
  }
  return null;
}

export function* speak(state) {
  const c = facingCreature(state);
  if (!c) return reply(state, 'speak_with_whom');
  const def = c.def;
  const flags = flagsOf(state, def);
  const passed = passes(state, def);
  if (def.kind === 'gift_giver' && passed) {
    if (givesItem(def) && onFloor(state).length === 0) {
      emitLlm(state, {
        kind: 'speak',
        creatureId: def.state_id,
        passed,
        outcome: 'You have nothing left here to give today (no spare item remains on the floor).',
      });
      return reply(state, 'nothing_more_to_give');
    }
    if (flags.day === state.clock.day) {
      emitLlm(state, {
        kind: 'speak',
        creatureId: def.state_id,
        passed,
        outcome: 'You already gave aid to this quester today; politely tell them to come back tomorrow.',
      });
      return reply(state, 'come_back_tomorrow');
    }
  }
  const lines = chosen(state, def).speak;
  if (!lines[0]) return tell(state, 'no_response_line1');
  const statements = lines.filter(Boolean).map((id) => state.data.messages[id]);
  if (state.demo) say(state, ...statements);
  else sayWrapped(state, ...(CONTINUED_SPEECH.has(lines[0]) ? [statements.join(' ')] : statements));
  const hadGift = flags.gift;
  flags.day = state.clock.day;
  if (passed && (GIFT_KINDS.has(def.kind) || offersNid(def))) {
    state.offered = offersNid(def) ? 'nid' : def.params.offers_item_class;
    if (def.kind === 'key_revealer') state.fallaKey = true;
  }
  emitLlm(state, {
    kind: 'speak',
    creatureId: def.state_id,
    passed,
    outcome: speakOutcome(state, def, passed, hadGift),
  });
  if (def.kind === 'blesser' && !flags.gift) {
    flags.gift = true;
    yield* gainSpirit(state, def.params.speak_spirit_limit_gain);
  }
}

export function* pense(state) {
  const p = state.player;
  const c = state.creature;
  if (!c) return reply(state, 'pense_whom');
  if (p.spiritLimit < 5) return reply(state, 'pense_lacks_skill');
  const infSpirit = cheatOn(state, 'infiniteSpirit');
  if (p.spiritEnergy === 0 && !infSpirit) return reply(state, 'pense_needs_energy');
  const def = c.def;
  const flags = flagsOf(state, def);
  const passed = passes(state, def);
  const d = passed ? def.dialog.gate_passed : def.dialog.gate_failed;
  tell(state, 'emotion_label');
  if (!d.emotion) return tell(state, 'no_response_line1', false);
  print(state, PANEL_ROW, state.data.fixed.emotion_label.col + 9, state.data.messages[d.emotion]);
  if (!infSpirit) p.spiritEnergy -= 1;
  if (p.spiritLimit < 10 || (p.spiritEnergy === 0 && !infSpirit) || facingCreature(state) !== c) {
    emitLlm(state, { kind: 'pense', creatureId: def.state_id, passed, depth: 'emotion', animalReward: false });
    return;
  }
  if (isAnimal(def) && flags.gift) {
    emitLlm(state, { kind: 'pense', creatureId: def.state_id, passed, depth: 'emotion', animalReward: false });
    return;
  }
  tell(state, 'message_label', false);
  if (!d.message) {
    emitLlm(state, { kind: 'pense', creatureId: def.state_id, passed, depth: 'emotion', animalReward: false });
    return tell(state, 'no_response_message', false);
  }
  print(state, PANEL_ROW + 3, 1, state.data.messages[d.message]);
  if (!infSpirit) p.spiritEnergy -= 1;
  const animalReward = def.kind === 'pensable_animal' && !flags.gift;
  emitLlm(state, { kind: 'pense', creatureId: def.state_id, passed, depth: 'message', animalReward });
  if (animalReward) {
    flags.gift = true;
    state.animalsPensed += 1;
    p.spiritLimit += def.params.pense_message_gain;
    state.progress.spirit += def.params.pense_message_gain;
    p.spiritEnergy = p.spiritLimit;
    if (state.animalsPensed === 5) yield* announce(state);
    else startTune(state, 'random');
  }
}

function merchant(state) {
  const c = state.creature;
  if (!c || c.def.kind !== 'merchant') {
    reply(state, 'no_merchant_here');
    return null;
  }
  if (facingCreature(state) !== c) {
    tell(state, 'no_response_line1');
    return null;
  }
  return c;
}

export function* buy(state) {
  const c = merchant(state);
  if (!c) return;
  const token = carriedOf(state, CLASS.TOKEN);
  if (!token) return reply(state, 'buy_needs_tokens');
  const stock = c.def.params.stock_item_class;
  // Reserve room for the stock after payment.
  const reserve = state.data.items[stock].weight - weightOf(state, token);
  if (!canCarry(state, reserve)) return reply(state, 'buy_too_heavy');
  destroy(token);
  state.offered = stock;
  reply(state, 'buy_granted');
  emitLlm(state, {
    kind: 'event',
    creatureId: c.def.state_id,
    note: `Quester paid 1 token to buy ${state.data.items[stock].name} from your stall (it is now offered for them to take).`,
  });
}

export function* sell(state) {
  const c = merchant(state);
  if (!c) return;
  tell(state, 'sell_prompt');
  const o = yield* pickItem(state, {
    accept: (x) => state.data.items[x.class].sellable, perClass: true, col: state.data.fixed.sell_nothing.col,
  });
  if (!o) return CANCELLED;
  if (!state.objects.some((x) => x.class === CLASS.TOKEN && !x.exists)) return reply(state, 'sell_refused');
  destroy(o);
  mintToken(state);
  reply(state, 'sell_paid');
  emitLlm(state, {
    kind: 'event',
    creatureId: c.def.state_id,
    note: `Quester sold ${o.name} to your stall for 1 token.`,
  });
}

export function* offer(state) {
  const c = facingCreature(state);
  if (!c) return reply(state, 'offer_to_whom');
  tell(state, 'offer_what');
  const o = yield* pickItem(state, { perClass: true, col: state.data.fixed.offer_nothing.col });
  if (!o) return CANCELLED;
  const target = c.def.params.offer_target;
  if (!target) return tell(state, 'no_response_line1');
  if (!target.accepts_item_classes.includes(o.class)) {
    emitLlm(state, {
      kind: 'event',
      creatureId: c.def.state_id,
      note: `Quester offered ${o.name}, which you refused.`,
    });
    return reply(state, 'offer_refused');
  }
  if (target.result === 'quest_complete') return yield* win(state, c, o);
  destroy(o);
  state.paid = true;
  let note = `Quester paid ${o.name} as toll; you accepted it and opened the passage.`;
  if (target.result === 'open_gate_a') {
    state.berriesOffered += 1;
    if (state.berriesOffered >= c.def.params.offers_needed_for_permanent) {
      flagsOf(state, c.def).banished = true;
      note = `Quester offered ${o.name}; you eagerly accepted it and stepped aside permanently, opening the gate.`;
    } else {
      note = `Quester offered ${o.name}; you accepted it and opened the gate for this visit.`;
    }
  }
  emitLlm(state, { kind: 'event', creatureId: c.def.state_id, note });
  reply(state, 'offer_gate_accepted');
}

// time.md, The endings: the whole score
function* win(state, c, o) {
  state.progress.won = true;
  state.progress.finishedAt = state.simticks;
  const day = state.clock.day;
  const rank = day < 15 ? 'MASTER QUESTER' : day < 30 ? 'HIGHLY GIFTED QUESTER' : 'GIFTED QUESTER';
  const timeText = playTime(state);
  const pct = completion(state);
  emitLlm(state, {
    kind: 'victory',
    creatureId: c.def.state_id,
    offeredItem: o.name,
    day,
    rank,
    playTime: timeText,
    completion: pct,
    spiritLimit: state.player?.spiritLimit ?? null,
    cheated: Boolean(state.cheated),
  });
  sayWrapped(state, 'I AM RAAMO, THE SPIRIT GIFTED.',
    'YOU HAVE SAVED MY LIFE AND FULFILLED THE PROPHESY.  THE QUEST IS COMPLETE.  GREEN-SKY IS SAVED.');
  startTune(state, TUNE.over);
  yield* buttonPress();
  sayWrapped(state, `YOU HAVE FINISHED THE QUEST IN ${day} DAYS. YOU ARE A ${rank}.`);
  print(state, PANEL_ROW + 3, 1, `${timeText} PLAY / ${pct}% COMPLETE`);
  startTune(state, TUNE.rank);
  yield* buttonPress();
  state.ended = 'won';
  state.quest = false;
}

export function* gainSpirit(state, amount) {
  const p = state.player;
  p.spiritLimit += amount;
  state.progress.spirit += amount;
  p.spiritEnergy = p.spiritLimit;
  yield* announce(state);
}

// creatures.md, The spirit gift announcement
function* announce(state) {
  const p = state.player;
  const visions = state.data.quest.visions;
  // reward tune: still plays one when no announcement is left
  if (p.spiritLimit >= 35 && state.visions >= visions.length) return startTune(state, 'random');
  if (p.spiritLimit < 35) {
    const skill = state.data.skills[Math.floor(p.spiritLimit / 5) - 1];
    sayWrapped(state, `CONGRATULATIONS QUESTER, YOU HAVE GAINED THE POWER TO ${skill.display_name}`);
    startTune(state, 'random');
    // Live commands leave the final passage to the menu's result dismissal.
    // Standalone and demo scripts retain their original acknowledgement reads.
    if (!state.commandChoice || state.visions < visions.length) yield* buttonPress();
  }
  if (state.visions < visions.length) {
    sayWrapped(state, 'A VISION COMES TO YOU:', visions[state.visions].text);
    state.visions += 1;
    startTune(state, 'random');
    if (!state.commandChoice) yield* buttonPress();
  }
}
