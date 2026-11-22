import { speakWithNpc, penseAtNpc, victoryMonologue } from './dialogue.js';

const GREET_TURN_LABEL = '[Quester approaches and greets you.]';
const VALID_MODES = new Set(['visit', 'quest']);

/**
 * Tracks bounded NPC conversation history and recent visit events cleanly.
 * By default (`mode: 'visit'`), context persists for the stay on a single screen (`visit`)
 * and resets on room exit/re-entry; setting `mode: 'quest'` keeps context across visits.
 */
export class VisitSession {
  constructor({ maxMessages = 16, maxEvents = 6, mode = 'visit' } = {}) {
    if (!VALID_MODES.has(mode)) throw new RangeError(`Invalid session mode: ${mode}`);
    this.maxMessages = Math.max(2, maxMessages);
    this.maxEvents = Math.max(1, maxEvents);
    this._mode = mode;
    this.questNumber = null;
    this.visit = null;
    this.npcId = null;
    this.messages = [];
    this.events = [];
  }

  get mode() {
    return this._mode;
  }

  /**
   * Switch retention policy: `'visit'` resets on screen transitions; `'quest'` keeps across rooms.
   * @param {'visit'|'quest'} mode
   */
  setMode(mode) {
    if (!VALID_MODES.has(mode)) throw new RangeError(`Invalid session mode: ${mode}`);
    this._mode = mode;
    return this._mode;
  }

  /**
   * Synchronize active screen coordinates (`questNumber`, `visit`, `npcId`).
   * Clears buffered conversation when crossing an active boundary.
   * @param {object} [coords]
   */
  sync({ questNumber = 1, visit = 1, npcId = null } = {}) {
    let reason = null;
    if (this.npcId !== null && npcId !== this.npcId) reason = 'npc_changed';
    else if (this.questNumber !== null && questNumber !== this.questNumber) reason = 'quest_changed';
    else if (this._mode === 'visit' && this.visit !== null && visit !== this.visit) reason = 'left_screen';

    this.questNumber = questNumber;
    this.visit = visit;
    this.npcId = npcId;

    if (reason) {
      this.reset();
      return { reset: true, reason };
    }
    return { reset: false, reason: null };
  }

  /**
   * Clear buffered conversation turns and visit event notes while preserving active coordinates.
   */
  reset() {
    this.messages = [];
    this.events = [];
  }

  /**
   * Return bounded alternating `[{ role: 'user'|'assistant', content }]` history.
   */
  getHistory() {
    let slice = this.messages.slice(-this.maxMessages);
    if (slice.length > 0 && slice[0].role !== 'user') {
      slice = slice.slice(1);
    }
    return slice.map((m) => ({ role: m.role, content: m.content }));
  }

  /**
   * Record a brief in-world action from the current screen stay (e.g., BUY/SELL/OFFER)
   * without breaking alternating user/assistant chat turns.
   * @param {string} note
   */
  recordEvent(note) {
    const clean = String(note ?? '').trim();
    if (!clean) return;
    this.events.push(clean);
    if (this.events.length > this.maxEvents) {
      this.events = this.events.slice(-this.maxEvents);
    }
  }

  /**
   * Format visit event notes combined with any caller-supplied `extraDirectives`.
   * @param {string} [extraDirectives]
   */
  getExtraDirectives(extraDirectives = null) {
    const parts = [];
    if (this.events.length > 0) {
      parts.push(`Events earlier during this visit: ${this.events.join('; ')}.`);
    }
    if (extraDirectives) parts.push(String(extraDirectives).trim());
    return parts.length > 0 ? parts.join(' ') : null;
  }

