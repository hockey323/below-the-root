/**
 * Docked / overlay browser UI for AI-driven `SPEAK`, `PENSE`, and BYOK provider settings.
 *
 * Security invariants:
 * - Renders ALL dynamic text (LLM output, NPC titles, model slugs, errors, user prompts)
 *   strictly via `textContent` / `createElement` — never `innerHTML`.
 * - Never prints or stores raw API keys in DOM text, console logs, or save files.
 * - Enforces `assertSafeBaseUrl()` before any remote fetch.
 */

import { PROVIDER_PRESETS, assertSafeBaseUrl, listModels } from './provider.js';
import {
  loadLlmSettings,
  loadLlmConfig,
  saveLlmConfig,
  clearLlmKey,
  maskApiKey,
  keyForPreset,
  keySourceForPreset,
  profileFromConfig,
  isProfileReady,
} from './config.js';
import { buildNpcNode, displayTitleFor, buildTurnContext } from './npc-data.js';
import { canSpeak, getCanonDialog, CANON_VICTORY_MONOLOGUE } from './prompt.js';
import { VisitSession } from './session.js';
import { normalizeModelList, filterModels } from './model-picker.js';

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

function shortModelLabel(model) {
  const clean = String(model ?? '').trim();
  if (!clean) return 'no model';
  const slash = clean.lastIndexOf('/');
  const tail = slash >= 0 ? clean.slice(slash + 1) : clean;
  return tail.length > 26 ? `${tail.slice(0, 25)}…` : tail;
}

function logFallbackDiagnostic(kind, profile, res) {
  console.warn('[BTR LLM]', {
    kind,
    provider: profile?.id ?? null,
    model: res?.model || profile?.model || null,
    finishReason: res?.finishReason ?? null,
    error: res?.error ?? null,
    reasoningChars: res?.reasoning?.length ?? 0,
    usage: res?.usage ?? null,
  });
}

/**
 * Determine whether saving the AI settings form should keep/enable AI Personas.
 * Clicking Save / Save & Play enables AI unless the user explicitly unchecked
 * "Enable AI Personas" during this settings visit.
 * @param {{ checked: boolean, userTouchedEnabled: boolean }} state
 */
export function resolveSettingsEnabled({ checked, userTouchedEnabled }) {
  return Boolean(checked) || !userTouchedEnabled;
}

/**
 * Mount the AI Dialogue Chronicle and Settings UI into `#llm-panel` and `#llm-toggle`.
 * @param {object} opts
 */
