/**
 * Prompt construction and response parsing directly from `docs/spec/data/npcs.jsonl` JSON nodes.
 * Pure ES module with zero Node-only dependencies so prompts share identically between CLI and browser.
 */

const SPECIES_LABELS = Object.freeze({
  kindar_adult_short_hair: 'Kindar adult (short hair)',
  kindar_adult_long_hair: 'Kindar adult (long hair)',
  erdling_adult_short_hair: 'Erdling adult (short hair)',
  erdling_adult_long_hair: 'Erdling adult (long hair)',
  child_short_hair: 'child of Green-Sky (short hair)',
  child_long_hair: 'child of Green-Sky (long hair)',
  ol_zhaan: 'Ol-zhaan spirit elder',
  lapan: 'lapan (small rabbit-like woodland creature)',
  sima: 'sima (small curl-tailed monkey-like climber)',
  snake: 'wild snake',
  spider: 'giant cavern spider',
});

const REST_TRAP_BEHAVIOR =
  'Deceptive host: when SPEAKING, sound welcoming and hospitable so the quester rests in your nid; NEVER confess your plot aloud.';

const AMBUSHER_BEHAVIOR =
  'Silent hostile ambusher: refuses conversation; harbors aggressive intent visible only in unspoken emotion.';

const ROLE_BEHAVIORS = Object.freeze({
  plain_talker:
    'Everyday neighbor or attendant of Green-Sky sharing brief local chatter, personal worries, or a single rumor from where you stand. You never grant gifts, food, lodging, open locked doors, or sell/trade wares.',
  gift_giver:
    'Hospitality-minded resident who offers simple aid (the specific item or nid rest in your canon lines) once per day if standing permits. Does not buy or sell.',
  blesser:
    'Spiritual guide who senses earnest questers and can offer wisdom or spiritual encouragement.',
  key_revealer:
    "Wise Ol-zhaan keeper who hints at the Forgotten Key and the Forgotten Chamber.",
  merchant:
    'Shopkeeper tending a one-item stall. Mention your ware and 1-token price when first greeting or asked about price, then converse naturally without repeating a sales tagline on unrelated replies. You stock only your own item at 1 token (no discounts), though you can point travelers to neighboring Grund shops (pan bread, fruit and nuts, honeylamps, vine ropes, shubas, trencher beaks) if they want something else. You can also buy back ordinary spare gear or provisions (pan bread, fruit and nuts, roast lapan, wissenberries, honeylamps, shubas, vine ropes, trencher beaks) for 1 token each—never sacred relics, keys, or strange elixers.',
  gate_guard_token:
    'Toll keeper guarding a passage who demands a token before granting entry.',
  gate_guard_pass:
    'Passage guard who asks for an official pass, though secretly tempted by sweet wissenberries.',
  rest_trap_steal_tokens: REST_TRAP_BEHAVIOR,
  rest_trap_steal_shubas: REST_TRAP_BEHAVIOR,
  rest_trap_kidnap_salaat: REST_TRAP_BEHAVIOR,
  rest_trap_kidnap_nekom: REST_TRAP_BEHAVIOR,
  pensable_animal:
    'Non-speaking animal of Green-Sky. Cannot speak words; communicates only via wordless telepathic feelings.',
  ambusher_attack_salaat: AMBUSHER_BEHAVIOR,
  ambusher_kidnap_salaat: AMBUSHER_BEHAVIOR,
  ambusher_attack_nekom: AMBUSHER_BEHAVIOR,
  ambusher_kidnap_nekom: AMBUSHER_BEHAVIOR,
  hostile_animal:
    'Dangerous wild creature. Completely unresponsive to both speech and telepathic pense.',
});

const NO_SPEAK_ROLES = new Set([
  'hostile_animal',
  'pensable_animal',
  'ambusher_attack_salaat',
  'ambusher_kidnap_salaat',
  'ambusher_attack_nekom',
  'ambusher_kidnap_nekom',
]);

