/**
 * Builds canonical `npcs.jsonl`-compatible NPC nodes and live turn context directly
 * from the browser's already-loaded `state.data` + optional `npc-personas.json`.
 */

export const NAMED_ROOMS = Object.freeze({
  J0: 'Wise Child',
  '91': 'Hermit',
  K3: "Raamo's Mother",
  V5: "D'ol Neshom",
  CF: 'Vatar',
  '72': "D'ol Falla",
  GE: 'Raamo',
});

const ANIMAL_TITLES = Object.freeze({
  lapan: 'Lapan',
  sima: 'Sima',
  snake: 'Wild Snake',
  spider: 'Cavern Spider',
});

function resolveMessage(messages, id) {
  if (id === 0 || id == null) return null;
  return messages?.[id] ?? null;
}

/**
 * Construct an `npcs.jsonl`-shaped node from in-memory `state.data` and a creature def.
 * Attaches `persona` when present in `personas` (accepts either `{ personas: {...} }` or a plain map).
 * @param {object} data
 * @param {object} def
 * @param {object|null} [personas]
 */
export function buildNpcNode(data, def, personas = null) {
  if (!data || !def) return null;
  const room = data.roomById?.get(def.room);
  if (!room) return null;

  const dialog = Object.fromEntries(
    Object.entries(def.dialog ?? {}).map(([gate, lines]) => [
      gate,
      {
        speak: (lines.speak ?? []).filter(Boolean).map((id) => resolveMessage(data.messages, id)),
        pense: {
          emotion: resolveMessage(data.messages, lines.emotion),
          message: resolveMessage(data.messages, lines.message),
        },
      },
    ]),
  );

  const node = {
    id: def.state_id,
    name: NAMED_ROOMS[room.code] ?? null,
    species: def.species_name,
    role: def.kind,
    location: {
      room: room.room,
      code: room.code,
      x: room.x,
      y: room.y,
      tileset: room.tileset,
      underground: room.underground,
      start: def.start,
      patrol: def.patrol,
    },
    gate: def.gate,
    dialog,
  };

  const personaMap = personas?.personas ?? personas;
  const persona = personaMap?.[String(def.state_id)];
  if (persona && typeof persona === 'object') {
    node.persona = persona;
  }
  return node;
}

/**
 * Choose a grounded UI header title for an NPC node without exposing internal IDs or plot spoilers.
 * @param {object} npcNode
 */
export function displayTitleFor(npcNode) {
  if (!npcNode) return 'Green-Sky Resident';
  if (npcNode.name) return npcNode.name;
  if (npcNode.persona?.display_name) return npcNode.persona.display_name;
  if (npcNode.role === 'merchant') return 'Barter Merchant';
  if (npcNode.role === 'gate_guard_token') return 'Toll Keeper';
  if (npcNode.role === 'gate_guard_pass') return 'Passage Guard';
  if (ANIMAL_TITLES[npcNode.species]) return ANIMAL_TITLES[npcNode.species];
  const species = String(npcNode.species ?? '');
  if (species.startsWith('child_')) return 'Green-Sky Child';
  if (species === 'ol_zhaan') return 'Ol-zhaan Elder';
  if (species.startsWith('erdling_')) return 'Erdling Resident';
  if (species.startsWith('kindar_')) return 'Kindar Resident';
  return 'Green-Sky Resident';
}

/**
 * Extract live prompt context (player identity, room signs, mechanical capabilities)
 * from the active game `state` and creature `def`.
 * @param {object} state
 * @param {object} def
 * @param {object} [extras]
 */
export function buildTurnContext(state, def, extras = {}) {
  const data = state?.data;
  const room = data?.roomById?.get(def?.room);
  const character = state?.character != null ? data?.characters?.[state.character] : null;
  const player = character
    ? { name: character.name, people: character.people, description: character.description }
    : state?.player
      ? { name: state.player.name, people: state.player.people }
      : undefined;

  const notes = [];
  const hasOfferedRoomItem = def?.params?.offers_item_class != null
    && (room?.objects ?? []).some((o) => o.class === def.params.offers_item_class);
  if (hasOfferedRoomItem && def?.params?.offers_item) notes.push(`Can offer ${def.params.offers_item}`);
  if (def?.params?.stock_item) notes.push(`Stocks ${def.params.stock_item} for 1 token`);
  if (def?.params?.note) notes.push(def.params.note);

  return {
    gatePassed: extras.gatePassed ?? true,
    ...(player ? { player } : {}),
    ...(room?.signs?.length ? { roomSigns: room.signs } : {}),
    ...(notes.length > 0 ? { paramsNote: notes.join('. ') } : {}),
    ...(extras.actionOutcome ? { actionOutcome: extras.actionOutcome } : {}),
    ...(extras.extraDirectives ? { extraDirectives: extras.extraDirectives } : {}),
  };
}
