import { test } from 'node:test';
import assert from 'node:assert/strict';
import { J, talkFixture, questState, menuReads as menu, place, lines, give, stick as reader, page, timeFixture } from './helpers.js';
import { MENU, menuChoiceAt, highlightMenuChoice, runMenu, paintStatus } from '../src/verbs.js';
import { CLASS } from '../src/data.js';
import { startVerb, tick, openCommandMenu } from '../src/game.js';
import { shellFrame } from '../src/shell.js';
import { carriedOf, carryLimit, weightCarried } from '../src/inventory.js';
import { paintScreen, leaveByEdge } from '../src/world.js';
import { TICKS_PER_HOUR, DREAM, spend } from '../src/clock.js';

for (const lamp of [false, true]) {
  test(`${lamp ? 'dropping a lit lamp' : 'dropping where forbidden'} clears its result on the next action`, async () => {
    const { data, pomma } = await talkFixture();
    const s = questState(data, lamp ? data.characters[0] : pomma);
    if (lamp) {
      const o = give(s, CLASS.HONEYLAMP);
      s.lamp = { object: o.object, fuel: 10 };
    } else {
      place(s, 26, 5, 5);
      s.player.indoors = false;
    }
    const inputs = [...menu('DROP'), ...(lamp ? page(0) : [])];
    s.input = reader(() => inputs.shift() || J.idle);
    startVerb(s, runMenu(s));
    for (let i = 0; i < 100; i++) tick(s);
    assert.equal(lines(s)[0], lamp ? 'YOUR LAMP VANISHES' : 'NOT HERE');
    assert.ok(s.verb);
    inputs.push(J.right);
    tick(s);
    assert.equal(s.verb, null);
    assert.equal(s.verbUnread, true);
    assert.ok(lines(s).every(line => !line));
  });
}

for (const facing of [1, -1]) {
  test(`DROP beside Genaa's home ladder places both halves toward the ${facing === 1 ? 'right' : 'left'}`, async () => {
    const { run, data } = await talkFixture();
    const s = questState(data, data.characters.find(c => c.name === 'Genaa'));
    const shuba = s.objects.find(o => o.room === s.nidPlace.room && o.class === CLASS.SHUBA);
    shuba.carried = true;
    place(s, s.nidPlace.room, 17, 16, facing);
    run(s, [...menu('DROP'), ...page(0)]);
    const col = facing === 1 ? 17 : 16;
    assert.equal(shuba.carried, false);
    assert.equal(shuba.exists, true);
    assert.deepEqual([shuba.room, shuba.col, shuba.row], [s.nidPlace.room, col, 16]);
    assert.deepEqual([...s.screen.slice(16 * 40 + col, 16 * 40 + col + 2)], shuba.chars);
    assert.equal(weightCarried(s), 0);
    s.player.col = col;
    assert.equal(run(s, menu('TAKE'))[0], 'YOU FIND A SHUBA');
    assert.equal(shuba.carried, true);
  });

  for (const occupied of [false, true]) {
    test(`DROP facing ${facing} ${occupied ? 'refuses an occupied' : 'uses a free'} home shelf`, async () => {
      const { run, data } = await talkFixture();
      const s = questState(data, data.characters.find(c => c.name === 'Genaa'));
      const shuba = give(s, CLASS.SHUBA);
      place(s, s.nidPlace.room, 12, 9, facing);
      if (occupied) s.screen[7 * 40 + 12 + facing] = 237;
      if (occupied) {
        assert.equal(run(s, menu('DROP'))[0], 'NOT HERE');
        assert.equal(shuba.carried, true);
      } else {
        run(s, [...menu('DROP'), ...page(0)]);
        assert.equal(shuba.carried, false);
        assert.deepEqual([shuba.col, shuba.row], [facing === 1 ? 12 : 11, 7]);
      }
    });
  }
}