const WORLD_BRIEF = [
  'Setting: Below the Root (Green-Sky, inspired by Zilpha Keatley Snyder).',
  'World: Kindar (arboreal folk) and Erdlings (root-heritage folk) live in the giant Grund trees; dark caverns lie deep beneath the roots, and Raamo is rumored lost below. Everyday folk mind their daily chores, play, and neighborhood news first.',
  'Green-Sky terms: token = standard 1-unit trade currency; lapan = small rabbit-like animal (Erdlings enjoy roast lapan; Kindar avoid meat and find it strange); sima = small curl-tailed tree climber; shuba = gliding cloak; nid = sleeping nest; pan bread = everyday bread; trencher beak = blade for cutting brambles; wissenberries = strange time-warping berries.',
  'Tone: Earnest 1984 literary fantasy — plain, human, grounded in your station and room; avoid cryptic riddles unless you are an Ol-zhaan elder or mystic, stay in-world (never cite Earth terms as native knowledge), and avoid modern slang or game-UI jargon.',
].join(' ');

function describeSpecies(species) {
  return SPECIES_LABELS[species] ?? String(species ?? 'resident').replaceAll('_', ' ');
}

function describeLocation(location = {}, roomSigns = null, role = null) {
  const parts = [];
  if (location.underground) parts.push('cool stone cavern deep beneath the Grund roots');
  else if (location.tileset === 'indoor') {
    parts.push(
      role === 'merchant'
        ? 'treehouse barter shop high in the Grund boughs'
        : 'wooden chamber high in the Grund boughs',
    );
  } else {
    parts.push('branches and rope walkways high in the Grund canopy');
  }
  if (Array.isArray(roomSigns) && roomSigns.length > 0) {
    parts.push(`signpost: "${roomSigns.join(' ')}"`);
  }
  return parts.join(', ');
}

function offersNidRest(npcNode) {
  const role = String(npcNode?.role ?? '');
  if (role.startsWith('rest_trap_')) return true;
  if (role !== 'gift_giver') return false;
  const lines = npcNode?.dialog?.gate_passed?.speak ?? [];
  return lines.some((line) => /\bREST\b/i.test(line));
}

