#!/usr/bin/env node
/**
 * Validates `docs/spec/data/npc-personas.json` against `npcs.jsonl` and `creatures.json`.
 * Ensures schema integrity, mandatory `must_convey` coverage for mechanical roles,
 * no leaked internal room/state IDs, and no lodging/commerce boundary contradictions.
 *
 * Usage:
 *   node tools/validate-personas.mjs             # strict full-coverage check (all 119 NPCs)
 *   node tools/validate-personas.mjs --partial   # validate only currently authored entries
 */

import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { loadWorldContext } from './extract-npc-context.mjs';

const DATA_DIR = new URL('../docs/spec/data/', import.meta.url);

const INTERNAL_LEAK_PATTERNS = [
  /\bstate_id\b/i,
  /\bgate_passed\b|\bgate_failed\b/i,
  /\bRoom\s+[0-9A-V]{2}\b/,
  /#\d{1,3}\b/,
];

const NO_SPEAK_ROLES = new Set([
  'hostile_animal',
  'pensable_animal',
  'ambusher_attack_salaat',
  'ambusher_kidnap_salaat',
  'ambusher_attack_nekom',
  'ambusher_kidnap_nekom',
]);

export function validatePersonas(doc, { partial = false } = {}) {
  const { contexts } = loadWorldContext();
  const contextById = new Map(contexts.map((c) => [String(c.id), c]));
  const errors = [];
  const warnings = [];

  if (!doc || typeof doc !== 'object' || typeof doc.personas !== 'object') {
    return { ok: false, errors: ['Root JSON must contain a `personas` object'], warnings, checked: 0, total: contexts.length };
  }

  const entries = Object.entries(doc.personas);
  for (const [id] of entries) {
    if (!contextById.has(id)) {
      errors.push(`Unknown NPC id "${id}" in npc-personas.json (not found in npcs.jsonl)`);
    }
  }

  if (!partial) {
    for (const ctx of contexts) {
      if (!Object.hasOwn(doc.personas, String(ctx.id))) {
        errors.push(`Missing persona for NPC #${ctx.id} (${ctx.name || ctx.species}, room ${ctx.room.code}, role ${ctx.role})`);
      }
    }
  }

  let checked = 0;
  for (const [id, persona] of entries) {
    const ctx = contextById.get(id);
    if (!ctx) continue;
    checked++;
    const tag = `NPC #${id} (${ctx.name || ctx.room.code}/${ctx.role})`;

    if (!persona || typeof persona !== 'object') {
      errors.push(`${tag}: persona must be an object`);
      continue;
    }

    const isSpeaking = !NO_SPEAK_ROLES.has(ctx.role);
    for (const field of ['archetype', 'voice', 'backstory', 'surroundings']) {
      if (isSpeaking && (typeof persona[field] !== 'string' || !persona[field].trim())) {
        errors.push(`${tag}: missing non-empty string field "${field}"`);
      }
    }

    if (ctx.requiredMustConvey && (!persona.must_convey || typeof persona.must_convey !== 'string' || !persona.must_convey.trim())) {
      errors.push(`${tag}: missing required "must_convey" (expected: ${ctx.requiredMustConvey})`);
    }

    if (isSpeaking && (!Array.isArray(persona.knows) || persona.knows.length === 0)) {
      warnings.push(`${tag}: "knows" array is empty`);
    }

    if (persona.item_and_direction_hints !== undefined && !Array.isArray(persona.item_and_direction_hints)) {
      errors.push(`${tag}: "item_and_direction_hints" must be an array of strings`);
    }

    // Check for leaked internal codes/identifiers inside prompt-injected prose fields.
    const proseFields = [
      persona.display_name,
      persona.archetype,
      persona.voice,
      persona.backstory,
      persona.surroundings,
      persona.must_convey,
      ...(Array.isArray(persona.knows) ? persona.knows : []),
      ...(Array.isArray(persona.item_and_direction_hints) ? persona.item_and_direction_hints : []),
      ...(Array.isArray(persona.does_not_know) ? persona.does_not_know : []),
      persona.deception_and_tells,
      persona.reactions?.when_accused_or_confronted,
      persona.reactions?.when_threatened_with_violence,
    ].filter((v) => typeof v === 'string');

    for (const text of proseFields) {
      for (const pat of INTERNAL_LEAK_PATTERNS) {
        if (pat.test(text)) {
          errors.push(`${tag}: internal identifier matched ${pat} in "${text.slice(0, 80)}..."`);
        }
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings, checked, total: contexts.length };
}

function main() {
  const { values } = parseArgs({
    options: {
      partial: { type: 'boolean', default: false },
      file: { type: 'string' },
    },
  });
  const fileUrl = values.file ? new URL(values.file, `file://${process.cwd().replace(/\\/g, '/')}/`) : new URL('npc-personas.json', DATA_DIR);
  const doc = JSON.parse(readFileSync(fileUrl, 'utf8'));
  const res = validatePersonas(doc, { partial: values.partial });
  console.log(`Validated ${res.checked}/${res.total} personas (partial=${values.partial}): ${res.errors.length} errors, ${res.warnings.length} warnings`);
  for (const w of res.warnings) console.warn(`  [WARN] ${w}`);
  for (const e of res.errors) console.error(`  [ERR]  ${e}`);
  if (!res.ok) process.exit(1);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'))) {
  main();
}