for (const indoors of [false, true]) {
  test(`DROP ${indoors ? 'refuses another home indoors' : 'allows ground outdoors away from home'}`, async () => {
    const { run, data, pomma } = await talkFixture();
    const s = questState(data, pomma);
    const shuba = give(s, CLASS.SHUBA);
    place(s, 44, 17, 16);
    s.player.indoors = indoors;
    if (indoors) {
      assert.equal(run(s, menu('DROP'))[0], 'NOT HERE');
      assert.equal(shuba.carried, true);
    } else {
      run(s, [...menu('DROP'), ...page(0)]);
      assert.equal(shuba.carried, false);
      assert.deepEqual([shuba.room, shuba.col, shuba.row], [44, 17, 16]);
    }
  });
}

for (const [where, dc, dr, codes] of [
  ['below', 0, 1, [0, 181, 223, 224, 237]],
  ['ahead', 1, 0, [7, 8, 28, 82, 117, 223, 224, 237]],
  ['under the player', 0, 0, [237]],
]) {
  for (const code of codes) {
    test(`DROP refuses tile ${code} ${where}`, async () => {
      const { run, data } = await talkFixture();
      const s = questState(data, data.characters.find(c => c.name === 'Genaa'));
      const shuba = give(s, CLASS.SHUBA);
      place(s, s.nidPlace.room, 17, 16);
      s.player.crawling = true;
      s.screen[(16 + dr) * 40 + 17 + dc] = code;
      const screen = s.screen.slice();
      assert.equal(run(s, menu('DROP'))[0], 'NOT HERE');
      assert.equal(shuba.carried, true);
      assert.deepEqual(s.screen, screen);
    });
  }
}

test('STATUS shows play time and completion above the stats', async () => {
  const { run, data, pomma } = await talkFixture();
  const s = questState(data, pomma);
  s.simticks = 60 * 3725;
  const shown = run(s, menu('STATUS'));
  assert.match(shown[0], /PLAY TIME 01:02:05 +\d+% GAME COMPLETE/);
  assert.match(shown[2], /DAY 1/);
  assert.match(shown[3], /STAMINA/);
});

test('MENU leaves the quest for the main menu, which can continue it', async () => {
  const { run, data, pomma } = await talkFixture();
  const s = questState(data, pomma);
  run(s, menu('MENU'));
  assert.equal(s.active, false);
  assert.equal(s.ended, 'menu');
  shellFrame(s);
  assert.equal(s.title, true);
  assert.ok(s.quest);
});

test('MENU chosen from the F-opened command menu reaches the main menu', async () => {
  const { data, pomma } = await talkFixture();
  const s = questState(data, pomma);
  const script = [...menu('MENU')];
  s.input = reader(() => script.shift() ?? J.idle);
  s.active = true;
  assert.ok(openCommandMenu(s));
  for (let i = 0; s.verb && i < 1000; i++) tick(s);
  shellFrame(s);
  assert.equal(s.title, true);
  assert.ok(s.quest);
});

test('keyboard navigation continues from the pointer highlight', async () => {
  const { data, pomma } = await talkFixture();
  const state = questState(data, pomma);
  const g = runMenu(state);
  g.next(); g.next(J.idle);
  highlightMenuChoice(state, menuChoiceAt(14, 1));
  g.next(J.right);
  assert.deepEqual(state.commandMenuSelection, { col: 3, row: 1 });
  g.next(J.fire);
  assert.ok(state.itemPicker?.readOnly);
});

test('CHEATS occupies the bottom-right menu cell and out-of-bounds menu cells return null', async () => {
  const { data, pomma } = await talkFixture();
  assert.deepEqual(menuChoiceAt(32, 0), { col: 4, row: 0 });
  assert.deepEqual(menuChoiceAt(32, 1), { col: 4, row: 1 });
  assert.deepEqual(menuChoiceAt(32, 2), { col: 4, row: 2 });
  assert.deepEqual(menuChoiceAt(32, 3), { col: 4, row: 3 });
  assert.equal(menuChoiceAt(-1, 0), null);
  assert.equal(menuChoiceAt(40, 3), null);
  assert.equal(menuChoiceAt(32, 4), null);
  const walked = questState(data, pomma);
  const g = runMenu(walked);
  g.next();
  for (const input of menu('MENU').slice(0, -1)) g.next(input);
  g.next(J.down);
  g.next(J.idle);
  assert.deepEqual(walked.commandMenuSelection, { col: 4, row: 3 });
  g.next(J.up);
  g.next(J.idle);
  g.next(J.up);
  g.next(J.idle);
  g.next(J.left);
  g.next(J.idle);
  g.next(J.fire);
  assert.ok(walked.itemPicker?.readOnly);
});