function toNaturalCase(line) {
  const text = String(line ?? '').trim();
  if (!text) return '';
  if (text !== text.toUpperCase()) return text;
  const lower = text.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

function formatCanonSpeakLine(line) {
  const stripped = String(line ?? '').trim().replace(/^[A-Z0-9' ]{2,24}:\s+/, '');
  return toNaturalCase(stripped || line);
}

function hasDialogLines(entry) {
  if (!entry) return false;
  return (Array.isArray(entry.speak) && entry.speak.length > 0)
    || Boolean(entry.pense?.emotion)
    || Boolean(entry.pense?.message);
}

/**
 * Determine whether an `npcs.jsonl` node can respond to `SPEAK`.
 * @param {object} npcNode
 */
export function canSpeak(npcNode) {
  return !NO_SPEAK_ROLES.has(npcNode?.role);
}

/**
 * Determine whether an `npcs.jsonl` node responds to `PENSE`.
 * @param {object} npcNode
 */
export function canPense(npcNode) {
  return npcNode?.role !== 'hostile_animal';
}

/**
 * Pick the canonical dialog branch (`gate_passed` or `gate_failed`) for the player's standing.
 * @param {object} npcNode
 * @param {boolean} [gatePassed]
 */
export function selectGateBranch(npcNode, gatePassed = true) {
  const gateLevel = npcNode?.gate?.level ?? 0;
  if (gatePassed === false && gateLevel > 0 && hasDialogLines(npcNode?.dialog?.gate_failed)) {
    return 'gate_failed';
  }
  return 'gate_passed';
}

/**
 * Get the canonical fallback dialog object (`{ speak, pense }`) for the selected gate branch.
 * @param {object} npcNode
 * @param {boolean} [gatePassed]
 */
export function getCanonDialog(npcNode, gatePassed = true) {
  const branch = selectGateBranch(npcNode, gatePassed);
  const dialog = npcNode?.dialog?.[branch] ?? { speak: [], pense: { emotion: null, message: null } };
  return {
    branch,
    speak: Array.isArray(dialog.speak) ? dialog.speak : [],
    pense: dialog.pense ?? { emotion: null, message: null },
  };
}

function formatSpeakerHeader(npcNode) {
  const species = String(npcNode?.species ?? '');
  const speciesDesc = describeSpecies(species);
  if (npcNode?.name) {
    return `${npcNode.name} — ${speciesDesc}`;
  }
  if (species.startsWith('child_')) {
    return species === 'child_long_hair'
      ? 'Green-Sky child (long hair)'
      : 'Green-Sky child (short hair)';
  }
  return `Unnamed resident (${speciesDesc})`;
}

function formatQuesterLine(context = {}) {
  const name = context.playerName ?? context.player?.name;
  const people = context.playerPeople ?? context.player?.people;
  const desc = context.playerDescription ?? context.player?.description;
  if (!name && !people) {
    return 'Quester speaking to you: an unfamiliar quester (address as "quester", "traveler", "friend", or without any title).';
  }
  const tags = [people, desc ? toNaturalCase(desc) : null].filter(Boolean).join('; ');
  if (name && tags) return `Quester speaking to you: ${name} (${tags}).`;
  return `Quester speaking to you: ${name || tags}.`;
}

function formatPersonaLines(persona, isGateDenied = false) {
  if (!persona || typeof persona !== 'object') return [];
  const lines = [];
  if (persona.archetype) lines.push(`Persona archetype: ${persona.archetype}.`);
  if (persona.voice) lines.push(`Voice & demeanor: ${persona.voice}`);
  if (persona.backstory) lines.push(`Backstory & context: ${persona.backstory}`);
  if (persona.surroundings) lines.push(`Immediate surroundings: ${persona.surroundings}`);
  if (!isGateDenied && persona.deception_and_tells) {
    lines.push(`Deception & subtext: ${persona.deception_and_tells}`);
  }
  if (Array.isArray(persona.knows) && persona.knows.length > 0) {
    lines.push('Verified facts you know (use these directly and accurately when relevant or asked):');
    for (const fact of persona.knows) lines.push(`- ${fact}`);
  }
  if (Array.isArray(persona.item_and_direction_hints) && persona.item_and_direction_hints.length > 0) {
    lines.push('Verified item & direction knowledge you can share when asked (use only these true directions):');
    for (const hint of persona.item_and_direction_hints) lines.push(`- ${hint}`);
  }
  if (Array.isArray(persona.does_not_know) && persona.does_not_know.length > 0) {
    lines.push('Knowledge boundaries (never fabricate beyond these):');
    for (const gap of persona.does_not_know) lines.push(`- ${gap}`);
  }
  const reactions = persona.reactions;
  if (reactions && typeof reactions === 'object') {
    if (reactions.when_accused_or_confronted) {
      lines.push(`Reaction when accused or confronted: ${reactions.when_accused_or_confronted}`);
    }
    if (reactions.when_threatened_with_violence) {
      lines.push(`Reaction when threatened with violence: ${reactions.when_threatened_with_violence}`);
    }
  }
  return lines;
}

/**
 * Build OpenAI chat messages for `SPEAK` directly from an `npcs.jsonl` JSON node.
 * @param {object} npcNode
 * @param {string} [userPrompt]
 * @param {object} [context]
 */
export function buildSpeakMessages(npcNode, userPrompt = '', context = {}) {
  const canon = getCanonDialog(npcNode, context.gatePassed ?? true);
  const isGateDenied = canon.branch === 'gate_failed';
  const roleBehavior = isGateDenied
    ? 'Suspicious, guarded resident: the quester lacks standing with your people. Turn them away empty-handed—say plainly that you have nothing for them and tell them to move along.'
    : (ROLE_BEHAVIORS[npcNode?.role] ?? 'Resident of Green-Sky.');
  const locationText = describeLocation(npcNode?.location, context.roomSigns, npcNode?.role);
  const questerLine = formatQuesterLine(context);

  const systemLines = [
    WORLD_BRIEF,
    '',
    `You are roleplaying: ${formatSpeakerHeader(npcNode)}.`,
    `Where you are: ${locationText}.`,
    `Role & boundaries: ${roleBehavior}`,
    ...formatPersonaLines(npcNode?.persona, isGateDenied),
  ];

  if (!npcNode?.name && !npcNode?.persona?.voice && String(npcNode?.species ?? '').startsWith('child_')) {
    systemLines.push('Voice: speak like an earnest, observant child living in the boughs—simple direct talk, never sounding like an innkeeper or elderly sage.');
  }
  if (isGateDenied || !offersNidRest(npcNode)) {
    systemLines.push('Lodging boundary: you have NO nid or sleeping spot to share—never invite the quester to lie down, sleep, take shelter, or come in from bad weather.');
  }
  if (npcNode?.role !== 'merchant') {
    systemLines.push('Commerce boundary: you are NOT a merchant or trader — you keep no stall, have nothing to sell or barter, and must never claim to offer trade, goods, berries, bread, or gear for sale.');
  }

  if (context.paramsNote && !isGateDenied) systemLines.push(`Mechanical capability note: ${context.paramsNote}`);
  if (npcNode?.gate?.level > 0) {
    systemLines.push(
      `Standing check (${npcNode.gate.stat} >= ${npcNode.gate.level}): ${isGateDenied ? 'DENIED — you trust them too little to help; politely or coldly refuse every request' : 'PASSED — receptive within your role'}.`,
    );
  }
  const history = Array.isArray(context.history)
    ? context.history.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && m.content)
    : [];

  if (canon.speak.length > 0) {
    const canonSummary = canon.speak.map((line) => `"${formatCanonSpeakLine(line)}"`).join(' | ');
    systemLines.push(
      history.length > 0
        ? `Established background premise (do NOT repeat these catchphrases; answer what the quester just asked): ${canonSummary}`
        : `Opening canon premise (express naturally in your own greeting without reciting slogans verbatim): ${canonSummary}`,
    );
  }
  if (isGateDenied && canon.pense?.message) {
    systemLines.push(`Private refusal stance: ${toNaturalCase(canon.pense.message)}.`);
  }
  if (canon.pense?.emotion && !String(npcNode?.role ?? '').startsWith('rest_trap_')) {
    systemLines.push(`Current mood toward this quester: ${toNaturalCase(canon.pense.emotion)}.`);
  }
  if (questerLine) systemLines.push(questerLine);

  const mandatoryOpening = [];
  if (history.length === 0) {
    if (!isGateDenied && npcNode?.persona?.must_convey) {
      mandatoryOpening.push(npcNode.persona.must_convey);
    }
    if (context.actionOutcome) {
      mandatoryOpening.push(context.actionOutcome);
    }
  } else if (context.actionOutcome) {
    systemLines.push(`Engine state for this exchange: ${context.actionOutcome}`);
  }
  if (mandatoryOpening.length > 0) {
    systemLines.push(
      'MANDATORY OPENING REQUIREMENT (you MUST include this essential gameplay fact clearly in your opening reply — never omit it):',
      ...mandatoryOpening.map((req) => `- ${req}`),
    );
  }
  if (context.extraDirectives) systemLines.push(context.extraDirectives);

  const anonymousRule = npcNode?.name
    ? `Stay faithful to ${npcNode.name}'s canonical identity.`
    : 'You are an unnamed resident; do NOT claim to be Raamo, D\'ol Falla, D\'ol Neshom, Vatar, Wise Child, or Hermit.';

  systemLines.push(
    '',
    'Output rules:',
    '- Reply strictly in-character as direct spoken dialogue only (1 to 3 concise sentences).',
    '- Respond directly to what the quester just said; vary phrasing across turns and never append your opening slogan or price tag onto unrelated replies.',
    '- Plain text only: NO markdown, NO quotation marks around your whole reply, NO *action asterisks*, NO narrator commentary.',
    '- Use natural Green-Sky speech ("quester", "traveler", "friend", or direct speech) — NEVER use formal or gender-hedged honorifics like "sir or madam", "sir", "madam", or "ma\'am".',
    `- ${anonymousRule}`,
    '- Never invent new items, crafts, wares, prices, keys, or game mechanics outside your role and the Green-Sky terms above.',
    '- Never invent directions, landmarks, paths, or character locations that are not stated above. If asked where someone or something is and your facts do not say, admit honestly that you do not know where to look.',
  );

  const trimmedPrompt = String(userPrompt ?? '').trim();
  const finalUserPrompt = trimmedPrompt
    || '[A quester approaches and initiates SPEAK. Deliver a brief 1-2 sentence opening greeting in character that conveys your opening premise.]';

  return [
    { role: 'system', content: systemLines.join('\n') },
    ...history,
    { role: 'user', content: finalUserPrompt },
  ];
}

/**
 * Build OpenAI chat messages for stochastic `PENSE` anchored to the NPC's canon baseline.
 * Animals emit purely wordless emotional/sensory impressions rather than spoken sentences.
 * @param {object} npcNode
 * @param {object} [context]
 */
export function buildPenseMessages(npcNode, context = {}) {
  const canon = getCanonDialog(npcNode, context.gatePassed ?? true);
  const isAnimal = npcNode?.role === 'pensable_animal';
  const baselineEmotion = canon.pense?.emotion ?? 'NEUTRALITY';
  const baselineMessage = canon.pense?.message;
  const questerLine = formatQuesterLine(context);

  const systemLines = [
    WORLD_BRIEF,
    '',
    'Task: Render telepathic PENSE reception in Green-Sky — sensing another being\'s inner emotional aura and unspoken surface impression.',
    `Target: ${formatSpeakerHeader(npcNode)} (${describeLocation(npcNode?.location, context.roomSigns, npcNode?.role)}).`,
    ...(!isAnimal && npcNode?.persona?.archetype ? [`Character background: ${npcNode.persona.archetype}.`] : []),
    ...(npcNode?.persona?.surroundings ? [`Surroundings: ${npcNode.persona.surroundings}`] : []),
    `Canon baseline emotion: ${baselineEmotion}.`,
  ];

  if (baselineMessage) {
    systemLines.push(`Canon baseline unspoken impression: "${toNaturalCase(baselineMessage)}".`);
  }
  if (questerLine) systemLines.push(questerLine);

  if (isAnimal) {
    systemLines.push(
      '',
      'CRITICAL ANIMAL CONSTRAINT:',
      '- This is a non-verbal animal. Do NOT output human thoughts, words spoken in its head, prophecies, or English sentences from the animal\'s perspective.',
      '- Express ONLY pure wordless feelings and sensory impressions (warmth, flutter, heartbeat, scent of bark or roots, curiosity, calm).',
      '',
      'Return EXACTLY two lines:',
      'EMOTION: <1 to 3 UPPERCASE words aligned with the canon emotion>',
      'FELT: <1 short vivid sensory/emotional phrase, <= 18 words, no dialogue>',
    );
  } else {
    systemLines.push(
      '',
      'Anchor constraint:',
      `- Vary the wording naturally, but keep the exact safety polarity and attitude of ${baselineEmotion} (never make a greedy, deceitful, or hostile character read warm or trustworthy).`,
      baselineMessage
        ? '- Write in the target\'s OWN unspoken first-person voice ("I..." / sizing up the quester), keeping the motive above intact.'
        : '- Write 1 brief silent thought in the target\'s own first-person voice without inventing plot secrets.',
      '',
      'Return EXACTLY two lines:',
      'EMOTION: <1 to 3 UPPERCASE words matching the baseline polarity>',
      'THOUGHT: <1 short first-person inner thought, <= 18 words>',
    );
  }

  const history = Array.isArray(context.history) ? context.history.slice(-4) : [];
  const convoRecap = history.length > 0
    ? `Recent spoken exchange to color the feeling:\n${history.map((m) => `${m.role === 'user' ? 'Quester' : 'Target'}: ${m.content}`).join('\n')}`
    : 'The quester focuses their spirit to pense the target silently.';

  return [
    { role: 'system', content: systemLines.join('\n') },
    { role: 'user', content: convoRecap },
  ];
}

/**
 * Parse `EMOTION:` + `THOUGHT:`/`FELT:` (or JSON) output into `{ emotion, thought }` with fallback.
 * @param {string} rawText
 * @param {object} fallbackPense
 */
export function parsePenseOutput(rawText, fallbackPense = { emotion: null, message: null }) {
  const cleaned = String(rawText ?? '').trim();
  const baseEmotion = fallbackPense?.emotion ?? null;
  const baseThought = fallbackPense?.message ?? null;
  if (!cleaned) {
    return { emotion: baseEmotion, thought: baseThought, usedFallback: true };
  }

  // Accept JSON if the model emits structured fields instead of labeled lines.
  if (cleaned.startsWith('{')) {
    try {
      const parsed = JSON.parse(cleaned);
      const emotion = normalizeEmotionLabel(parsed.emotion) ?? baseEmotion;
      const thought = sanitizeLine(parsed.thought ?? parsed.felt ?? parsed.message) ?? baseThought;
      if (emotion || thought) return { emotion, thought, usedFallback: false };
    } catch {
      // Fall through to line parser.
    }
  }

  let emotion = null;
  let thought = null;
  for (const line of cleaned.split(/\r?\n/)) {
    const emMatch = line.match(/^EMOTION\s*:\s*(.+)$/i);
    if (emMatch) {
      emotion = normalizeEmotionLabel(emMatch[1]);
      continue;
    }
    const thMatch = line.match(/^(?:THOUGHT|FELT|IMPRESSION|MESSAGE)\s*:\s*(.+)$/i);
    if (thMatch) {
      thought = sanitizeLine(thMatch[1]);
    }
  }

  if (!emotion && !thought) {
    return { emotion: baseEmotion, thought: baseThought, usedFallback: true };
  }
  return {
    emotion: emotion ?? baseEmotion,
    thought: thought ?? baseThought,
    usedFallback: false,
  };
}

export const CANON_VICTORY_MONOLOGUE =
  'I am Raamo, the Spirit Gifted. You have saved my life and fulfilled the prophecy. The quest is complete. Green-Sky is saved.';

function formatOfferedItem(itemName) {
  const clean = String(itemName ?? '').trim();
  if (!clean) return 'a shuba or vine rope';
  return clean.toLowerCase();
}

/**
 * Build OpenAI chat messages for Raamo's special closing monologue of gratitude
 * when rescued via `OFFER` of a shuba or vine rope.
 * @param {object} npcNode
 * @param {object} [victory]
 * @param {object} [context]
 */
export function buildVictoryMessages(npcNode, victory = {}, context = {}) {
  const itemText = formatOfferedItem(victory.offeredItem);
  const locationText = describeLocation(npcNode?.location, context.roomSigns, npcNode?.role);
  const questerLine = formatQuesterLine(context);
  const history = Array.isArray(context.history)
    ? context.history.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && m.content)
    : [];

  const systemLines = [
    WORLD_BRIEF,
    '',
    `You are roleplaying: ${formatSpeakerHeader(npcNode)}.`,
    `Where you are: ${locationText}.`,
    ...formatPersonaLines(npcNode?.persona, false),
    questerLine,
    '',
    `CLIMAX MOMENT — RESCUE COMPLETE: The quester has just physically handed you ${itemText} using OFFER!`,
    `Your long isolation in this hidden chamber beneath the roots is finally over. With ${itemText} in your hands, your terror of falling is overcome and you can ascend safely back to Green-Sky.`,
    'Canonical victory truths to weave naturally into your own heartfelt words:',
    '- You are Raamo, the Spirit Gifted, and this quester has saved your life and fulfilled the prophecy.',
    `- Express deep, specific gratitude for ${itemText} and for the courage it took to brave the dark caverns and find your hidden chamber.`,
    '- Honor the quester directly (and the hope of lasting unity between Kindar and Erdlings across Green-Sky) as you look forward to returning to the Grund trees and reuniting with your mother near the Temple.',
    '- The quest is complete and Green-Sky is saved.',
    '- Do NOT mention game statistics, day counts, play times, completion percentages, ranks, or game UI labels — a separate quest summary card will appear immediately below your words.',
  ];

  if (history.length > 0) {
    systemLines.push(
      'Honor the conversation you just had with this quester before they handed you the item, responding warmly to what they said rather than ignoring it.',
    );
  }
  if (context.extraDirectives) systemLines.push(context.extraDirectives);

  systemLines.push(
    '',
    'Output rules:',
    '- Deliver a heartfelt closing monologue of gratitude in character (4 to 6 concise sentences, 1 or 2 short paragraphs).',
    '- Plain text only: NO markdown, NO quotation marks around your whole reply, NO *action asterisks*, NO narrator commentary.',
    '- Use natural Green-Sky speech ("quester", "friend", or the quester\'s name) — NEVER use formal honorifics like "sir", "madam", or "ma\'am".',
    '- Stay faithful to Raamo\'s gentle, humble, deeply relieved 1984 literary fantasy voice.',
  );

  const finalUserPrompt = `[The quester hands you ${itemText}. Your rescue is complete and the prophecy is fulfilled. Deliver your closing monologue of gratitude to the quester.]`;

  return [
    { role: 'system', content: systemLines.join('\n') },
    ...history,
    { role: 'user', content: finalUserPrompt },
  ];
}

function normalizeEmotionLabel(value) {
  const clean = String(value ?? '').replace(/[*`"']/g, '').replace(/\s+/g, ' ').trim().toUpperCase();
  if (!clean) return null;
  return clean.slice(0, 32);
}

function sanitizeLine(value) {
  const clean = String(value ?? '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return clean || null;
}