export function setupLlmUi({
  panel,
  toggleButton,
  data,
  personas = {},
  getState,
  focusCanvas = () => {},
  handoffKey = null,
  onOpen = () => {},
  onLayoutChange = () => {},
  storages = {},
  fetchFn = globalThis.fetch,
}) {
  let config = loadLlmSettings(storages);
  const visitSession = new VisitSession({ mode: config.contextMode });

  let configHydrated = false;
  let activeView = 'chat';
  let activeNpc = null;
  let activeDef = null;
  let activeGatePassed = true;
  let activeOutcome = null;
  let victoryActive = false;
  let lastNpcId = null;
  let activeAbort = null;
  let modelsAbort = null;
  let loadedModels = [];
  let comboOpen = false;
  let comboShowAll = false;
  let comboItems = [];
  let comboActiveIndex = -1;
  let pointerInComboList = false;
  let requestSeq = 0;
  let busy = false;
  let enabledTouched = false;
  let keyEditMode = false;
  let savingSettings = false;

  // --- Build Panel DOM (zero innerHTML) ---
  panel.replaceChildren();
  panel.classList.add('llm-shell');

  const titleEl = el('h2', { id: 'llm-title', className: 'llm-title', text: 'AI Personas' });
  const roomBadgeEl = el('span', { className: 'llm-room-badge', hidden: true });
  const metaEl = el('p', { className: 'llm-meta' });

  const resetBtn = el('button', {
    type: 'button',
    className: 'llm-hdr-btn',
    text: 'Reset',
    title: 'Clear conversation context for this character',
    hidden: true,
    onClick: () => handleResetSession(),
  });
  const settingsBtn = el('button', {
    type: 'button',
    className: 'llm-hdr-btn',
    text: 'Settings',
    title: 'Configure AI provider and API key',
    onClick: () => {
      if (activeView === 'settings') setView('chat');
      else setView('settings');
    },
  });
  const closeBtn = el('button', {
    type: 'button',
    className: 'llm-hdr-btn llm-close-btn',
    'aria-label': 'Close AI panel',
    title: 'Close (Esc)',
    text: '×',
    onClick: () => close(),
  });

  const headerEl = el(
    'header',
    { className: 'llm-header' },
    el(
      'div',
      { className: 'llm-title-group' },
      el('div', { className: 'llm-title-row' }, titleEl, roomBadgeEl),
      metaEl,
    ),
    el('div', { className: 'llm-header-actions' }, resetBtn, settingsBtn, closeBtn),
  );

  // --- Chat / Chronicle View ---
  const feedEl = el('div', {
    className: 'llm-feed',
    role: 'log',
    'aria-live': 'polite',
    'aria-relevant': 'additions text',
  });
  const promptInput = el('input', {
    type: 'text',
    className: 'llm-input',
    maxlength: '400',
    autocomplete: 'off',
    spellcheck: 'true',
    placeholder: 'Speak in character…',
    'aria-label': 'Speak to character',
  });
  const sendBtn = el('button', {
    type: 'submit',
    className: 'llm-btn llm-btn-primary',
    text: 'Send',
  });
  const stopBtn = el('button', {
    type: 'button',
    className: 'llm-btn llm-btn-warn',
    text: 'Stop',
    hidden: true,
    onClick: () => {
      abortActive();
      setBusy(false);
    },
  });
  const composerForm = el(
    'form',
    {
      className: 'llm-composer',
      hidden: true,
      onSubmit: (e) => {
        e.preventDefault();
        handleFollowUpSubmit();
      },
    },
    promptInput,
    sendBtn,
    stopBtn,
  );
  const chatViewEl = el('div', { className: 'llm-view llm-chat' }, feedEl, composerForm);

  // --- Settings View ---
  const enabledInput = el('input', {
    id: 'llm-enabled',
    type: 'checkbox',
    onChange: () => {
      enabledTouched = true;
    },
  });
  const presetSelect = el(
    'select',
    {
      id: 'llm-preset',
      className: 'llm-field-control',
      onChange: () => {
        keyEditMode = false;
        apiKeyInput.value = '';
        syncPresetPlaceholders(true);
        autoEnableOnEdit();
      },
    },
    ...Object.values(PROVIDER_PRESETS).map((p) => el('option', { value: p.id, text: p.label })),
  );
  const baseUrlInput = el('input', {
    id: 'llm-base-url',
    type: 'url',
    className: 'llm-field-control',
    autocomplete: 'off',
    spellcheck: 'false',
    onInput: () => {
      if (baseUrlInput.value.trim()) autoEnableOnEdit();
    },
  });
  const comboListId = 'llm-model-listbox';
  const comboListEl = el('div', {
    id: comboListId,
    className: 'llm-combo-list',
    role: 'listbox',
    'aria-label': 'Loaded models',
    hidden: true,
    onMousedown: (e) => {
      const opt = e.target?.closest?.('.llm-combo-option');
      if (opt && e.button === 0) {
        e.preventDefault();
        const idx = Number(opt.dataset.index);
        if (Number.isInteger(idx)) selectComboIndex(idx);
        return;
      }
      pointerInComboList = true;
    },
    onClick: () => {
      pointerInComboList = false;
      if (comboOpen) modelInput.focus({ preventScroll: true });
    },
  });
  const modelInput = el('input', {
    id: 'llm-model',
    type: 'text',
    role: 'combobox',
    'aria-autocomplete': 'list',
    'aria-expanded': 'false',
    'aria-controls': comboListId,
    className: 'llm-field-control',
    autocomplete: 'off',
    spellcheck: 'false',
    onFocus: () => {
      if (!comboOpen && loadedModels.length > 0) {
        openCombo({ showAll: isExactLoadedModel(modelInput.value) });
      }
    },
    onClick: () => {
      if (!comboOpen && loadedModels.length > 0) {
        openCombo({ showAll: isExactLoadedModel(modelInput.value) });
      }
    },
    onInput: () => {
      if (modelInput.value.trim()) autoEnableOnEdit();
      if (loadedModels.length > 0) openCombo({ showAll: false });
    },
    onBlur: () => {
      if (pointerInComboList) return;
      closeCombo();
    },
    onKeydown: (e) => {
      if (loadedModels.length === 0) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        if (!comboOpen) {
          openCombo({ showAll: isExactLoadedModel(modelInput.value) });
          if (comboItems.length > 0 && comboActiveIndex < 0) setComboActiveIndex(0);
        } else {
          stepComboIndex(1);
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        if (!comboOpen) {
          openCombo({ showAll: isExactLoadedModel(modelInput.value) });
          if (comboItems.length > 0 && comboActiveIndex < 0) {
            setComboActiveIndex(comboItems.length - 1);
          }
        } else {
          stepComboIndex(-1);
        }
      } else if (e.key === 'Enter') {
        if (comboOpen && comboActiveIndex >= 0 && comboItems[comboActiveIndex]) {
          e.preventDefault();
          e.stopPropagation();
          selectComboIndex(comboActiveIndex);
        }
      } else if (e.key === 'Escape') {
        if (comboOpen) {
          e.preventDefault();
          e.stopPropagation();
          closeCombo();
        }
      } else if (e.key === 'Tab') {
        closeCombo();
      }
    },
  });
  const comboToggleBtn = el('button', {
    type: 'button',
    className: 'llm-combo-toggle',
    text: '▾',
    title: 'Browse loaded models',
    'aria-label': 'Browse loaded models',
    'aria-expanded': 'false',
    'aria-controls': comboListId,
    tabindex: '-1',
    disabled: true,
    onMousedown: (e) => {
      e.preventDefault();
    },
    onClick: () => {
      if (comboOpen) {
        closeCombo();
      } else if (loadedModels.length > 0) {
        modelInput.focus({ preventScroll: true });
        openCombo({ showAll: true });
      }
    },
  });
  const loadModelsBtn = el('button', {
    type: 'button',
    className: 'llm-btn',
    text: 'Load Models',
    onClick: () => handleLoadModels(),
  });
  const comboEl = el(
    'div',
    { className: 'llm-combobox' },
    el(
      'div',
      { className: 'llm-inline-row' },
      el('div', { className: 'llm-combo-input-wrap' }, modelInput, comboToggleBtn),
      loadModelsBtn,
    ),
    comboListEl,
  );
  const apiKeyInput = el('input', {
    id: 'llm-api-key',
    type: 'password',
    className: 'llm-field-control',
    autocomplete: 'new-password',
    spellcheck: 'false',
    placeholder: 'Paste API key',
    onInput: () => {
      if (apiKeyInput.value.trim()) autoEnableOnEdit();
    },
  });
  const cancelKeyEditBtn = el('button', {
    type: 'button',
    className: 'llm-btn',
    text: 'Cancel',
    hidden: true,
    onClick: () => {
      keyEditMode = false;
      apiKeyInput.value = '';
      renderKeyStatus();
    },
  });
  const keyInputRowEl = el('div', { className: 'llm-inline-row' }, apiKeyInput, cancelKeyEditBtn);
  const keySavedSummaryEl = el('p', { className: 'llm-key-summary' });
  const changeKeyBtn = el('button', {
    type: 'button',
    className: 'llm-btn',
    text: 'Change key',
    onClick: () => {
      keyEditMode = true;
      apiKeyInput.value = '';
      renderKeyStatus();
      apiKeyInput.focus({ preventScroll: true });
    },
  });
  const forgetKeyBtn = el('button', {
    type: 'button',
    className: 'llm-btn',
    text: 'Forget key',
    onClick: () => handleForgetKey(),
  });
  const keySavedCardEl = el(
    'div',
    { className: 'llm-key-saved', hidden: true },
    keySavedSummaryEl,
    el('div', { className: 'llm-inline-row' }, changeKeyBtn, forgetKeyBtn),
  );
  const keyStatusEl = el('p', { className: 'llm-hint' });
  const rememberKeyInput = el('input', {
    id: 'llm-remember-key',
    type: 'checkbox',
    onChange: () => {
      if (rememberKeyInput.checked) autoEnableOnEdit();
    },
  });
  const contextSelect = el(
    'select',
    {
      id: 'llm-context-mode',
      className: 'llm-field-control',
      onChange: () => autoEnableOnEdit(),
    },
    el('option', { value: 'visit', text: 'Reset on leaving room (Default)' }),
    el('option', { value: 'quest', text: 'Keep across rooms (Same NPC)' }),
  );
  const settingsStatusEl = el('p', {
    className: 'llm-status-line',
    role: 'status',
    'aria-live': 'polite',
  });
  const saveBtn = el('button', {
    type: 'submit',
    className: 'llm-btn llm-btn-primary',
    text: 'Save',
  });
  const backBtn = el('button', {
    type: 'button',
    className: 'llm-btn',
    text: 'Back',
    onClick: () => setView('chat'),
  });

  const settingsForm = el(
    'form',
    {
      className: 'llm-settings-form',
      onSubmit: (e) => {
        e.preventDefault();
        handleSaveSettings();
      },
    },
    el(
      'label',
      { className: 'llm-check-row', for: 'llm-enabled' },
      enabledInput,
      el('span', { text: 'Enable AI Personas (SPEAK & PENSE)' }),
    ),
    el(
      'div',
      { className: 'llm-field' },
      el('label', { for: 'llm-preset', text: 'Provider' }),
      presetSelect,
    ),
    el(
      'div',
      { className: 'llm-field' },
      el('label', { for: 'llm-base-url', text: 'Base URL (leave blank for preset default)' }),
      baseUrlInput,
    ),
    el(
      'div',
      { className: 'llm-field' },
      el('label', { for: 'llm-model', text: 'Model' }),
      comboEl,
    ),
    el(
      'div',
      { className: 'llm-field' },
      el('label', { for: 'llm-api-key', text: 'API Key (encrypted, never in game saves)' }),
      keySavedCardEl,
      keyInputRowEl,
      keyStatusEl,
    ),
    el(
      'label',
      { className: 'llm-check-row', for: 'llm-remember-key' },
      rememberKeyInput,
      el('span', { text: 'Keep encrypted key in browser (localStorage)' }),
    ),
    el('p', {
      className: 'llm-security-note',
      text: 'API keys are stored encrypted (AES-GCM) in localStorage using a non-extractable browser key and never written to game saves. For OpenRouter, still use a spend-capped key (e.g. $2–$5). Remote endpoints require HTTPS.',
    }),
    el(
      'div',
      { className: 'llm-field' },
      el('label', { for: 'llm-context-mode', text: 'Conversation memory' }),
      contextSelect,
    ),
    el('div', { className: 'llm-form-actions' }, saveBtn, backBtn),
    settingsStatusEl,
  );
  const settingsViewEl = el('div', { className: 'llm-view llm-settings', hidden: true }, settingsForm);

  panel.append(headerEl, chatViewEl, settingsViewEl);

  // --- Helpers ---
  function scrollFeedToBottom() {
    feedEl.scrollTop = feedEl.scrollHeight;
  }

  function setBusy(nextBusy) {
    busy = nextBusy;
    sendBtn.hidden = nextBusy;
    stopBtn.hidden = !nextBusy;
  }

  function abortActive() {
    requestSeq += 1;
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
  }

  function abortModels() {
    if (modelsAbort) {
      modelsAbort.abort();
      modelsAbort = null;
    }
  }

  function isExactLoadedModel(value) {
    const clean = String(value ?? '').trim();
    return Boolean(clean && loadedModels.some((m) => m.id === clean));
  }

  function clearLoadedModels() {
    loadedModels = [];
    comboToggleBtn.disabled = true;
    closeCombo();
  }

  function setComboActiveIndex(nextIndex) {
    const prevEl = comboActiveIndex >= 0
      ? comboListEl.querySelector(`.llm-combo-option[data-index="${comboActiveIndex}"]`)
      : null;
    if (prevEl) {
      prevEl.classList.remove('is-active');
      prevEl.setAttribute('aria-selected', 'false');
    }
    comboActiveIndex = nextIndex >= 0 && nextIndex < comboItems.length ? nextIndex : -1;
    if (comboActiveIndex >= 0) {
      const nextEl = comboListEl.querySelector(`.llm-combo-option[data-index="${comboActiveIndex}"]`);
      if (nextEl) {
        nextEl.classList.add('is-active');
        nextEl.setAttribute('aria-selected', 'true');
        modelInput.setAttribute('aria-activedescendant', nextEl.id);
        nextEl.scrollIntoView({ block: 'nearest' });
        return;
      }
    }
    modelInput.removeAttribute('aria-activedescendant');
  }

  function renderComboList() {
    const rawQuery = comboShowAll ? '' : modelInput.value;
    const limit = rawQuery.trim() ? 80 : 500;
    const { items, totalMatches } = filterModels(loadedModels, rawQuery, { limit });
    comboItems = items;

    const currentId = modelInput.value.trim();
    let initialActive = items.findIndex((m) => m.id === currentId);
    if (initialActive < 0 && !comboShowAll && items.length > 0 && rawQuery.trim()) {
      initialActive = 0;
    }
    comboActiveIndex = initialActive;

    const metaText = items.length === 0
      ? `No loaded models match "${rawQuery.trim()}"`
      : totalMatches > items.length
        ? `Showing ${items.length} of ${totalMatches} matches — keep typing`
        : rawQuery.trim()
          ? `${totalMatches} match${totalMatches === 1 ? '' : 'es'} of ${loadedModels.length}`
          : `${loadedModels.length} model${loadedModels.length === 1 ? '' : 's'} — type to filter`;

    const nodes = [
      el('div', { className: 'llm-combo-meta', role: 'presentation', text: metaText }),
    ];

    items.forEach((entry, idx) => {
      const hasSubName = entry.name && entry.name !== entry.id;
      const subParts = [];
      if (hasSubName) subParts.push(el('span', { className: 'llm-combo-name', text: entry.name }));
      if (entry.contextLabel) subParts.push(el('span', { className: 'llm-combo-ctx', text: entry.contextLabel }));
      if (entry.pricingLabel) {
        subParts.push(el('span', {
          className: entry.pricingLabel === 'FREE' ? 'llm-combo-free' : 'llm-combo-price',
          text: entry.pricingLabel,
        }));
      }
      const isSelected = idx === comboActiveIndex;
      nodes.push(
        el(
          'div',
          {
            id: `llm-model-opt-${idx}`,
            className: isSelected ? 'llm-combo-option is-active' : 'llm-combo-option',
            role: 'option',
            'aria-selected': isSelected ? 'true' : 'false',
            dataset: { index: String(idx) },
          },
          el('span', { className: 'llm-combo-id', text: entry.id }),
          subParts.length > 0 ? el('span', { className: 'llm-combo-sub' }, ...subParts) : null,
        ),
      );
    });

    comboListEl.replaceChildren(...nodes);
    if (comboActiveIndex >= 0) {
      const activeId = `llm-model-opt-${comboActiveIndex}`;
      modelInput.setAttribute('aria-activedescendant', activeId);
      comboListEl.querySelector(`#${activeId}`)?.scrollIntoView({ block: 'nearest' });
    } else {
      modelInput.removeAttribute('aria-activedescendant');
    }
  }

  function openCombo({ showAll = false } = {}) {
    if (loadedModels.length === 0) return;
    comboShowAll = showAll;
    comboOpen = true;
    comboListEl.hidden = false;
    modelInput.setAttribute('aria-expanded', 'true');
    comboToggleBtn.setAttribute('aria-expanded', 'true');
    renderComboList();
  }

  function closeCombo() {
    comboOpen = false;
    comboShowAll = false;
    comboItems = [];
    comboActiveIndex = -1;
    pointerInComboList = false;
    comboListEl.hidden = true;
    comboListEl.replaceChildren();
    modelInput.setAttribute('aria-expanded', 'false');
    comboToggleBtn.setAttribute('aria-expanded', 'false');
    modelInput.removeAttribute('aria-activedescendant');
  }

  function stepComboIndex(delta) {
    if (comboItems.length === 0) return;
    if (comboActiveIndex < 0) {
      setComboActiveIndex(delta >= 0 ? 0 : comboItems.length - 1);
      return;
    }
    const next = (comboActiveIndex + delta + comboItems.length) % comboItems.length;
    setComboActiveIndex(next);
  }

  function selectComboIndex(index) {
    const entry = comboItems[index];
    if (!entry) return;
    modelInput.value = entry.id;
    autoEnableOnEdit();
    closeCombo();
    modelInput.focus({ preventScroll: true });
  }

  function effectiveProfile(cfg = config) {
    if (!configHydrated && cfg.hasStoredKey) {
      return profileFromConfig({ ...cfg, apiKeys: { [cfg.preset]: 'pending' } });
    }
    return profileFromConfig(cfg);
  }

  function updateToggleButton() {
    if (!toggleButton) return;
    const profile = effectiveProfile(config);
    const ready = isProfileReady(profile);
    const state = !config.enabled ? 'off' : ready ? 'on' : 'setup';
    toggleButton.dataset.llmState = state;
    toggleButton.title = !config.enabled
      ? 'AI Personas: Off (Classic 1984)'
      : ready
        ? `AI Personas: ${profile.label} (${shortModelLabel(profile.model)})`
        : `AI Personas: ${profile.label} (setup required)`;
  }

  function updateHeader() {
    const profile = effectiveProfile(config);
    if (activeView === 'settings') {
      titleEl.textContent = 'AI Settings';
      roomBadgeEl.hidden = true;
      metaEl.textContent = config.enabled
        ? `${profile.label} · ${shortModelLabel(profile.model)}`
        : 'Classic 1984 (Off)';
      resetBtn.hidden = true;
      settingsBtn.textContent = 'Chat';
      settingsBtn.title = 'Return to NPC chat';
      return;
    }

    settingsBtn.textContent = 'Settings';
    settingsBtn.title = 'Configure AI provider and API key';
    if (activeNpc) {
      titleEl.textContent = displayTitleFor(activeNpc);
      roomBadgeEl.textContent = victoryActive ? 'VICTORY' : activeNpc.location.code;
      roomBadgeEl.classList.toggle('is-victory', victoryActive);
      roomBadgeEl.hidden = false;
    } else {
      titleEl.textContent = 'AI Personas';
      roomBadgeEl.classList.remove('is-victory');
      roomBadgeEl.hidden = true;
    }
    metaEl.textContent = config.enabled
      ? `${profile.label} · ${shortModelLabel(profile.model)}`
      : 'Classic 1984 (Off)';
    resetBtn.hidden = victoryActive || !activeNpc || feedEl.childElementCount === 0;
    composerForm.hidden = victoryActive || !config.enabled || !activeNpc || !canSpeak(activeNpc);
  }

  function renderEmptyChronicle() {
    if (feedEl.childElementCount > 0) return;
    const profile = effectiveProfile(config);
    const ready = isProfileReady(profile);
    const heading = !config.enabled
      ? 'Classic 1984 mode is active.'
      : ready
        ? `Ready with ${profile.label} (${shortModelLabel(profile.model)}).`
        : `${profile.label} needs a model and API key.`;
    const hint = !config.enabled
      ? 'Enable AI Personas in Settings for free-text SPEAK and dynamic PENSE.'
      : 'Use SPEAK or PENSE in the command menu (F) near a character to begin.';
    const card = el(
      'div',
      { className: 'llm-empty' },
      el('p', { className: 'llm-empty-lead', text: heading }),
      el('p', { className: 'llm-empty-hint', text: hint }),
    );
    if (!config.enabled || !ready) {
      card.append(
        el('button', {
          type: 'button',
          className: 'llm-btn llm-btn-primary',
          text: 'Open Settings',
          onClick: () => setView('settings'),
        }),
      );
    }
    feedEl.append(card);
  }

  function clearEmptyPlaceholder() {
    const empty = feedEl.querySelector('.llm-empty');
    if (empty) empty.remove();
  }

  function appendStatusNote(text, actionLabel = null, onAction = null) {
    clearEmptyPlaceholder();
    const entry = el(
      'div',
      { className: 'llm-entry llm-status' },
      el('p', { className: 'llm-text', text }),
    );
    if (actionLabel && onAction) {
      entry.append(el('button', {
        type: 'button',
        className: 'llm-btn llm-btn-inline',
        text: actionLabel,
        onClick: onAction,
      }));
    }
    feedEl.append(entry);
    scrollFeedToBottom();
    updateHeader();
    return entry;
  }

  function syncPresetPlaceholders(clearModelList = false) {
    const preset = PROVIDER_PRESETS[presetSelect.value] ?? PROVIDER_PRESETS.custom;
    baseUrlInput.placeholder = preset.baseUrl || 'https://api.example.com/v1';
    modelInput.placeholder = preset.model
      || (preset.id === 'openrouter' ? 'e.g. mistralai/mistral-nemo' : 'Model ID');
    apiKeyInput.placeholder = preset.apiKey
      ? 'Optional (local default configured)'
      : 'Paste API key';
    if (clearModelList) {
      abortModels();
      clearLoadedModels();
    }
    renderKeyStatus();
  }

  function renderKeyStatus() {
    const preset = PROVIDER_PRESETS[presetSelect.value] ?? PROVIDER_PRESETS.custom;
    const savedKey = keyForPreset(config, preset.id);
    const source = keySourceForPreset(config, preset.id);
    const hasPendingStored = !configHydrated && Array.isArray(config.storedPresets) && config.storedPresets.includes(preset.id);
    const unreadable = Array.isArray(config.unreadablePresets) && config.unreadablePresets.includes(preset.id);

    if (savedKey || hasPendingStored) {
      const masked = savedKey ? maskApiKey(savedKey) : '••••';
      const where = hasPendingStored
        ? 'Unlocking encrypted key…'
        : source === 'local'
          ? `Saved & encrypted (${masked})`
          : source === 'session'
            ? `Saved for this tab (${masked})`
            : `Saved in memory for this tab (${masked})`;
      keySavedCardEl.hidden = keyEditMode;
      keySavedCardEl.classList.toggle('is-encrypted', source === 'local' || hasPendingStored);
      keySavedSummaryEl.textContent = where;
      changeKeyBtn.textContent = 'Change key';
      forgetKeyBtn.hidden = false;
      forgetKeyBtn.disabled = false;

      keyInputRowEl.hidden = !keyEditMode;
      cancelKeyEditBtn.hidden = !keyEditMode;
      apiKeyInput.placeholder = 'Enter new API key';
      keyStatusEl.hidden = !keyEditMode;
      keyStatusEl.textContent = `Leave blank or cancel to keep saved key (${masked}).`;
      return;
    }

    if (preset.apiKey) {
      keySavedCardEl.hidden = keyEditMode;
      keySavedCardEl.classList.remove('is-encrypted');
      keySavedSummaryEl.textContent = `Using ${preset.label} local default`;
      changeKeyBtn.textContent = 'Set custom key';
      forgetKeyBtn.hidden = true;
      forgetKeyBtn.disabled = true;

      keyInputRowEl.hidden = !keyEditMode;
      cancelKeyEditBtn.hidden = !keyEditMode;
      apiKeyInput.placeholder = 'Optional custom API key';
      keyStatusEl.hidden = !keyEditMode;
      keyStatusEl.textContent = `Leave blank or cancel to use ${preset.label} local default.`;
      return;
    }

    keySavedCardEl.hidden = true;
    keySavedCardEl.classList.remove('is-encrypted');
    keyInputRowEl.hidden = false;
    cancelKeyEditBtn.hidden = true;
    forgetKeyBtn.hidden = true;
    forgetKeyBtn.disabled = true;
    apiKeyInput.placeholder = 'Paste API key';
    keyStatusEl.hidden = false;
    keyStatusEl.textContent = unreadable
      ? 'Previous encrypted key could not be unlocked — please paste it again.'
      : 'Key: Not set';
  }

  function autoEnableOnEdit() {
    if (!enabledTouched && !enabledInput.checked) {
      enabledInput.checked = true;
    }
  }

  function populateSettingsForm() {
    enabledTouched = false;
    keyEditMode = false;
    enabledInput.checked = config.enabled;
    presetSelect.value = config.preset;
    baseUrlInput.value = config.baseUrl;
    modelInput.value = config.model;
    apiKeyInput.value = '';
    rememberKeyInput.checked = config.rememberKey;
    contextSelect.value = config.contextMode;
    settingsStatusEl.textContent = '';
    settingsStatusEl.classList.remove('is-error');
    saveBtn.textContent = activeNpc ? 'Save' : 'Save & Play';
    syncPresetPlaceholders(false);
  }

  function setView(view) {
    activeView = view === 'settings' ? 'settings' : 'chat';
    chatViewEl.hidden = activeView !== 'chat';
    settingsViewEl.hidden = activeView !== 'settings';
    if (activeView === 'settings') {
      populateSettingsForm();
    } else {
      keyEditMode = false;
      apiKeyInput.value = '';
      abortModels();
      clearLoadedModels();
      if (feedEl.childElementCount === 0) renderEmptyChronicle();
    }
    updateHeader();
  }

  function open(view = 'chat', { focusTarget = null } = {}) {
    onOpen();
    const wasHidden = panel.hidden;
    if (wasHidden) {
      panel.hidden = false;
      toggleButton?.setAttribute('aria-expanded', 'true');
      onLayoutChange();
    }
    setView(view);
    if (activeView === 'settings') {
      const target = config.enabled && !keyInputRowEl.hidden && config.preset === 'openrouter'
        ? apiKeyInput
        : enabledInput;
      target.focus({ preventScroll: true });
    } else if (focusTarget === 'canvas') {
      focusCanvas();
    } else if (focusTarget === 'input' && !composerForm.hidden) {
      promptInput.focus({ preventScroll: true });
    } else if (focusTarget === 'close') {
      closeBtn.focus({ preventScroll: true });
    } else if (!composerForm.hidden) {
      promptInput.focus({ preventScroll: true });
    }
  }

  function close() {
    abortActive();
    abortModels();
    clearLoadedModels();
    keyEditMode = false;
    apiKeyInput.value = '';
    setBusy(false);
    if (panel.hidden) return;
    panel.hidden = true;
    toggleButton?.setAttribute('aria-expanded', 'false');
    onLayoutChange();
    focusCanvas();
  }

  function handleResetSession() {
    abortActive();
    setBusy(false);
    visitSession.reset();
    feedEl.replaceChildren();
    if (activeNpc) {
      appendStatusNote(`Conversation reset with ${displayTitleFor(activeNpc)}.`);
    } else {
      renderEmptyChronicle();
    }
    updateHeader();
    if (!composerForm.hidden) promptInput.focus({ preventScroll: true });
  }

  function buildFormProfile() {
    const preset = presetSelect.value;
    const baseUrl = baseUrlInput.value.trim();
    const model = modelInput.value.trim();
    const typedKey = apiKeyInput.value.trim();
    return profileFromConfig({
      preset,
      baseUrl,
      model,
      apiKey: typedKey || keyForPreset(config, preset),
    });
  }

  async function handleLoadModels() {
    abortModels();
    clearLoadedModels();
    await configReady;
    const profile = buildFormProfile();
    settingsStatusEl.classList.remove('is-error');
    try {
      assertSafeBaseUrl(profile.baseUrl);
    } catch (err) {
      settingsStatusEl.classList.add('is-error');
      settingsStatusEl.textContent = err.message;
      return;
    }
    autoEnableOnEdit();

    const controller = new AbortController();
    modelsAbort = controller;
    loadModelsBtn.disabled = true;
    settingsStatusEl.textContent = `Loading models from ${profile.label}…`;
    try {
      const models = await listModels(profile, { signal: controller.signal, fetchFn });
      if (modelsAbort !== controller) return;
      loadedModels = normalizeModelList(models);
      comboToggleBtn.disabled = loadedModels.length === 0;
      if (
        !modelInput.value.trim()
        && loadedModels.length > 0
        && (profile.id === 'vllm' || profile.id === 'ollama')
      ) {
        modelInput.value = loadedModels[0].id;
      }
      if (loadedModels.length > 0) {
        openCombo({ showAll: true });
        modelInput.focus({ preventScroll: true });
        settingsStatusEl.textContent = `Loaded ${loadedModels.length} chat model${loadedModels.length === 1 ? '' : 's'} — type to filter or pick below.`;
      } else {
        settingsStatusEl.textContent = 'Endpoint returned no models.';
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      settingsStatusEl.classList.add('is-error');
      settingsStatusEl.textContent = err instanceof Error ? err.message : String(err);
    } finally {
      if (modelsAbort === controller) modelsAbort = null;
      loadModelsBtn.disabled = false;
    }
  }

  async function handleSaveSettings() {
    if (savingSettings) return;
    const enabled = resolveSettingsEnabled({
      checked: enabledInput.checked,
      userTouchedEnabled: enabledTouched,
    });
    if (enabled && !enabledInput.checked) enabledInput.checked = true;
    const preset = presetSelect.value;
    const baseUrl = baseUrlInput.value.trim();
    const model = modelInput.value.trim();
    const rememberKey = rememberKeyInput.checked;
    const contextMode = contextSelect.value === 'quest' ? 'quest' : 'visit';
    const typedKey = apiKeyInput.value.trim();

    const effectiveUrl = baseUrl || PROVIDER_PRESETS[preset]?.baseUrl || '';
    settingsStatusEl.classList.remove('is-error');
    if (enabled || effectiveUrl) {
      try {
        assertSafeBaseUrl(effectiveUrl);
      } catch (err) {
        settingsStatusEl.classList.add('is-error');
        settingsStatusEl.textContent = err.message;
        return;
      }
    }

    savingSettings = true;
    saveBtn.disabled = true;
    try {
      await configReady;
      const prevMemoryKeys = config.storageUnavailable ? config.apiKeys : undefined;
      config = await saveLlmConfig(
        {
          enabled,
          preset,
          baseUrl,
          model,
          rememberKey,
          contextMode,
          keyPreset: preset,
          ...(typedKey ? { apiKey: typedKey } : {}),
          ...(prevMemoryKeys ? { currentKeys: prevMemoryKeys } : {}),
        },
        storages,
      );
      visitSession.setMode(config.contextMode);
      enabledTouched = false;
      keyEditMode = false;
      apiKeyInput.value = '';
      renderKeyStatus();
      updateToggleButton();
      updateHeader();

      const profile = profileFromConfig(config);
      if (config.enabled && !isProfileReady(profile)) {
        settingsStatusEl.classList.add('is-error');
        settingsStatusEl.textContent = 'Saved, but you still need a model and API key before speaking.';
        return;
      }
      if (config.storageUnavailable && keyForPreset(config, preset)) {
        settingsStatusEl.classList.add('is-error');
        settingsStatusEl.textContent = 'Saved for this tab only — encrypted browser storage is unavailable here.';
        return;
      }
      settingsStatusEl.textContent = config.enabled
        ? `Saved (${profile.label} · ${shortModelLabel(profile.model)}).`
        : 'Saved — Classic 1984 mode active.';
      if (feedEl.querySelector('.llm-empty')) {
        feedEl.replaceChildren();
        renderEmptyChronicle();
      }
      if (activeNpc) {
        setView('chat');
      } else {
        close();
      }
    } finally {
      savingSettings = false;
      saveBtn.disabled = false;
    }
  }

  async function handleForgetKey() {
    if (savingSettings) return;
    savingSettings = true;
    forgetKeyBtn.disabled = true;
    try {
      await configReady;
      const preset = presetSelect.value;
      const presetLabel = PROVIDER_PRESETS[preset]?.label ?? preset;
      config = await clearLlmKey(storages, { preset });
      keyEditMode = false;
      apiKeyInput.value = '';
      renderKeyStatus();
      updateToggleButton();
      updateHeader();
      settingsStatusEl.classList.remove('is-error');
      settingsStatusEl.textContent = `Stored API key for ${presetLabel} removed.`;
    } finally {
      savingSettings = false;
    }
  }

  function syncSessionTo(state, npcId) {
    const sync = visitSession.sync({
      questNumber: state?.questNumber || 1,
      visit: state?.visit || 0,
      npcId,
    });
    if (sync.reset || (npcId != null && lastNpcId != null && npcId !== lastNpcId)) {
      feedEl.replaceChildren();
    }
    lastNpcId = npcId;
    return sync;
  }

  async function sendSpeakTurn(userPrompt, { echoUser = true } = {}) {
    if (!activeNpc || !activeDef) return;
    abortActive();
    const seq = ++requestSeq;
    await configReady;
    if (seq !== requestSeq || !activeNpc || !activeDef) return;
    const state = getState();
    const profile = profileFromConfig(config);
    const speakerTitle = displayTitleFor(activeNpc);
    const canon = getCanonDialog(activeNpc, activeGatePassed);

    clearEmptyPlaceholder();
    if (userPrompt && echoUser) {
      feedEl.append(
        el(
          'article',
          { className: 'llm-entry llm-user' },
          el('div', { className: 'llm-speaker', text: state?.player?.name || 'YOU' }),
          el('p', { className: 'llm-text', text: userPrompt }),
        ),
      );
      scrollFeedToBottom();
    }

    if (!isProfileReady(profile)) {
      const fallbackText = canon.speak.join(' ') || 'NO RESPONSE';
      const fallbackEntry = el(
        'article',
        { className: 'llm-entry llm-npc' },
        el('div', { className: 'llm-speaker', text: speakerTitle }),
        el('p', { className: 'llm-text', text: fallbackText }),
      );
      fallbackEntry.append(
        el(
          'div',
          { className: 'llm-badge-row' },
          el('span', { className: 'llm-badge llm-badge-warn', text: 'Classic 1984 fallback (configure model & key in Settings)' }),
          el('button', {
            type: 'button',
            className: 'llm-btn llm-btn-inline',
            text: 'Retry',
            onClick: () => {
              fallbackEntry.remove();
              sendSpeakTurn(userPrompt, { echoUser: false });
            },
          }),
        ),
      );
      feedEl.append(fallbackEntry);
      appendStatusNote('Finish AI setup to enable live replies.', 'Open Settings', () => setView('settings'));
      return;
    }

    const bodyEl = el('p', { className: 'llm-text llm-streaming', text: '…' });
    const entryEl = el(
      'article',
      { className: 'llm-entry llm-npc' },
      el('div', { className: 'llm-speaker', text: speakerTitle }),
      bodyEl,
    );
    feedEl.append(entryEl);
    scrollFeedToBottom();
    updateHeader();

    const controller = new AbortController();
    activeAbort = controller;
    setBusy(true);

    const turnContext = buildTurnContext(state, activeDef, {
      gatePassed: activeGatePassed,
      actionOutcome: userPrompt ? null : activeOutcome,
    });

    let streamed = '';
    const res = await visitSession.speak(activeNpc, {
      questNumber: state?.questNumber || 1,
      visit: state?.visit || 0,
      prompt: userPrompt,
      context: turnContext,
      profile,
      stream: true,
      signal: controller.signal,
      fetchFn,
      onDelta: (chunk) => {
        if (seq !== requestSeq) return;
        streamed += chunk;
        bodyEl.textContent = streamed;
        scrollFeedToBottom();
      },
    });

    if (seq !== requestSeq) return;
    activeAbort = null;
    setBusy(false);
    bodyEl.classList.remove('llm-streaming');
    bodyEl.textContent = res.text;
    if (res.usedFallback) {
      logFallbackDiagnostic('speak', profile, res);
      const reason = res.error ? `Classic 1984 fallback (${res.error})` : 'Classic 1984 fallback';
      entryEl.append(
        el(
          'div',
          { className: 'llm-badge-row' },
          el('span', { className: 'llm-badge llm-badge-warn', text: reason }),
          el('button', {
            type: 'button',
            className: 'llm-btn llm-btn-inline',
            text: 'Retry',
            onClick: () => {
              entryEl.remove();
              sendSpeakTurn(userPrompt, { echoUser: false });
            },
          }),
        ),
      );
    }
    scrollFeedToBottom();
    updateHeader();
    if (!panel.hidden && activeView === 'chat' && !composerForm.hidden && panel.contains(document.activeElement)) {
      promptInput.focus({ preventScroll: true });
    }
  }

  function handleFollowUpSubmit() {
    if (busy || victoryActive || !activeNpc || !canSpeak(activeNpc)) return;
    const text = promptInput.value.trim();
    if (!text) return;
    promptInput.value = '';
    sendSpeakTurn(text);
  }

  async function triggerSpeak(state, def, payload) {
    const npcNode = buildNpcNode(data, def, personas);
    if (!npcNode) return;
    syncSessionTo(state, npcNode.id);
    activeNpc = npcNode;
    activeDef = def;
    activeGatePassed = payload.passed ?? true;
    activeOutcome = payload.outcome ?? null;
    open('chat', { focusTarget: canSpeak(npcNode) ? 'input' : 'canvas' });
    await sendSpeakTurn('');
  }

  async function triggerPense(state, def, payload) {
    const npcNode = buildNpcNode(data, def, personas);
    if (!npcNode) return;
    syncSessionTo(state, npcNode.id);
    activeNpc = npcNode;
    activeDef = def;
    activeGatePassed = payload.passed ?? true;
    activeOutcome = null;

    const depth = payload.depth === 'message' ? 'message' : 'emotion';
    const isAnimal = npcNode.role === 'pensable_animal';
    const canon = getCanonDialog(npcNode, activeGatePassed);
    await configReady;
    const profile = profileFromConfig(config);

    open('chat', { focusTarget: 'canvas' });
    clearEmptyPlaceholder();

    const headerLabel = isAnimal ? 'PENSE · ANIMAL' : 'PENSE';
    const entryEl = el(
      'article',
      { className: 'llm-entry llm-pense' },
      el('div', { className: 'llm-speaker', text: headerLabel }),
    );
    feedEl.append(entryEl);
    scrollFeedToBottom();
    updateHeader();

    const populatePenseCard = ({ emotion, thought, usedFallback, error }) => {
      entryEl.replaceChildren(
        el('div', { className: 'llm-speaker', text: headerLabel }),
        el('p', { className: 'llm-pense-emotion', text: `EMOTION: ${emotion || 'NONE'}` }),
      );
      if (depth === 'message' && thought) {
        entryEl.append(
          el('p', {
            className: 'llm-pense-thought',
            text: `${isAnimal ? 'FELT' : 'THOUGHT'}: ${thought}`,
          }),
        );
      }
      if (payload.animalReward) {
        entryEl.append(el('div', { className: 'llm-badge llm-badge-ok', text: '+5 Spirit Limit' }));
      }
      if (usedFallback) {
        const msg = error ? `Classic 1984 fallback (${error})` : 'Classic 1984 fallback';
        entryEl.append(
          el(
            'div',
            { className: 'llm-badge-row' },
            el('span', { className: 'llm-badge llm-badge-warn', text: msg }),
            el('button', {
              type: 'button',
              className: 'llm-btn llm-btn-inline',
              text: 'Retry',
              onClick: () => {
                entryEl.remove();
                triggerPense(getState(), def, payload);
              },
            }),
          ),
        );
      }
      scrollFeedToBottom();
      updateHeader();
    };

    if (!isProfileReady(profile)) {
      populatePenseCard({
        emotion: canon.pense?.emotion,
        thought: canon.pense?.message,
        usedFallback: true,
        error: 'configure model & key in Settings',
      });
      return;
    }

    abortActive();
    const seq = ++requestSeq;
    const controller = new AbortController();
    activeAbort = controller;
    setBusy(true);

    entryEl.append(el('p', { className: 'llm-text llm-streaming', text: 'Sensing aura…' }));
    scrollFeedToBottom();

    const turnContext = buildTurnContext(state, def, { gatePassed: activeGatePassed });
    const res = await visitSession.pense(npcNode, {
      questNumber: state?.questNumber || 1,
      visit: state?.visit || 0,
      context: turnContext,
      profile,
      signal: controller.signal,
      fetchFn,
    });

    if (seq !== requestSeq) return;
    activeAbort = null;
    setBusy(false);
    if (res.usedFallback) logFallbackDiagnostic('pense', profile, res);
    populatePenseCard(res);
  }

  function buildVictoryStatsCard(payload, turnContext) {
    const dayNum = Number(payload.day) || 1;
    const dayLabel = `${dayNum} ${dayNum === 1 ? 'day' : 'days'}`;
    const questerName = turnContext?.player?.name || 'Quester';
    const questerPeople = turnContext?.player?.people;
    const questerText = questerPeople ? `${questerName} (${questerPeople})` : questerName;
    const rawItem = String(payload.offeredItem ?? '').trim();
    const itemText = rawItem
      ? rawItem.charAt(0).toUpperCase() + rawItem.slice(1).toLowerCase()
      : 'A shuba or vine rope';

    const rows = [
      ['Quester', questerText],
      ['Rescued with', itemText],
      ['Duration', dayLabel],
      ['Play time', payload.playTime || '00:00:00'],
      ['Completion', `${payload.completion ?? 0}%`],
    ];
    if (payload.spiritLimit != null) {
      rows.push(['Spirit limit', String(payload.spiritLimit)]);
    }

    const grid = el('dl', { className: 'llm-stats-grid' });
    for (const [label, value] of rows) {
      grid.append(
        el('dt', { className: 'llm-stat-label', text: label }),
        el('dd', { className: 'llm-stat-value', text: value }),
      );
    }

    return el(
      'article',
      { className: 'llm-entry llm-victory-stats' },
      el('div', { className: 'llm-speaker', text: 'QUEST COMPLETE · GREEN-SKY IS SAVED' }),
      el('p', { className: 'llm-stats-rank', text: payload.rank || 'QUESTER' }),
      grid,
    );
  }

  async function triggerVictory(state, def, payload, { retryContext = null, echoOffer = true } = {}) {
    const npcNode = buildNpcNode(data, def, personas);
    if (!npcNode) return;
    if (state) syncSessionTo(state, npcNode.id);
    victoryActive = true;
    activeNpc = npcNode;
    activeDef = def;
    activeGatePassed = true;
    activeOutcome = null;

    const turnContext = retryContext ?? buildTurnContext(state, def, { gatePassed: true });
    const questNumber = state?.questNumber || visitSession.questNumber || 1;
    const visit = state?.visit || visitSession.visit || 0;
    const speakerTitle = `${displayTitleFor(npcNode)} · Rescued`;
    const rawItem = String(payload.offeredItem ?? '').trim();
    const itemNatural = rawItem ? rawItem.toLowerCase() : 'a shuba or vine rope';

    open('chat', { focusTarget: 'canvas' });
    clearEmptyPlaceholder();
    if (echoOffer) {
      appendStatusNote(`Offered ${itemNatural} to ${displayTitleFor(npcNode)}.`);
    }

    abortActive();
    const seq = ++requestSeq;
    await configReady;
    if (seq !== requestSeq || !victoryActive) return;

    const profile = profileFromConfig(config);
    const appendStats = () => {
      const statsCard = buildVictoryStatsCard(payload, turnContext);
      feedEl.append(statsCard);
      scrollFeedToBottom();
      updateHeader();
      return statsCard;
    };

    if (!isProfileReady(profile)) {
      const fallbackEntry = el(
        'article',
        { className: 'llm-entry llm-npc llm-victory-speech' },
        el('div', { className: 'llm-speaker', text: speakerTitle }),
        el('p', { className: 'llm-text', text: CANON_VICTORY_MONOLOGUE }),
      );
      let statsCard = null;
      fallbackEntry.append(
        el(
          'div',
          { className: 'llm-badge-row' },
          el('span', { className: 'llm-badge llm-badge-warn', text: 'Classic 1984 fallback (configure model & key in Settings)' }),
          el('button', {
            type: 'button',
            className: 'llm-btn llm-btn-inline',
            text: 'Retry',
            onClick: () => {
              fallbackEntry.remove();
              statsCard?.remove();
              triggerVictory(null, def, payload, { retryContext: turnContext, echoOffer: false });
            },
          }),
        ),
      );
      feedEl.append(fallbackEntry);
      statsCard = appendStats();
      return;
    }

    const bodyEl = el('p', { className: 'llm-text llm-streaming', text: '…' });
    const entryEl = el(
      'article',
      { className: 'llm-entry llm-npc llm-victory-speech' },
      el('div', { className: 'llm-speaker', text: speakerTitle }),
      bodyEl,
    );
    feedEl.append(entryEl);
    scrollFeedToBottom();
    updateHeader();

    const controller = new AbortController();
    activeAbort = controller;
    setBusy(true);

    let streamed = '';
    const res = await visitSession.victory(npcNode, {
      questNumber,
      visit,
      victory: payload,
      context: turnContext,
      profile,
      stream: true,
      signal: controller.signal,
      fetchFn,
      onDelta: (chunk) => {
        if (seq !== requestSeq) return;
        streamed += chunk;
        bodyEl.textContent = streamed;
        scrollFeedToBottom();
      },
    });

    if (seq !== requestSeq) return;
    activeAbort = null;
    setBusy(false);
    bodyEl.classList.remove('llm-streaming');
    bodyEl.textContent = res.text;
    let statsCard = null;
    if (res.usedFallback) {
      logFallbackDiagnostic('victory', profile, res);
      const reason = res.error ? `Classic 1984 fallback (${res.error})` : 'Classic 1984 fallback';
      entryEl.append(
        el(
          'div',
          { className: 'llm-badge-row' },
          el('span', { className: 'llm-badge llm-badge-warn', text: reason }),
          el('button', {
            type: 'button',
            className: 'llm-btn llm-btn-inline',
            text: 'Retry',
            onClick: () => {
              entryEl.remove();
              statsCard?.remove();
              triggerVictory(null, def, payload, { retryContext: turnContext, echoOffer: false });
            },
          }),
        ),
      );
    }
    statsCard = appendStats();
  }

  // --- Wire Controls & Keyboard Containment ---
  if (toggleButton) {
    toggleButton.onclick = (e) => {
      e.currentTarget.blur();
      if (!panel.hidden) return close();
      const profile = effectiveProfile(config);
      const startView = !config.enabled || !isProfileReady(profile) ? 'settings' : 'chat';
      open(startView);
    };
    for (const type of ['keydown', 'keyup']) {
      toggleButton.addEventListener(type, (e) => {
        if (e.key === ' ') e.stopPropagation();
      });
    }
  }

  const ARROW_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);
  promptInput.addEventListener('keydown', (e) => {
    if (promptInput.value === '' && ARROW_KEYS.has(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      promptInput.blur();
      if (handoffKey) handoffKey(e);
      else focusCanvas();
    }
  });

  for (const type of ['keydown', 'keyup']) {
    panel.addEventListener(type, (e) => {
      if (type === 'keydown' && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (comboOpen) closeCombo();
        else close();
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
      if (comboOpen) closeCombo();
      else close();
    },
    true,
  );

  addEventListener(
    'mousedown',
    (e) => {
      if (comboOpen && !comboEl.contains(e.target)) closeCombo();
    },
    true,
  );

  addEventListener('mouseup', () => {
    if (!pointerInComboList) return;
    pointerInComboList = false;
    if (comboOpen && !settingsViewEl.hidden && document.activeElement !== modelInput) {
      modelInput.focus({ preventScroll: true });
    }
  });

  updateToggleButton();
  updateHeader();
  renderEmptyChronicle();

  const configReady = (async () => {
    try {
      config = await loadLlmConfig(storages);
    } finally {
      configHydrated = true;
    }
    visitSession.setMode(config.contextMode);
    updateToggleButton();
    updateHeader();
    if (activeView === 'settings') {
      if (!keyEditMode && !apiKeyInput.value.trim()) {
        rememberKeyInput.checked = config.rememberKey;
        renderKeyStatus();
      }
    } else if (feedEl.querySelector('.llm-empty')) {
      feedEl.replaceChildren();
      renderEmptyChronicle();
    }
    return config;
  })();

  return {
    get isOpen() {
      return !panel.hidden;
    },
    get isEditingText() {
      if (panel.hidden) return false;
      if (activeView === 'settings') return true;
      return promptInput.value.trim().length > 0;
    },
    get config() {
      return config;
    },
    ready: configReady,
    open,
    close,
    handleEvents(state) {
      if (!state || state.demo || !Array.isArray(state.events)) return;
      for (const ev of state.events) {
        const llm = ev?.llm;
        if (!llm) continue;
        const def = data.creatureByState?.get(llm.creatureId);
        if (!def) continue;
        if (llm.kind === 'event') {
          syncSessionTo(state, def.state_id);
          visitSession.recordEvent(llm.note);
          continue;
        }
        if (!config.enabled) continue;
        if (llm.kind === 'speak') {
          victoryActive = false;
          triggerSpeak(state, def, llm);
        } else if (llm.kind === 'pense') {
          victoryActive = false;
          triggerPense(state, def, llm);
        } else if (llm.kind === 'victory') {
          triggerVictory(state, def, llm);
        }
      }
    },
    syncRoom(state, { closePanel = false } = {}) {
      if (!closePanel && victoryActive && state?.title) {
        updateHeader();
        return;
      }
      abortActive();
      setBusy(false);
      const wasVictory = victoryActive;
      victoryActive = false;
      if (closePanel) close();
      if (!state) return;
      if (state.title || state.demo || wasVictory) {
        visitSession.reset();
        lastNpcId = null;
        activeNpc = null;
        activeDef = null;
        activeOutcome = null;
        feedEl.replaceChildren();
        renderEmptyChronicle();
        updateHeader();
        return;
      }
      const npcId = state.creature?.def?.state_id ?? null;
      const sync = syncSessionTo(state, npcId);
      if (sync.reset || npcId == null) {
        activeNpc = null;
        activeDef = null;
        activeOutcome = null;
        if (feedEl.childElementCount === 0) renderEmptyChronicle();
        updateHeader();
      }
    },
  };
}