test('selecting CHEATS emits a cheats toggle event immediately without pausing for dismissal', async () => {
  const { data, pomma } = await talkFixture();
  const s = questState(data, pomma);
  const script = [...menu('CHEATS')];
  s.input = reader(() => script.shift() ?? J.idle);
  s.active = true;
  assert.ok(openCommandMenu(s));
  for (let i = 0; s.verb && i < 1000; i++) tick(s);
  assert.equal(s.verb, null);
  assert.equal(script.length, 0);
  assert.deepEqual(s.events.filter(e => 'cheats' in e), [{ cheats: { action: 'toggle' } }]);

  const demo = questState(data, pomma);
  demo.demo = { name: 'quest' };
  const demoScript = [...menu('CHEATS')];
  demo.input = reader(() => demoScript.shift() ?? J.idle);
  demo.active = true;
  startVerb(demo, runMenu(demo));
  for (let i = 0; demo.verb && i < 1000; i++) tick(demo);
  assert.equal(demo.events.filter(e => 'cheats' in e).length, 0);
});

test('eating food keeps its result message until the next input', async () => {
  const { data, pomma } = await talkFixture();

  const s = questState(data, pomma);
  const bread = give(s, CLASS.BREAD);
  s.player.food = 1;
  const inputs = [...menu('EAT'), ...page(0)];
  s.input = reader(() => inputs.shift() || J.idle);
  s.active = false;
  startVerb(s, runMenu(s));
  for (let i = 0; i < 100; i++) tick(s);
  assert.equal(inputs.length, 0);
  assert.equal(bread.exists, false);
  assert.equal(s.player.food, Math.min(s.player.foodCap, 6));
  assert.equal(lines(s)[0], 'THE PAN BREAD IS GOOD');
  assert.ok(s.verb, 'the result waits for acknowledgment');
  inputs.push(J.fire);
  tick(s);
  assert.equal(s.verb, null);
  assert.deepEqual(lines(s), ['', '', '', '']);
});

test('BUY needs a token, then grants TAKE of the stock', async () => {
  const { run, faceCreature, data, pomma } = await talkFixture();

  const s = questState(data, pomma);
  const c = faceCreature(s, 26);
  assert.equal(c.def.kind, 'merchant');
  assert.equal(run(s, menu('BUY'))[0], 'YOU NEED MORE TOKENS');
  give(s, CLASS.TOKEN);
  assert.equal(run(s, menu('BUY'))[0], 'TAKE WHICHEVER ONE PLEASES YOU');
  assert.equal(s.offered, c.def.params.stock_item_class);
  assert.equal(carriedOf(s, CLASS.TOKEN), null);
});

test('BUY reserves the full stock weight because spending tokens frees no capacity', async () => {
  const { run, faceCreature, data, pomma } = await talkFixture();

  const s = questState(data, pomma);
  const c = faceCreature(s, 26);
  const stock = c.def.params.stock_item_class;
  assert.equal(s.data.items[stock].weight, 5);
  const token = give(s, CLASS.TOKEN);
  for (let i = 0; i < 5; i++) give(s, CLASS.SHUBA);
  s.player.stamina = 4;
  assert.equal(weightCarried(s), carryLimit(s) - 5);
  assert.equal(run(s, menu('BUY'))[0], "SORRY, YOU'RE CARRYING TOO MUCH");
  assert.equal(carriedOf(s, CLASS.TOKEN), token);
  assert.equal(s.offered, null);
  s.player.stamina = 5;
  assert.equal(weightCarried(s), carryLimit(s) - 6);
  assert.equal(run(s, menu('BUY'))[0], 'TAKE WHICHEVER ONE PLEASES YOU');
  assert.equal(carriedOf(s, CLASS.TOKEN), null);
  assert.equal(s.offered, stock);
  const item = s.objects.find((o) => o.exists && !o.carried && o.room === 26 && o.class === stock);
  s.player.col = item.col;
  s.player.row = item.row;
  assert.equal(run(s, menu('TAKE'))[0], `YOU FIND ${s.data.items[stock].name}`);
  assert.ok(item.carried);
});

