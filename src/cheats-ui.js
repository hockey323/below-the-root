/**
 * Separate docked / overlay browser UI for CHEATS.
 * Builds all DOM strictly with `createElement` / `textContent` (zero `innerHTML`).
 */

import {
  CHEAT_TOGGLES,
  CHEAT_RARE_ITEMS,
  CHEAT_SUPPLY_ITEMS,
  WARP_DESTINATIONS,
  anyCheatActive,
  loadCheatConfig,
  saveCheatConfig,
  enforceContinuousCheats,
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
} from './cheats.js';

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, val] of Object.entries(props)) {
    if (val === undefined || val === null) continue;
    if (key === 'className') node.className = val;
    else if (key === 'text') node.textContent = val;
    else if (key === 'dataset') Object.assign(node.dataset, val);
    else if (key.startsWith('on') && typeof val === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), val);
    } else if (typeof val === 'boolean') {
      if (val) node.setAttribute(key, '');
    } else {
      node.setAttribute(key, String(val));
    }
  }
  for (const child of children) {
    if (child == null || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

/**
 * Mount the separate `#cheats-panel` sidebar UI.
 * @param {object} opts
 */
export function setupCheatsUi({
  panel,
  toggleButton = null,
  data,
  getState,
  onMutate = () => {},
  onOpen = () => {},
  onLayoutChange = () => {},
  focusCanvas = () => {},
  storage = globalThis.localStorage,
}) {
  let config = loadCheatConfig(storage);
  let lastSyncKey = '';

  const SECTIONS_KEY = 'btr.cheats.sections.v1';
  let collapsedSections = {};
  try {
    const raw = storage?.getItem?.(SECTIONS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') collapsedSections = parsed;
    }
  } catch { /* ignore storage errors */ }

  function saveCollapsedSections() {
    try {
      storage?.setItem?.(SECTIONS_KEY, JSON.stringify(collapsedSections));
    } catch { /* ignore storage errors */ }
  }

  function makeSection(id, title, ...children) {
    const details = el(
      'details',
      { className: 'cheats-section', dataset: { section: id }, open: !collapsedSections[id] },
      el('summary', { className: 'cheats-section-title' }, el('span', { text: title })),
      el('div', { className: 'cheats-section-content' }, ...children),
    );
    details.addEventListener('toggle', () => {
      if (details.open) delete collapsedSections[id];
      else collapsedSections[id] = true;
      saveCollapsedSections();
    });
    return details;
  }

  panel.replaceChildren();
  panel.classList.add('cheats-shell');

  const titleEl = el('h2', { id: 'cheats-title', className: 'cheats-title', text: 'Cheats' });
  const roomBadgeEl = el('span', { className: 'cheats-room-badge', hidden: true });
  const metaEl = el('p', { className: 'cheats-meta', text: 'No active quest' });

  const resetAllBtn = el('button', {
    type: 'button',
    className: 'cheats-hdr-btn',
    text: 'Reset Off',
    title: 'Turn off all continuous cheats',
    onClick: () => {
      for (const { key } of CHEAT_TOGGLES) config[key] = false;
      config = saveCheatConfig(config, storage);
      const state = getState();
      if (state) Object.assign(state.cheats, config);
      syncTogglesFromConfig();
      syncToggleButton();
      sync(state, true);
      setStatus('All cheat toggles disabled.');
    },
  });

  const closeBtn = el('button', {
    type: 'button',
    className: 'cheats-hdr-btn cheats-close-btn',
    'aria-label': 'Close cheats panel',
    title: 'Close (Esc)',
    text: '×',
    onClick: () => close(),
  });

  const headerEl = el(
    'header',
    { className: 'cheats-header' },
    el(
      'div',
      { className: 'cheats-title-group' },
      el('div', { className: 'cheats-title-row' }, titleEl, roomBadgeEl),
      metaEl,
    ),
    el('div', { className: 'cheats-header-actions' }, resetAllBtn, closeBtn),
  );

  const statusEl = el('p', { className: 'cheats-status-line', role: 'status', 'aria-live': 'polite' });

  function setStatus(text, isError = false) {
    statusEl.textContent = text;
    statusEl.classList.toggle('is-error', isError);
  }

  function activeQuestState() {
    const state = getState();
    if (!state || !state.quest || state.demo) {
      setStatus('Start or continue a quest first.', true);
      return null;
    }
    return state;
  }

  function finishMutation(state, message, { roomChanged = false } = {}) {
    enforceContinuousCheats(state);
    onMutate({ state, roomChanged });
    sync(state, true);
    if (message) setStatus(message);
  }

  // --- Section: Continuous Toggles ---
  const toggleInputs = new Map();
  const togglesList = el(
    'div',
    { className: 'cheats-toggle-list' },
    ...CHEAT_TOGGLES.map(({ key, label }) => {
      const id = `cheat-${key}`;
      const input = el('input', {
        id,
        type: 'checkbox',
        onChange: () => {
          config[key] = input.checked;
          config = saveCheatConfig(config, storage);
          const state = getState();
          if (state) {
            state.cheats[key] = config[key];
            if (config[key]) state.cheated = true;
            enforceContinuousCheats(state);
            onMutate({ state, roomChanged: false });
            sync(state, true);
          }
          syncToggleButton();
          setStatus(`${label}: ${config[key] ? 'ON' : 'OFF'}`);
        },
      });
      input.checked = Boolean(config[key]);
      toggleInputs.set(key, input);
      return el('label', { className: 'cheats-check-row', for: id }, input, el('span', { text: label }));
    }),
  );

  // --- Section: Stats & Standing ---
  const kindarValEl = el('span', { className: 'cheats-step-val', text: '0' });
  const erdlingValEl = el('span', { className: 'cheats-step-val', text: '0' });

  const statsSection = makeSection(
    'stats',
    'Spirit, Stats & Standing',
    el(
      'div',
      { className: 'cheats-btn-row' },
      el('button', {
        type: 'button',
        className: 'cheats-btn',
        text: '-5 Spirit',
        onClick: () => {
          const s = activeQuestState();
          if (!s) return;
          const v = adjustSpiritLimit(s, -5);
          finishMutation(s, `Spirit Limit: ${v}`);
        },
      }),
      el('button', {
        type: 'button',
        className: 'cheats-btn cheats-btn-primary',
        text: '+5 Spirit',
        onClick: () => {
          const s = activeQuestState();
          if (!s) return;
          const v = adjustSpiritLimit(s, 5);
          finishMutation(s, `Spirit Limit: ${v}`);
        },
      }),
      el('button', {
        type: 'button',
        className: 'cheats-btn cheats-btn-primary',
        text: 'Max 35',
        onClick: () => {
          const s = activeQuestState();
          if (!s) return;
          const v = setMaxSpirit(s, 35);
          finishMutation(s, `Spirit maxed (${v}/${v})`);
        },
      }),
    ),
    el(
      'div',
      { className: 'cheats-btn-row' },
      el('button', {
        type: 'button',
        className: 'cheats-btn',
        text: 'Refill All',
        onClick: () => {
          const s = activeQuestState();
          if (!s) return;
          refillStats(s);
          finishMutation(s, 'Food, Rest & Spirit Energy refilled.');
        },
      }),
      el('button', {
        type: 'button',
        className: 'cheats-btn',
        text: '+5 Stamina',
        onClick: () => {
          const s = activeQuestState();
          if (!s) return;
          const v = applyStaminaBoost(s, 5);
          finishMutation(s, `Stamina boosted to ${v}`);
        },
      }),
    ),
    el(
      'div',
      { className: 'cheats-stepper-grid' },
      el(
        'div',
        { className: 'cheats-stepper' },
        el('span', { className: 'cheats-step-label', text: 'Kindar' }),
        el('button', {
          type: 'button',
          className: 'cheats-btn cheats-btn-step',
          'aria-label': 'Decrease Kindar standing',
          text: '−',
          onClick: () => {
            const s = activeQuestState();
            if (!s) return;
            const v = setStanding(s, 'standingKindar', s.player.standingKindar - 1);
            finishMutation(s, `Kindar standing: ${v}`);
          },
        }),
        kindarValEl,
        el('button', {
          type: 'button',
          className: 'cheats-btn cheats-btn-step',
          'aria-label': 'Increase Kindar standing',
          text: '+',
          onClick: () => {
            const s = activeQuestState();
            if (!s) return;
            const v = setStanding(s, 'standingKindar', s.player.standingKindar + 1);
            finishMutation(s, `Kindar standing: ${v}`);
          },
        }),
      ),
      el(
        'div',
        { className: 'cheats-stepper' },
        el('span', { className: 'cheats-step-label', text: 'Erdling' }),
        el('button', {
          type: 'button',
          className: 'cheats-btn cheats-btn-step',
          'aria-label': 'Decrease Erdling standing',
          text: '−',
          onClick: () => {
            const s = activeQuestState();
            if (!s) return;
            const v = setStanding(s, 'standingErdling', s.player.standingErdling - 1);
            finishMutation(s, `Erdling standing: ${v}`);
          },
        }),
        erdlingValEl,
        el('button', {
          type: 'button',
          className: 'cheats-btn cheats-btn-step',
          'aria-label': 'Increase Erdling standing',
          text: '+',
          onClick: () => {
            const s = activeQuestState();
            if (!s) return;
            const v = setStanding(s, 'standingErdling', s.player.standingErdling + 1);
            finishMutation(s, `Erdling standing: ${v}`);
          },
        }),
      ),
    ),
  );

  // --- Section: Rare & Supply Items ---
  function makeItemButton({ cls, label, count = 1 }) {
    return el('button', {
      type: 'button',
      className: 'cheats-btn',
      text: label,
      onClick: () => {
        const s = activeQuestState();
        if (!s) return;
        const res = grantItem(s, cls, count);
        if (!res.ok) {
          setStatus(res.reason, true);
          return;
        }
        const msg = res.alreadyCarried
          ? `Already carrying ${res.item.name}.`
          : count > 1
            ? `Added ${res.count} token${res.count === 1 ? '' : 's'}.`
            : `Added ${res.item.name}.`;
        finishMutation(s, msg);
      },
    });
  }

  const rareItemsSection = makeSection(
    'rare',
    'Rare & Unique Items',
    el('div', { className: 'cheats-btn-grid' }, ...CHEAT_RARE_ITEMS.map(makeItemButton)),
  );

  const supplyItemsSection = makeSection(
    'supplies',
    'Gear & Supplies',
    el(
      'div',
      { className: 'cheats-btn-grid' },
      ...CHEAT_SUPPLY_ITEMS.map(makeItemButton),
      el('button', {
        type: 'button',
        className: 'cheats-btn cheats-btn-warn',
        text: 'Clear Carried',
        onClick: () => {
          const s = activeQuestState();
          if (!s) return;
          const n = clearCarried(s);
          finishMutation(s, n ? `Cleared ${n} carried item${n === 1 ? '' : 's'}.` : 'Inventory already empty.');
        },
      }),
    ),
  );

  // --- Section: AI & World Testing ---
  const timeNames = data?.quest?.clock?.time_of_day_names || [
    'EARLY MORNING', 'LATE MORNING', 'EARLY AFTERNOON', 'LATE AFTERNOON',
    'EARLY EVENING', 'LATE EVENING', 'MIDNIGHT', 'LATE NIGHT',
  ];
  const timeSelect = el(
    'select',
    { id: 'cheats-time-select', className: 'cheats-control', 'aria-label': 'Time of day' },
    ...timeNames.map((name, idx) => el('option', { value: String(idx), text: name })),
  );
  timeSelect.addEventListener('change', () => {
    const s = activeQuestState();
    if (!s) return;
    const h = setTimeOfDay(s, Number(timeSelect.value));
    finishMutation(s, `Time set to ${timeNames[h]}.`);
  });

  const warpSelect = el(
    'select',
    { id: 'cheats-warp-select', className: 'cheats-control', 'aria-label': 'Named NPC or room preset' },
    el('option', { value: '', text: 'Select NPC / room…' }),
    ...WARP_DESTINATIONS.map((d) => el('option', { value: d.code, text: d.label })),
  );
  const warpCodeInput = el('input', {
    id: 'cheats-warp-code',
    type: 'text',
    className: 'cheats-control cheats-code-input',
    maxlength: '4',
    placeholder: 'Code',
    autocomplete: 'off',
    spellcheck: 'false',
    'aria-label': 'Room code or number',
  });
  warpSelect.addEventListener('change', () => {
    if (warpSelect.value) warpCodeInput.value = warpSelect.value;
  });

  function handleWarpSubmit(e) {
    e.preventDefault();
    const s = activeQuestState();
    if (!s) return;
    const target = warpCodeInput.value.trim() || warpSelect.value;
    const res = warpToRoom(s, target);
    if (!res.ok) {
      setStatus(res.reason, true);
      return;
    }
    finishMutation(s, `Kiniported to room ${res.room.code}.`, { roomChanged: true });
  }

  const warpForm = el(
    'form',
    { className: 'cheats-warp-form', onSubmit: handleWarpSubmit },
    warpSelect,
    el(
      'div',
      { className: 'cheats-inline-row' },
      warpCodeInput,
      el('button', { type: 'submit', className: 'cheats-btn cheats-btn-primary', text: 'Kiniport' }),
    ),
  );

  const worldSection = makeSection(
    'world',
    'AI & World Testing',
    el(
      'div',
      { className: 'cheats-btn-row' },
      el('button', {
        type: 'button',
        className: 'cheats-btn',
        text: 'Reset Room NPC',
        onClick: () => {
          const s = activeQuestState();
          if (!s) return;
          const hasNpc = resetCurrentNpc(s);
          finishMutation(
            s,
            hasNpc ? 'Room NPC reset and active.' : 'Room offer/door flags cleared.',
          );
        },
      }),
    ),
    el(
      'div',
      { className: 'cheats-field' },
      el('label', { for: 'cheats-time-select', text: 'Time of Day' }),
      timeSelect,
    ),
    el(
      'div',
      { className: 'cheats-field' },
      el('label', { for: 'cheats-warp-select', text: 'Room / NPC Teleport' }),
      warpForm,
    ),
  );

  const togglesSection = makeSection('toggles', 'Protections & Modes', togglesList);

  const bodyEl = el(
    'div',
    { className: 'cheats-body' },
    togglesSection,
    statsSection,
    rareItemsSection,
    supplyItemsSection,
    worldSection,
  );

  const footerEl = el('footer', { className: 'cheats-footer' }, statusEl);
  panel.append(headerEl, bodyEl, footerEl);

  function syncTogglesFromConfig() {
    for (const [key, input] of toggleInputs.entries()) {
      input.checked = Boolean(config[key]);
    }
    resetAllBtn.disabled = !anyCheatActive(config);
  }

  function sync(state, force = false) {
    const p = state?.player;
    const active = Boolean(state && state.quest && !state.demo);
    const key = active
      ? `${state.room?.code}:${p.stamina}:${p.food}/${p.foodCap}:${p.rest}/${p.restCap}:${p.spiritEnergy}/${p.spiritLimit}:${p.standingKindar}:${p.standingErdling}:${state.clock?.hour}:${anyCheatActive(config)}`
      : `inactive:${anyCheatActive(config)}`;
    if (!force && key === lastSyncKey) return;
    lastSyncKey = key;

    syncTogglesFromConfig();

    if (!active) {
      roomBadgeEl.hidden = true;
      metaEl.textContent = 'No active quest';
      kindarValEl.textContent = '0';
      erdlingValEl.textContent = '0';
      return;
    }

    if (state.room?.code) {
      roomBadgeEl.textContent = state.room.code;
      roomBadgeEl.hidden = false;
    } else {
      roomBadgeEl.hidden = true;
    }
    metaEl.textContent = `ST:${p.stamina} F:${p.food}/${p.foodCap} R:${p.rest}/${p.restCap} SP:${p.spiritEnergy}/${p.spiritLimit}`;
    kindarValEl.textContent = String(p.standingKindar ?? 0);
    erdlingValEl.textContent = String(p.standingErdling ?? 0);
    if (state.clock && Number.isInteger(state.clock.hour)) {
      timeSelect.value = String(state.clock.hour);
    }
  }

  function syncToggleButton() {
    if (!toggleButton) return;
    toggleButton.setAttribute('aria-expanded', String(!panel.hidden));
    toggleButton.dataset.cheatsState = anyCheatActive(config) ? 'on' : 'off';
  }

  function applyConfigToState(state) {
    if (!state) return;
    state.cheats = { ...config };
    if (anyCheatActive(config) && state.quest && !state.demo) {
      state.cheated = true;
      enforceContinuousCheats(state);
    }
    syncToggleButton();
    sync(state, true);
  }

  function open() {
    onOpen();
    const wasHidden = panel.hidden;
    if (wasHidden) {
      panel.hidden = false;
      onLayoutChange();
    }
    syncToggleButton();
    sync(getState(), true);
  }

  function close() {
    if (panel.hidden) return;
    const hadFocus = panel.contains(document.activeElement) || document.activeElement === toggleButton;
    panel.hidden = true;
    syncToggleButton();
    onLayoutChange();
    if (hadFocus) focusCanvas();
  }

  function toggle() {
    if (panel.hidden) open();
    else close();
  }

  if (toggleButton) {
    toggleButton.addEventListener('click', toggle);
  }

  for (const type of ['keydown', 'keyup']) {
    panel.addEventListener(type, (e) => {
      if (type === 'keydown' && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
        return;
      }
      e.stopPropagation();
    });
  }

  addEventListener(
    'keydown',
    (e) => {
      if (panel.hidden || e.key !== 'Escape') return;
      const isOverlay = !document.documentElement.classList.contains('llm-docked');
      if (!isOverlay && !panel.contains(document.activeElement)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
    },
    true,
  );

  syncToggleButton();
  sync(getState(), true);

  return {
    get isOpen() {
      return !panel.hidden;
    },
    get isEditingText() {
      if (panel.hidden) return false;
      const active = document.activeElement;
      return Boolean(active && panel.contains(active) && (active.tagName === 'INPUT' || active.tagName === 'SELECT'));
    },
    open,
    close,
    toggle,
    sync,
    applyConfigToState,
    handleEvents(state) {
      if (!state || state.demo || !Array.isArray(state.events)) return;
      for (const ev of state.events) {
        if (!ev?.cheats) continue;
        if (ev.cheats.action === 'open') open();
        else toggle();
      }
    },
  };
}