  /**
   * Record a completed `SPEAK` turn as strictly alternating user -> assistant messages.
   * @param {string} userPrompt
   * @param {string} assistantReply
   */
  recordSpeak(userPrompt, assistantReply) {
    const reply = String(assistantReply ?? '').trim();
    if (!reply) return;
    const prompt = String(userPrompt ?? '').trim() || GREET_TURN_LABEL;
    this.messages.push(
      { role: 'user', content: prompt },
      { role: 'assistant', content: reply },
    );
    if (this.messages.length > this.maxMessages) {
      this.messages = this.getHistory();
    }
  }

  /**
   * Run `SPEAK` with session boundary tracking and automatic turn recording.
   * @param {object} npcNode
   * @param {object} [options]
   */
  async speak(npcNode, options = {}) {
    const {
      questNumber = this.questNumber ?? 1,
      visit = this.visit ?? 1,
      context = {},
      prompt = '',
      ...rest
    } = options;
    this.sync({ questNumber, visit, npcId: npcNode?.id ?? null });
    const extraDirectives = this.getExtraDirectives(context.extraDirectives);
    const result = await speakWithNpc(npcNode, {
      ...rest,
      prompt,
      history: this.getHistory(),
      context: {
        ...context,
        ...(extraDirectives ? { extraDirectives } : {}),
      },
    });
    if (!result.skippedLlm && !result.usedFallback && result.text) {
      this.recordSpeak(prompt, result.text);
    }
    return result;
  }

  /**
   * Run `PENSE` conditioned on the current visit's conversation context.
   * Keeps silent telepathy out of spoken turn history.
   * @param {object} npcNode
   * @param {object} [options]
   */
  async pense(npcNode, options = {}) {
    const {
      questNumber = this.questNumber ?? 1,
      visit = this.visit ?? 1,
      context = {},
      ...rest
    } = options;
    this.sync({ questNumber, visit, npcId: npcNode?.id ?? null });
    const extraDirectives = this.getExtraDirectives(context.extraDirectives);
    return penseAtNpc(npcNode, {
      ...rest,
      history: this.getHistory(),
      context: {
        ...context,
        ...(extraDirectives ? { extraDirectives } : {}),
      },
    });
  }

  /**
   * Run Raamo's closing rescue monologue conditioned on any prior conversation in his chamber.
   * @param {object} npcNode
   * @param {object} [options]
   */
  async victory(npcNode, options = {}) {
    const {
      questNumber = this.questNumber ?? 1,
      visit = this.visit ?? 1,
      victory = {},
      context = {},
      ...rest
    } = options;
    this.sync({ questNumber, visit, npcId: npcNode?.id ?? null });
    const extraDirectives = this.getExtraDirectives(context.extraDirectives);
    return victoryMonologue(npcNode, {
      ...rest,
      victory,
      history: this.getHistory(),
      context: {
        ...context,
        ...(extraDirectives ? { extraDirectives } : {}),
      },
    });
  }

  toJSON() {
    return {
      mode: this._mode,
      maxMessages: this.maxMessages,
      maxEvents: this.maxEvents,
      questNumber: this.questNumber,
      visit: this.visit,
      npcId: this.npcId,
      messages: this.getHistory(),
      events: [...this.events],
    };
  }

  static fromJSON(raw) {
    const obj = raw && typeof raw === 'object' ? raw : {};
    const mode = VALID_MODES.has(obj.mode) ? obj.mode : 'visit';
    const session = new VisitSession({
      maxMessages: Number.isInteger(obj.maxMessages) ? obj.maxMessages : 16,
      maxEvents: Number.isInteger(obj.maxEvents) ? obj.maxEvents : 6,
      mode,
    });
    session.questNumber = obj.questNumber ?? null;
    session.visit = obj.visit ?? null;
    session.npcId = obj.npcId ?? null;
    if (Array.isArray(obj.messages)) {
      session.messages = obj.messages
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        .slice(-session.maxMessages);
    }
    if (Array.isArray(obj.events)) {
      session.events = obj.events.filter((e) => typeof e === 'string' && e.trim()).slice(-session.maxEvents);
    }
    return session;
  }
}