for (const stamina of [4, 3]) test(`TAKE tokens with a full or overloaded pack (stamina ${stamina})`, async () => {
  const { run, data, pomma } = await talkFixture();

  const s = questState(data, pomma);
  for (let i = 0; i < 6; i++) give(s, CLASS.SHUBA);
  s.player.stamina = stamina;
  assert.ok(weightCarried(s) >= carryLimit(s));
  const tokens = s.objects.filter(o => o.exists && !o.carried && o.class === CLASS.TOKEN
    && o.room === s.nidPlace.room);
  assert.ok(tokens.length > 0);
  for (const token of tokens) {
    s.player.col = token.col;
    s.player.row = token.row;
    assert.equal(run(s, menu('TAKE'))[0], 'YOU FIND A TOKEN');
    assert.ok(token.carried);
    assert.equal(weightCarried(s), 30, 'collecting tokens adds no weight');
  }
});

for (const classic of [false, true]) test(`TAKE ${classic ? 'restores' : 'keeps'} cut tiles in ${classic ? '' : 'non-'}classic mode`, async () => {
  const { run, data, pomma } = await talkFixture();

  const s = questState(data, pomma);
  s.classic = classic;
  const token = s.objects.find(o => o.exists && !o.carried && o.class === CLASS.TOKEN && o.room === s.nidPlace.room);
  s.player.col = token.col;
  s.player.row = token.row;
  const cut = s.screen.findIndex((code, i) => code !== 0 && code === s.room.tiles[Math.floor(i / 40)][i % 40]);
  s.screen[cut] = 0;
  assert.equal(run(s, menu('TAKE'))[0], 'YOU FIND A TOKEN');
  assert.equal(s.screen[cut], classic ? s.room.tiles[Math.floor(cut / 40)][cut % 40] : 0);
  for (const c of [token.col, token.col + 1]) assert.equal(s.screen[token.row * 40 + c], s.room.tiles[token.row][c]);
});

test('SELL a shuba for a token', async () => {
  const { run, faceCreature, data, pomma } = await talkFixture();

  const s = questState(data, pomma);
  faceCreature(s, 26);
  give(s, CLASS.SHUBA);
  const lines = run(s, [...menu('SELL'), ...page(0), J.idle, J.idle]);
  assert.equal(lines[0], "HERE'S YOUR TOKEN");
  assert.equal(carriedOf(s, CLASS.SHUBA), null);
  assert.ok(carriedOf(s, CLASS.TOKEN));
});

for (const half of [0, 1]) test(`TAKE from half ${half} indoors needs the offer`, async () => {
  const { run, faceCreature, data, pomma } = await talkFixture();

  const s = questState(data, pomma);
  faceCreature(s, 4);
  const bread = s.objects.find((o) => o.room === 4 && o.class === CLASS.BREAD);
  s.player.col = bread.col + half;
  s.player.row = bread.row;
  assert.equal(run(s, menu('TAKE'))[0], 'IT WAS NOT OFFERED TO YOU');
  s.offered = CLASS.BREAD;
  assert.equal(run(s, menu('TAKE'))[0], 'YOU FIND PAN BREAD');
  assert.ok(bread.carried);
  assert.equal(s.offered, null);
});

for (const half of [0, 1]) test(`KINIPORT selects an object from half ${half}`, async () => {
  const { run, data, pomma } = await talkFixture();

  const s = questState(data, pomma);
  place(s, 4, 10, 10);
  s.player.spiritLimit = 25;
  s.player.spiritEnergy = 10;
  const bread = s.objects.find((o) => o.room === 4 && o.class === CLASS.BREAD);
  bread.col = 12;
  bread.row = 10;
  paintScreen(s);
  s.screen[11 * 40 + 16] = 117; // ground supporting the destination
  run(s, [...menu('KINIPORT'), J.idle, ...Array(2 + half).fill(J.right), J.fire,
    J.idle, ...Array(4).fill(J.right), J.fire]);
  assert.equal(bread.col, 16);
  assert.equal(bread.row, 10);
  assert.equal(bread.carried, false);
  assert.equal(s.player.spiritEnergy, 5);
});

