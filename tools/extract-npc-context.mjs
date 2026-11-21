#!/usr/bin/env node
/**
 * Deterministic world-graph & context extractor for all 119 NPCs in Below the Root.
 * Computes verified indoor-to-outdoor door anchors, exact wraparound compass + elevation
 * directions to landmarks/shops/quest items, and mandatory gameplay `must_convey` contracts
 * so Orchestrator workers can enrich `docs/spec/data/npc-personas.json` with zero spatial
 * or mechanical hallucinations.
 *
 * Usage:
 *   node tools/extract-npc-context.mjs --summary
 *   node tools/extract-npc-context.mjs --id 71
 *   node tools/extract-npc-context.mjs --cluster vine_palace_and_temple
 *   node tools/extract-npc-context.mjs --out tmp/npc-contexts.json
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const DATA_DIR = new URL('../docs/spec/data/', import.meta.url);
const loadJson = (name) => JSON.parse(readFileSync(new URL(name, DATA_DIR), 'utf8'));

const GRID_WIDTH = 32;
const CLOUD_ROOM_CODES = new Set(['U5', 'V5']);
const KEY_ITEM_CLASSES = new Set([0, 1, 3, 10, 12, 13, 14]);

export function loadWorldContext() {
  const { rooms } = loadJson('rooms.json');
  const { tiles } = loadJson('tiles.json');
  const { creatures } = loadJson('creatures.json');
  const { classes: itemClasses } = loadJson('items.json');
  const npcs = readFileSync(new URL('npcs.jsonl', DATA_DIR), 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  const roomById = new Map(rooms.map((r) => [r.room, r]));
  const roomByXY = new Map(rooms.map((r) => [`${r.x},${r.y}`, r]));
  const tileByCode = new Map(tiles.map((t) => [t.code, t]));
  const creatureByState = new Map(creatures.map((c) => [c.state_id, c]));
  const itemByClass = new Map(itemClasses.map((c) => [c.class, c]));

  // Precompute physically walkable edge exits (floor support + 3-row headroom, or cuttable key-wall).
  const edgeMeta = new Map();
  function sideOpen(r, side) {
    const col = side === 'left' ? 0 : 39;
    const inner = side === 'left' ? 1 : 38;
    for (let row = 3; row < 19; row++) {
      const floor = tileByCode.get(r.tiles[row + 1][col]);
      const floorIn = tileByCode.get(r.tiles[row + 1][inner]);
      if (!(floor?.solid || floor?.climbable) || !(floorIn?.solid || floorIn?.climbable)) continue;
      let clear = true;
      for (let dy = 0; dy <= 2; dy++) {
        const a = tileByCode.get(r.tiles[row - dy][col]);
        const b = tileByCode.get(r.tiles[row - dy][inner]);
        const aPass = !a || (!a.solid && a.role !== 'wall') || /temple/.test(a.note || '');
        const bPass = !b || (!b.solid && b.role !== 'wall') || /temple/.test(b.note || '');
        if (!aPass || !bPass) clear = false;
      }
      if (clear) return true;
    }
    return false;
  }

  for (const r of rooms) {
    const topLadders = new Set();
    const bottomLadders = new Set();
    for (let col = 0; col < 40; col++) {
      const t0 = tileByCode.get(r.tiles[0][col]);
      const t1 = tileByCode.get(r.tiles[1][col]);
      const b0 = tileByCode.get(r.tiles[19][col]);
      const b1 = tileByCode.get(r.tiles[18][col]);
      if ((t0?.climbable || t1?.climbable) && !t0?.solid) topLadders.add(col);
      if ((b0?.climbable || b1?.climbable) && !b0?.solid) bottomLadders.add(col);
    }
    edgeMeta.set(r.room, {
      exitW: sideOpen(r, 'left'),
      exitE: sideOpen(r, 'right'),
      topLadders,
      bottomLadders,
    });
  }

  // Incoming doors index.
  const incomingDoors = new Map();
  for (const r of rooms) {
    for (const d of r.doors || []) {
      if (!d || d.to_room == null) continue;
      if (!incomingDoors.has(d.to_room)) incomingDoors.set(d.to_room, []);
      incomingDoors.get(d.to_room).push({ from: r, door: d.door, lock: d.lock });
    }
  }

  function hasSharedColumn(setA, setB) {
    for (const col of setA) {
      if (setB.has(col) || setB.has(col - 1) || setB.has(col + 1)) return true;
    }
    return false;
  }

  function isIndoorEdgeOpen(a, b, dir) {
    if (!a || !b) return false;
    if (a.tileset !== 'indoor' || b.tileset !== 'indoor') return false;
    if (a.underground !== b.underground) return false;
    const ma = edgeMeta.get(a.room);
    const mb = edgeMeta.get(b.room);
    if (dir === 'east') return ma.exitE && mb.exitW;
    if (dir === 'west') return ma.exitW && mb.exitE;
    if (dir === 'north') return hasSharedColumn(ma.topLadders, mb.bottomLadders);
    if (dir === 'south') return hasSharedColumn(ma.bottomLadders, mb.topLadders);
    return false;
  }

  function traceIndoorSuite(startRoom) {
    const visited = new Set([startRoom.room]);
    const queue = [startRoom];
    const suite = [];
    const outdoorPortals = new Map();

    while (queue.length > 0) {
      const r = queue.shift();
      suite.push(r);

      for (const d of r.doors || []) {
        if (!d || d.to_room == null) continue;
        const to = roomById.get(d.to_room);
        if (!to) continue;
        if (to.tileset === 'outdoor' && !to.underground) {
          outdoorPortals.set(to.room, { room: to, viaRoom: r.code, door: d.door, lock: d.lock });
        }
      }
      for (const inc of incomingDoors.get(r.room) || []) {
        if (inc.from.tileset === 'outdoor' && !inc.from.underground) {
          outdoorPortals.set(inc.from.room, { room: inc.from, viaRoom: r.code, door: inc.door, lock: inc.lock });
        }
      }

      const dirs = [
        [1, 0, 'east'],
        [-1, 0, 'west'],
        [0, -1, 'north'],
        [0, 1, 'south'],
      ];
      for (const [dx, dy, dir] of dirs) {
        const nx = (r.x + dx + GRID_WIDTH) % GRID_WIDTH;
        const ny = r.y + dy;
        if (ny < 0 || ny >= 16) continue;
        const nb = roomByXY.get(`${nx},${ny}`);
        if (nb && !visited.has(nb.room) && isIndoorEdgeOpen(r, nb, dir)) {
          visited.add(nb.room);
          queue.push(nb);
        }
      }
    }

    return { suite, outdoorPortals: [...outdoorPortals.values()] };
  }

  function resolveAnchor(room) {
    if (CLOUD_ROOM_CODES.has(room.code)) {
      return {
        region: 'cloud_world',
        elevation: 'high above the treetops in the Cloud World (reached via a dream in the Sky-Nid)',
        anchorRoom: room.code,
        x: null,
        y: null,
        suiteRooms: ['U5', 'V5'],
        portals: [],
      };
    }
    if (room.code === '01') {
      return {
        region: 'above_ground',
        elevation: 'at the root-gate shaft close to the forest floor (gateway down into the underground caverns)',
        anchorRoom: '0B',
        x: 0,
        y: 11,
        suiteRooms: ['00', '01'],
        portals: [{ code: '0B', x: 0, y: 11, via: '00', signs: [] }],
      };
    }
    if (room.underground) {
      return {
        region: 'underground',
        elevation: 'deep underground in the dark caverns beneath the roots',
        anchorRoom: room.code,
        x: room.x,
        y: room.y,
        suiteRooms: [room.code],
        portals: [],
      };
    }
    if (room.tileset === 'outdoor') {
      return {
        region: 'above_ground',
        elevation: elevationLabel(room.y),
        anchorRoom: room.code,
        x: room.x,
        y: room.y,
        suiteRooms: [room.code],
        portals: [{ code: room.code, x: room.x, y: room.y, signs: room.signs || [] }],
      };
    }
    const { suite, outdoorPortals } = traceIndoorSuite(room);
    const primary = outdoorPortals[0]?.room ?? null;
    return {
      region: primary ? 'above_ground' : 'isolated_indoor',
      elevation: primary ? elevationLabel(primary.y) : elevationLabel(room.y),
      anchorRoom: primary ? primary.code : room.code,
      x: primary ? primary.x : null,
      y: primary ? primary.y : null,
      suiteRooms: suite.map((r) => r.code),
      portals: outdoorPortals.map((p) => ({
        code: p.room.code,
        x: p.room.x,
        y: p.room.y,
        via: p.viaRoom,
        signs: p.room.signs || [],
      })),
    };
  }

  // Build canonical catalog of shops, landmarks, and key quest items.
  const shops = [];
  const landmarks = [];
  const keyItems = [];

  for (const r of rooms) {
    const anchor = resolveAnchor(r);
    const signs = (r.signs || []).filter(Boolean);
    const signText = signs.join(' ').trim();
    const creature = creatures.find((c) => c.room === r.room);

    if (creature?.kind === 'merchant') {
      const stock = itemByClass.get(creature.params?.stock_item_class)?.name ?? creature.params?.stock_item ?? 'goods';
      shops.push({
        label: signText || `${stock} Shop`,
        stock,
        roomCode: r.code,
        anchor,
      });
    } else if (signText) {
      landmarks.push({
        label: signText,
        roomCode: r.code,
        tileset: r.tileset,
        anchor,
      });
    }

    const seenInRoom = new Set();
    for (const o of r.objects || []) {
      if (!KEY_ITEM_CLASSES.has(o.class)) continue;
      const dedupKey = `${r.code}:${o.class}`;
      if (seenInRoom.has(dedupKey)) continue;
      seenInRoom.add(dedupKey);
      keyItems.push({
        itemClass: o.class,
        itemName: o.name,
        roomCode: r.code,
        tileset: r.tileset,
        underground: r.underground,
        signText: signText || null,
        guardianNpcId: creature?.state_id ?? null,
        anchor,
      });
    }
  }

  // Add major named NPC homes to landmarks.
  for (const npc of npcs) {
    if (!npc.name) continue;
    const room = roomById.get(npc.location.room);
    landmarks.push({
      label: `${npc.name}'s chamber`,
      roomCode: room.code,
      tileset: room.tileset,
      anchor: resolveAnchor(room),
    });
  }

  const contexts = npcs.map((npc) => {
    const def = creatureByState.get(npc.id);
    const room = roomById.get(npc.location.room);
    const anchor = resolveAnchor(room);
    const suiteSigns = [...new Set(
      anchor.suiteRooms.flatMap((code) => rooms.find((r) => r.code === code)?.signs || []),
    )];
    const ownObjects = [...new Set((room.objects || []).map((o) => o.name))];

    const nearbyLandmarks = landmarks
      .filter((lm) => lm.roomCode !== room.code)
      .map((lm) => ({
        label: lm.label,
        roomCode: lm.roomCode,
        distance: anchorDistance(anchor, lm.anchor),
        direction: describeDirection(anchor, lm.anchor),
      }))
      .filter((lm) => lm.distance !== null && lm.distance <= 7)
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 6);

    const nearbyShops = shops
      .filter((sh) => sh.roomCode !== room.code)
      .map((sh) => ({
        label: sh.label,
        stock: sh.stock,
        roomCode: sh.roomCode,
        distance: anchorDistance(anchor, sh.anchor),
        direction: describeDirection(anchor, sh.anchor),
      }))
      .filter((sh) => sh.distance !== null)
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 4);

    const questItemDirections = keyItems.map((ki) => ({
      item: ki.itemName,
      roomCode: ki.roomCode,
      inOwnRoom: ki.roomCode === room.code,
      distance: anchorDistance(anchor, ki.anchor),
      direction: ki.roomCode === room.code
        ? 'right here in this room'
        : describeDirection(anchor, ki.anchor),
      locationNote: ki.signText
        ? `inside ${ki.signText}`
        : ki.underground
          ? 'underground cavern'
          : ki.tileset === 'indoor'
            ? `indoor chamber (${ki.anchor.elevation})`
            : `outdoor branch (${ki.anchor.elevation})`,
    })).sort((a, b) => (a.distance ?? 99) - (b.distance ?? 99));

    return {
      id: npc.id,
      name: npc.name,
      species: npc.species,
      role: npc.role,
      cluster: assignCluster(npc, anchor),
      suggestedKnowledgeTier: assignKnowledgeTier(npc, anchor),
      room: {
        id: room.room,
        code: room.code,
        tileset: room.tileset,
        underground: room.underground,
        signs: room.signs || [],
        suiteRooms: anchor.suiteRooms,
        suiteSigns,
        objectsInRoom: ownObjects,
      },
      worldAnchor: anchor,
      gate: npc.gate,
      params: def?.params ?? {},
      canonDialog: npc.dialog,
      requiredMustConvey: deriveMustConvey(npc, def, room, itemByClass),
      nearbyLandmarks,
      nearbyShops,
      questItemDirections,
    };
  });

  return { contexts, shops, landmarks, keyItems };
}

function elevationLabel(y) {
  if (y == null) return 'unknown elevation';
  if (y >= 12) return 'deep underground beneath the roots';
  if (y <= 2) return 'high in the treetops';
  if (y <= 5) return 'in the upper boughs';
  if (y <= 8) return 'in the middle boughs';
  if (y <= 10) return 'in the lower boughs';
  return 'close to the forest floor (near the ground)';
}

function wrapDx(fromX, toX) {
  return ((toX - fromX + GRID_WIDTH + GRID_WIDTH / 2) % GRID_WIDTH) - GRID_WIDTH / 2;
}

function anchorDistance(from, to) {
  if (from.region !== to.region) return null;
  if (from.x == null || to.x == null || from.y == null || to.y == null) return null;
  return Math.abs(wrapDx(from.x, to.x)) + Math.abs(to.y - from.y);
}

function describeDirection(from, to) {
  if (to.region === 'cloud_world' && from.region !== 'cloud_world') {
    return 'high above the treetops in the Cloud World (reached by resting in the Sky-Nid)';
  }
  if (from.region === 'cloud_world' && to.region !== 'cloud_world') {
    return `far below in Green-Sky (${to.elevation})`;
  }
  if (to.region === 'underground' && from.region !== 'underground') {
    return 'deep underground beneath the roots';
  }
  if (from.region === 'underground' && to.region !== 'underground') {
    return `far above in the Grund trees (${to.elevation})`;
  }
  if (from.x == null || to.x == null || from.y == null || to.y == null) {
    return to.elevation;
  }

  const dx = wrapDx(from.x, to.x);
  const dy = to.y - from.y;
  if (dx === 0 && dy === 0) return 'right outside this same bough';

  const parts = [];
  if (dx !== 0) {
    const absX = Math.abs(dx);
    const dirX = dx > 0 ? 'east' : 'west';
    if (absX <= 2) parts.push(`just ${dirX}`);
    else if (absX <= 6) parts.push(dirX);
    else parts.push(`far ${dirX}`);
  }
  if (dy !== 0) {
    const absY = Math.abs(dy);
    if (dy < 0) {
      parts.push(to.y <= 3 ? 'higher up toward the treetops' : absY <= 2 ? 'slightly higher up' : 'higher up in the boughs');
    } else {
      parts.push(to.y >= 10 ? 'lower down close to the ground' : absY <= 2 ? 'slightly lower down' : 'lower down in the boughs');
    }
  }
  return `${parts.join(' and ')} (${to.elevation})`;
}

function deriveMustConvey(npc, def, room, itemByClass) {
  const role = npc.role;
  const params = def?.params ?? {};
  const hasOfferedItemInRoom = params.offers_item_class != null
    && (room?.objects || []).some((o) => o.class === params.offers_item_class);
  if (role === 'key_revealer') {
    return "Clearly tell the quester to seek the Forgotten Key AND explicitly state that it now belongs to them so they know they have permission to take it.";
  }
  if (role === 'blesser') {
    if (hasOfferedItemInRoom) {
      const item = itemByClass.get(params.offers_item_class)?.name ?? 'the gift';
      return `Bestow your spiritual blessing AND clearly tell the quester you grant them permission to take ${item} here.`;
    }
    return 'Bestow your spiritual blessing clearly in character on your opening greeting.';
  }
  if (role === 'gift_giver') {
    if (params.offers === 'nid') {
      return 'Clearly invite the quester to rest in your guest nid (when standing passes).';
    }
    if (hasOfferedItemInRoom) {
      const item = itemByClass.get(params.offers_item_class)?.name ?? 'your gift';
      return `Clearly tell the quester they may take ${item} here (when standing passes).`;
    }
  }
  if (role.startsWith('rest_trap_')) {
    return 'Warmly invite the quester to rest in your guest nid without confessing your trap.';
  }
  if (role === 'merchant') {
    const stock = itemByClass.get(params.stock_item_class)?.name ?? params.stock_item ?? 'your ware';
    return `Mention on your opening greeting that you stock ${stock} for 1 token.`;
  }
  if (role === 'gate_guard_token') {
    return 'Clearly state that passage through your gate requires paying a token.';
  }
  if (role === 'gate_guard_pass') {
    return 'Clearly state that passage requires authorization/a pass (do not openly ask for wissenberries; keep that hidden for PENSE).';
  }
  return null;
}

function assignKnowledgeTier(npc, anchor) {
  if (npc.role === 'hostile_animal' || npc.role === 'pensable_animal') return 'animal_nonverbal';
  if (npc.role.startsWith('ambusher_')) return 'silent_hostile';
  if (npc.name || npc.species === 'ol_zhaan') return 'elder_or_key_figure';
  if (anchor.region === 'underground') return 'underground_resident';
  if (npc.role === 'merchant') return 'merchant_network';
  if (npc.species.startsWith('child_')) return 'child_local';
  if (npc.role.startsWith('gate_guard_')) return 'guard_post';
  return 'neighbor_local';
}

function assignCluster(npc, anchor) {
  if (npc.role === 'hostile_animal' || npc.role === 'pensable_animal' || npc.role.startsWith('ambusher_')) {
    return 'animals_and_ambushers';
  }
  if (anchor.region === 'underground') return 'underground_caverns';
  if (anchor.region === 'cloud_world') return 'east_boughs_and_cloud';
  if (npc.role === 'merchant') return 'grund_shops';
  const x = anchor.x ?? npc.location.x;
  const y = anchor.y ?? npc.location.y;
  if (x >= 23 && x <= 29 && y >= 4 && y <= 9) return 'vine_palace_and_temple';
  if (x >= 4 && x <= 12 && y >= 5 && y <= 10) return 'garden_and_west_canopy';
  if (y >= 9) return 'lower_boughs_and_ground';
  if (x < 11) return 'west_upper_canopy';
  if (x < 22) return 'central_upper_boughs';
  return 'east_boughs_and_cloud';
}

function main() {
  const { values } = parseArgs({
    options: {
      summary: { type: 'boolean', default: false },
      id: { type: 'string' },
      cluster: { type: 'string' },
      out: { type: 'string' },
    },
  });

  const { contexts } = loadWorldContext();

  if (values.id) {
    const hit = contexts.find((c) => c.id === Number(values.id));
    if (!hit) {
      console.error(`No NPC with id ${values.id}`);
      process.exit(1);
    }
    console.log(JSON.stringify(hit, null, 2));
    return;
  }

  const selected = values.cluster
    ? contexts.filter((c) => c.cluster === values.cluster)
    : contexts;

  if (values.out) {
    const outPath = resolve(values.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify({ count: selected.length, npcs: selected }, null, 2), 'utf8');
    console.log(`Wrote ${selected.length} NPC context briefs to ${outPath}`);
    return;
  }

  if (values.summary || !values.cluster) {
    const byCluster = new Map();
    for (const c of contexts) {
      if (!byCluster.has(c.cluster)) byCluster.set(c.cluster, []);
      byCluster.get(c.cluster).push(c);
    }
    console.log(`Total non-title NPCs: ${contexts.length}`);
    for (const [cluster, list] of [...byCluster.entries()].sort((a, b) => b[1].length - a[1].length)) {
      const named = list.filter((x) => x.name).map((x) => x.name);
      const mustCount = list.filter((x) => x.requiredMustConvey).length;
      console.log(`- ${cluster.padEnd(26)} count=${String(list.length).padStart(2)}  must_convey=${String(mustCount).padStart(2)}  named=[${named.join(', ')}]`);
    }
    return;
  }

  console.log(JSON.stringify(selected, null, 2));
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'))) {
  main();
}