test('the wand of Befal banishes for good, leaving bramble uncut', async () => {
  const { run, faceCreature, data, pomma } = await talkFixture();

  const s = questState(data, pomma);
  const c = faceCreature(s, 4);
  give(s, CLASS.WAND);
  s.player.spiritLimit = 20;
  const bramble = data.tiles.find((t) => t && t.role === 'bramble').code;
  const cell = s.player.row * 40 + s.player.col + s.player.facing;
  s.screen[cell] = bramble;
  assert.equal(run(s, [...menu('USE'), ...page(0), J.idle, J.idle])[0], 'THE WAND CUTS SWIFTLY');
  assert.equal(s.screen[cell], bramble);
  assert.equal(s.creature, null);
  assert.equal(s.player.spiritLimit, 15);
  assert.equal(s.player.spiritEnergy, 0);
  assert.ok(s.flags[c.def.state_id].banished);
  place(s, 4, 5, 5);
  assert.equal(s.creature, null);
});

test('status paints the six numbers', async () => {
  const { data, pomma } = await talkFixture();
  const s = questState(data, pomma);
  paintStatus(s);
  assert.equal(lines(s)[0], 'DAY 1              POMMA');
  assert.equal(lines(s)[1], `EARLY MORNING      LEVEL OF REST   ${s.player.rest}`);
});

test('USE a vine rope with no gap two cells ahead is useless and kept', async () => {
  const { run, data, pomma } = await talkFixture();

  const s = questState(data, pomma);
  place(s, 33, 38, 16, -1);
  give(s, CLASS.ROPE);
  assert.equal(run(s, [...menu('USE'), ...page(0), J.idle, J.idle])[0], 'THE ROPE IS USELESS HERE');
  assert.ok(carriedOf(s, CLASS.ROPE));
});

test('OFFER of any item to Raamo wins and plays both victory tunes', async () => {
  const { press, run, faceCreature, data, pomma } = await talkFixture();

  const s = questState(data, pomma);
  faceCreature(s, data.roomByCode.get('GE').room);
  s.clock.day = 30;
  give(s, CLASS.ROPE);
  const shown = run(s, [...menu('OFFER'), ...page(0), ...press(), ...press()]);
  assert.ok(shown.join(' ').includes('GIFTED QUESTER.'), shown.join(' '));
  assert.equal(s.ended, 'won');
  assert.equal(s.quest, false);
  assert.ok(s.events.some(e => e.music === 0));
  assert.ok(s.events.some(e => e.music === 2));
});

test('REST: an hour per chime loop, rest +4, the stick wakes you', async () => {
  const { idle, run, underNid, data, pomma } = await timeFixture();

  const s = questState(data, pomma);
  const p = s.player;
  underNid(s, s.nidPlace.room);
  p.rest = 1;
  const lines0 = run(s, [...menu('REST'), ...idle(170), J.up]);
  assert.equal(s.clock.hour, 1);
  assert.equal(p.rest, 4);
  assert.equal(lines0[0], '');
  assert.equal(p.frame, 3);
  assert.ok(s.active);
});

test('REST refuses without a nid or an offer', async () => {
  const { run, underNid, data, pomma } = await timeFixture();

  const s = questState(data, pomma);
  place(s, 26, 5, 5);
  assert.equal(run(s, menu('REST'))[0], 'THERE IS NO NID HERE');
  underNid(s, 20);
  assert.equal(run(s, menu('REST'))[0], 'NO ONE OFFERED YOU A NID');
});

test('a token thief robs you every hour you sleep', async () => {
  const { idle, run, underNid, data, pomma } = await timeFixture();

  const s = questState(data, pomma);
  underNid(s, 20);
  assert.equal(s.creature.def.kind, 'rest_trap_steal_tokens');
  give(s, CLASS.TOKEN);
  give(s, CLASS.TOKEN);
  give(s, CLASS.SHUBA);
  s.offered = 'nid';
  run(s, [...menu('REST'), ...idle(170), J.up]);
  assert.equal(s.clock.hour, 1);
  assert.equal(carriedOf(s, CLASS.TOKEN), null);
  assert.ok(carriedOf(s, CLASS.SHUBA));
});

test('a kidnapping host: you wake in S0, no day lost', async () => {
  const { idle, run, underNid, data, pomma } = await timeFixture();

  const s = questState(data, pomma);
  underNid(s, 29);
  assert.equal(s.creature.def.kind, 'rest_trap_kidnap_salaat');
  s.offered = 'nid';
  const out = run(s, [...menu('REST'), ...idle(170)]);
  assert.equal(s.room.code, 'S0');
  assert.equal(s.clock.day, 1);
  assert.match(out[0], /^YOU WERE KIDNAPPED BY THE FOLLOWERS/);
});

test('oversleeping starves you silently; the debt comes due at the next hour', async () => {
  const { idle, run, underNid, ticks, data, pomma } = await timeFixture();

  const s = questState(data, pomma);
  const p = s.player;
  underNid(s, s.nidPlace.room);
  p.food = 0;
  run(s, [...menu('REST'), ...idle(170), J.up]);
  assert.equal(p.food, 0);
  assert.equal(s.clock.day, 1);
  s.clock.ticks = TICKS_PER_HOUR - 1;
  ticks(s, 1);
  assert.deepEqual(lines(s).join(' ').match(/\S+/g), 'YOU SPENT A DAY RECOVERING FROM A LACK OF FOOD'.split(' '));
  assert.equal(s.clock.day, 2);
});

test('the sky nid marks you; the next door is the clouds, the one after is home', async () => {
  const { idle, run, underNid, ticks, useDoor, data, pomma } = await timeFixture();

  const s = questState(data, pomma);
  const p = s.player;
  underNid(s, 9);
  run(s, [...menu('REST'), ...idle(170), J.up]);
  assert.equal(s.dream, DREAM.marked);
  ticks(s, TICKS_PER_HOUR + 5);
  assert.equal(s.clock.hour, 1, 'the clock froze after the hour slept');
  p.fatigue = 10;
  spend(s, 64);
  assert.equal(p.fatigue, 10);
  assert.equal(run(s, menu('RENEW'))[0], '');
  assert.equal(s.clock.day, 1);
  useDoor(s);
  assert.equal(s.room.code, 'U5');
  assert.deepEqual([p.col, p.row, p.indoors, s.dream], [18, 14, true, DREAM.clouds]);
  assert.ok(leaveByEdge(s, 'east'));
  assert.equal(s.room.code, 'V5');
  assert.ok(!s.room.blank);
  assert.ok(s.screen.some((c) => c !== 0));
  assert.equal(s.creature?.def.state_id, 51, "D'ol Neshom is present");
  assert.ok(leaveByEdge(s, 'west'));
  assert.equal(s.room.code, 'U5');
  assert.ok(!s.room.blank);
  assert.equal(s.dream, DREAM.clouds);
  useDoor(s);
  assert.equal(s.room.code, '90');
  assert.deepEqual([p.col, p.row, p.indoors, s.dream], [24, 13, true, DREAM.none]);
});

test('wissenberries cost two hours', async () => {
  const { run, data, pomma } = await timeFixture();

  const s = questState(data, pomma);
  place(s, 26, 5, 5);
  give(s, CLASS.BERRIES);
  const out = run(s, [...menu('EAT'), ...page(0), J.idle, J.idle]);
  assert.deepEqual(out.join(' ').match(/\S+/g), 'YOU FEEL STRANGE. TIME PASSES.'.split(' '));
  assert.equal(s.clock.hour, 2);
});

test('running out of time while asleep ends the quest when you wake', async () => {
  const { idle, run, underNid, data, pomma } = await timeFixture();

  const s = questState(data, pomma);
  underNid(s, s.nidPlace.room);
  s.clock.day = 50;
  s.clock.hour = 7;
  run(s, [...menu('REST'), ...idle(170), J.up, J.idle, J.idle, J.fire]);
  assert.equal(s.ended, 'timeout');
});
