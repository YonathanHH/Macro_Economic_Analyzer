'use strict';

/**
 * Browser front end for the macro headline analyzer.
 *
 * All rendering goes through `el()`, which assigns user and model content with
 * `textContent`. Nothing is ever written with innerHTML, so a headline or a
 * model response cannot inject markup. The page also runs under
 * `Content-Security-Policy: default-src 'self'`, hence no inline handlers.
 */

(function () {
  const form = document.getElementById('analyze-form');
  const input = document.getElementById('headline-input');
  const button = document.getElementById('analyze-button');
  const statusEl = document.getElementById('status');
  const resultEl = document.getElementById('result');
  const footerEl = document.getElementById('footer');
  const hintEl = document.getElementById('hint');

  const settingsToggle = document.getElementById('settings-toggle');
  const settingsToggleLabel = document.getElementById('settings-toggle-label');
  const settingsPanel = document.getElementById('settings-panel');
  const settingsNote = document.getElementById('settings-note');
  const settingsStatus = document.getElementById('settings-status');
  const settingsSave = document.getElementById('settings-save');
  const settingsClear = document.getElementById('settings-clear');
  const apiKeyInput = document.getElementById('api-key');
  const keyReveal = document.getElementById('key-reveal');
  const modelSearch = document.getElementById('model-search');
  const modelSelect = document.getElementById('model-select');
  const modelNote = document.getElementById('model-note');
  const modelIdInput = document.getElementById('model-id');
  const modelIdNote = document.getElementById('model-id-note');
  const modelIdReset = document.getElementById('model-id-reset');
  const reasoningSelect = document.getElementById('reasoning-select');
  const segments = Array.from(document.querySelectorAll('.segment'));

  /**
   * From /model-id.js, which the server requires too, so this panel accepts
   * exactly what POST /api/analyze accepts.
   */
  const { parseModelId, isValidModelId, looksLikeModelSlug } = globalThis.ModelId;

  /** localStorage key. The API key never leaves this browser except as a header. */
  const STORAGE_KEY = 'macro-headline-analyst.settings';

  /** Server-reported settings, refreshed from /api/health on load. */
  let settings = { maxHeadlines: 25, lowPriorityThreshold: 3, serverKeyAvailable: false };

  /** User settings, persisted locally. */
  let userSettings = { apiKey: '', model: '', reasoningEffort: '' };

  /** The full catalogue from /api/models. */
  let allModels = [];
  let tier = 'free';

  /** The in-flight request, so a second click can cancel it. */
  let pending = null;
  let timer = null;
  let confirmTimer = null;

  // ---------------------------------------------------------------- helpers

  /**
   * @param {string} tag
   * @param {string} [className]
   * @param {string} [text]
   * @returns {HTMLElement}
   */
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    // textContent, never innerHTML: this is the XSS boundary.
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  /** @param {HTMLElement} node */
  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  /**
   * Importance bands, matching the Slack renderer so both interfaces agree.
   * @param {number} importance
   */
  function band(importance) {
    if (importance >= 9) return 'critical';
    if (importance >= 8) return 'high';
    if (importance >= 7) return 'elevated';
    if (importance >= 5) return 'moderate';
    return 'low';
  }

  /** @param {number} value */
  function formatScore(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return '?';
    return Number.isInteger(num) ? String(num) : num.toFixed(1);
  }

  /**
   * @param {string} label
   * @param {string[]} items
   * @param {string} tone
   */
  function directionList(label, items, tone) {
    const box = el('div', `direction direction-${tone}`);
    box.appendChild(el('h4', 'direction-label', label));
    if (!Array.isArray(items) || items.length === 0) {
      box.appendChild(el('p', 'muted', 'None'));
      return box;
    }
    const list = el('ul', 'direction-items');
    for (const item of items) list.appendChild(el('li', null, item));
    box.appendChild(list);
    return box;
  }

  /** @param {string[]} symbols */
  function symbolChips(symbols) {
    const wrap = el('div', 'chips');
    for (const symbol of symbols) wrap.appendChild(el('code', 'chip', symbol));
    return wrap;
  }

  // ---------------------------------------------------------------- status

  /**
   * @param {string} message
   * @param {'working' | 'error' | 'info'} tone
   */
  function setStatus(message, tone) {
    clear(statusEl);
    statusEl.className = `status status-${tone}`;
    statusEl.hidden = false;
    statusEl.appendChild(el('span', 'status-text', message));
  }

  function hideStatus() {
    statusEl.hidden = true;
    clear(statusEl);
  }

  /**
   * @param {string} message
   * @param {object} [details]
   */
  function showError(message, details) {
    clear(resultEl);
    resultEl.hidden = true;

    clear(statusEl);
    statusEl.className = 'status status-error';
    statusEl.hidden = false;
    statusEl.appendChild(el('strong', null, 'Could not analyze that.'));
    statusEl.appendChild(el('span', 'status-text', message));

    if (details && details.errorId) {
      statusEl.appendChild(el('code', 'ref', `ref: ${details.errorId}`));
    }
    if (details && details.retryable) {
      statusEl.appendChild(el('span', 'muted', 'This looks temporary — try again shortly.'));
    }
  }

  // ---------------------------------------------------------------- render

  /**
   * A full analyst note for one headline.
   * @param {object} analysis
   */
  function renderSingle(analysis) {
    const root = el('article', 'card');

    if (analysis.is_headline === false) {
      root.appendChild(el('h2', 'card-title', 'Not a headline'));
      root.appendChild(
        el(
          'p',
          'muted',
          'The analyst did not recognize that as a financial or news headline, so there is nothing to score.'
        )
      );
      if (analysis.headline) root.appendChild(el('p', 'headline', analysis.headline));
      return root;
    }

    const head = el('div', 'card-head');
    const score = el('div', `score score-${band(analysis.importance)}`);
    score.appendChild(el('span', 'score-value', formatScore(analysis.importance)));
    score.appendChild(el('span', 'score-scale', '/10'));
    head.appendChild(score);

    const heading = el('div', 'card-heading');
    heading.appendChild(el('span', 'category', analysis.category));
    if (analysis.headline) heading.appendChild(el('p', 'headline', analysis.headline));
    head.appendChild(heading);
    root.appendChild(head);

    root.appendChild(el('h3', 'section-title', 'Analyst detail'));
    const detail = el('div', 'prose');
    for (const paragraph of String(analysis.analyst_detail || '').split(/\n\n+/)) {
      if (paragraph.trim() !== '') detail.appendChild(el('p', null, paragraph.trim()));
    }
    root.appendChild(detail);

    const movement = analysis.potential_market_movement || {};
    const hasMovement =
      (movement.bullish || []).length > 0 ||
      (movement.bearish || []).length > 0 ||
      (movement.neutral_or_mixed || []).length > 0 ||
      Boolean(movement.analysis);

    if (hasMovement) {
      root.appendChild(el('h3', 'section-title', 'Potential market movement'));
      const grid = el('div', 'directions');
      grid.appendChild(directionList('Bullish', movement.bullish, 'bullish'));
      grid.appendChild(directionList('Bearish', movement.bearish, 'bearish'));
      if ((movement.neutral_or_mixed || []).length > 0) {
        grid.appendChild(directionList('Neutral / mixed', movement.neutral_or_mixed, 'neutral'));
      }
      root.appendChild(grid);

      if (movement.analysis) {
        const prose = el('div', 'prose');
        prose.appendChild(el('p', null, movement.analysis));
        root.appendChild(prose);
      }
    }

    if ((analysis.suggested_symbols || []).length > 0) {
      root.appendChild(el('h3', 'section-title', 'Symbols to watch'));
      root.appendChild(symbolChips(analysis.suggested_symbols));
    }

    return root;
  }

  /**
   * One row of a bulk ranking.
   * @param {object} result
   * @param {number} position
   */
  function renderRankRow(result, position) {
    const row = el('article', 'rank');

    const score = el('div', `score score-sm score-${band(result.importance)}`);
    score.appendChild(el('span', 'score-value', formatScore(result.importance)));
    score.appendChild(el('span', 'score-scale', '/10'));

    const main = el('div', 'rank-main');
    const meta = el('div', 'rank-meta');
    meta.appendChild(el('span', 'rank-position', `#${position}`));
    meta.appendChild(el('span', 'category', result.category));
    main.appendChild(meta);
    main.appendChild(el('p', 'headline', result.headline));
    if (result.why_it_matters) main.appendChild(el('p', 'why', result.why_it_matters));

    const tags = el('div', 'rank-tags');
    if ((result.bullish || []).length > 0) {
      tags.appendChild(el('span', 'tag tag-bullish', `Bullish: ${result.bullish.join(', ')}`));
    }
    if ((result.bearish || []).length > 0) {
      tags.appendChild(el('span', 'tag tag-bearish', `Bearish: ${result.bearish.join(', ')}`));
    }
    if (tags.childNodes.length > 0) main.appendChild(tags);

    if ((result.suggested_symbols || []).length > 0) {
      main.appendChild(symbolChips(result.suggested_symbols));
    }

    row.appendChild(score);
    row.appendChild(main);
    return row;
  }

  /**
   * @param {object[]} results
   * @param {number} threshold
   */
  function renderBulk(results, threshold) {
    const root = el('div', 'ranking');
    root.appendChild(el('h2', 'card-title', `Ranked ${results.length} headline(s)`));

    const ranked = results.filter((r) => r.importance > threshold);
    const low = results.filter((r) => r.importance <= threshold);

    ranked.forEach((result, index) => root.appendChild(renderRankRow(result, index + 1)));

    if (low.length > 0) {
      root.appendChild(el('h3', 'section-title', 'Low priority'));
      const list = el('ul', 'low-list');
      for (const result of low) {
        const item = el('li');
        item.appendChild(el('span', 'low-score', `${formatScore(result.importance)}/10`));
        item.appendChild(el('span', null, result.headline || result.category));
        list.appendChild(item);
      }
      root.appendChild(list);
    }

    return root;
  }

  /** @param {string[]} warnings */
  function renderWarnings(warnings) {
    const box = el('div', 'warnings');
    box.appendChild(el('h4', null, 'Warnings'));
    const list = el('ul');
    for (const warning of warnings) list.appendChild(el('li', null, warning));
    box.appendChild(list);
    return box;
  }

  /** @param {object} body */
  function renderResult(body) {
    clear(resultEl);
    resultEl.hidden = false;

    if (body.mode === 'single') {
      resultEl.appendChild(renderSingle(body.analysis));
    } else {
      const threshold =
        (body.meta && body.meta.lowPriorityThreshold) != null
          ? body.meta.lowPriorityThreshold
          : settings.lowPriorityThreshold;
      resultEl.appendChild(renderBulk(body.results, threshold));
    }

    if ((body.warnings || []).length > 0) {
      resultEl.appendChild(renderWarnings(body.warnings));
    }

    if (body.meta && typeof body.meta.durationMs === 'number') {
      const seconds = (body.meta.durationMs / 1000).toFixed(1);
      resultEl.appendChild(el('p', 'meta', `Analyzed in ${seconds}s · ${body.meta.model}`));
    }
  }

  // --------------------------------------------------------------- settings

  function loadStoredSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        userSettings = {
          apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : '',
          model: typeof parsed.model === 'string' ? parsed.model : '',
          reasoningEffort: typeof parsed.reasoningEffort === 'string' ? parsed.reasoningEffort : '',
        };
      }
    } catch {
      // Corrupt or blocked storage must not break the page.
    }
  }

  function persistSettings() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(userSettings));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * @param {string} message
   * @param {boolean} [isError]
   */
  function flashSettingsStatus(message, isError) {
    settingsStatus.textContent = message;
    settingsStatus.classList.toggle('error', Boolean(isError));
    if (!isError) {
      setTimeout(() => {
        settingsStatus.textContent = '';
      }, 2500);
    }
  }

  /** @param {boolean} [open] */
  function toggleSettings(open) {
    const next = open === undefined ? settingsPanel.hidden : open;
    settingsPanel.hidden = !next;
    settingsToggle.setAttribute('aria-expanded', String(next));
    if (next) apiKeyInput.focus();
  }

  /**
   * Briefly confirm on the toggle button. Needed because the panel closes on
   * save, which would otherwise take the confirmation with it.
   *
   * @param {string} message
   */
  function confirmOnToggle(message) {
    settingsToggle.classList.add('confirmed');
    settingsToggleLabel.textContent = message;
    clearTimeout(confirmTimer);
    confirmTimer = setTimeout(() => {
      settingsToggle.classList.remove('confirmed');
      settingsToggleLabel.textContent = 'Settings';
    }, 1800);
  }

  /**
   * Keep the collapsed state informative: with the panel shut, the footer is
   * the only place that reports which model a request will actually use.
   */
  function updateFooter() {
    const model = userSettings.model || settings.model;
    if (!model) return;

    const effort = userSettings.reasoningEffort || settings.reasoningEffort;
    const parts = [`model: ${model}`];
    if (effort) parts.push(`reasoning: ${effort}`);
    if (userSettings.apiKey.trim() !== '') parts.push('your API key');
    else if (settings.serverKeyAvailable) parts.push("server's API key");
    else parts.push('no API key set');

    footerEl.textContent = parts.join(' · ');
  }

  /** Reflect whether an analysis is currently possible at all. */
  function updateSettingsNote() {
    const hasKey = userSettings.apiKey.trim() !== '';

    if (hasKey) {
      settingsNote.textContent = 'Using your own API key.';
      settingsNote.classList.remove('warn');
    } else if (settings.serverKeyAvailable) {
      settingsNote.textContent =
        "Using the server's API key. Add your own to use your own credits.";
      settingsNote.classList.remove('warn');
    } else {
      settingsNote.textContent = 'An API key is required before you can analyze anything.';
      settingsNote.classList.add('warn');
    }

    settingsToggle.classList.toggle('needs-attention', !hasKey && !settings.serverKeyAvailable);
  }

  /** Which models match the current tier + search filter. */
  function visibleModels() {
    const query = modelSearch.value.trim().toLowerCase();
    return allModels.filter((model) => {
      if (tier === 'free' && !model.free) return false;
      if (tier === 'paid' && model.free) return false;
      if (query === '') return true;
      return model.name.toLowerCase().includes(query) || model.id.toLowerCase().includes(query);
    });
  }

  /**
   * Price per million tokens is the unit OpenRouter quotes informally, and it
   * keeps the numbers readable (raw values are per-token).
   * @param {object} model
   */
  function priceLabel(model) {
    if (model.free) return 'free';
    const perMillionIn = model.promptPrice * 1_000_000;
    const perMillionOut = model.completionPrice * 1_000_000;
    return `$${perMillionIn.toFixed(2)} in / $${perMillionOut.toFixed(2)} out per 1M tok`;
  }

  /**
   * The model ID field is the single source of truth for which model a request
   * uses: the list writes into it, and typing into it merely deselects the list.
   * Keeping exactly one of the two authoritative is what makes "a model that is
   * not in the list" a usable state rather than a conflict.
   *
   * @returns {string} '' when the field is empty or names no model.
   */
  function chosenModel() {
    return parseModelId(modelIdInput.value);
  }

  /**
   * Explain the ID field: what a pasted URL was read as, whether the catalogue
   * vouches for the result, and what happens when it does not.
   */
  function describeModel() {
    const raw = modelIdInput.value.trim();
    const model = chosenModel();
    modelIdNote.classList.remove('warn');

    if (raw === '') {
      const fallback = settings.model ? ` (${settings.model})` : '';
      modelIdNote.textContent = `Empty, so requests use the server default${fallback}.`;
      return;
    }

    if (!isValidModelId(model)) {
      modelIdNote.classList.add('warn');
      modelIdNote.textContent =
        'Not a model ID. Paste the slug itself, or a model page URL from openrouter.ai.';
      return;
    }

    // A URL is rewritten in place only on blur, so report the reading now.
    const prefix = model === raw ? '' : `Reads as ${model}. `;
    const known = allModels.find((entry) => entry.id.toLowerCase() === model.toLowerCase());

    if (known) {
      modelIdNote.textContent = `${prefix}${known.name} — ${priceLabel(known)}.`;
      return;
    }

    if (allModels.length === 0) {
      modelIdNote.textContent = `${prefix}Sent as written; the catalogue could not be checked.`;
      return;
    }

    // Deliberately a warning and not a refusal: an unlisted model is the reason
    // this field exists, but it is also how a typo reaches the provider.
    modelIdNote.classList.add('warn');
    modelIdNote.textContent =
      `${prefix}Not in the list above` +
      (looksLikeModelSlug(model) ? '' : ', and not shaped like vendor/model-name') +
      '. It is sent exactly as written, and a model without JSON mode will fail.';
  }

  function renderModelOptions() {
    const models = visibleModels();
    const selected = chosenModel() || settings.model || '';

    clear(modelSelect);

    if (models.length === 0) {
      const option = el('option', null, 'No models match that filter');
      option.disabled = true;
      modelSelect.appendChild(option);
      modelNote.textContent = '';
      return;
    }

    // A server default that is filtered out would otherwise look unavailable.
    let matched = false;
    for (const model of models) {
      const option = el('option', null, `${model.name} — ${priceLabel(model)}`);
      option.value = model.id;
      if (model.id === selected) {
        option.selected = true;
        matched = true;
      }
      modelSelect.appendChild(option);
    }
    if (!matched) modelSelect.selectedIndex = -1;

    const freeCount = allModels.filter((m) => m.free).length;
    modelNote.textContent =
      `${models.length} shown · ${freeCount} free of ${allModels.length} total. ` +
      'Only models supporting JSON mode are listed, because the analyzer requires it.';
  }

  async function loadModels() {
    try {
      const response = await fetch('/api/models');
      if (!response.ok) throw new Error(`status ${response.status}`);
      const body = await response.json();

      allModels = Array.isArray(body.models) ? body.models : [];

      clear(reasoningSelect);
      for (const effort of body.reasoningEfforts || ['none', 'low', 'medium', 'high']) {
        const option = el('option', null, effort);
        option.value = effort;
        if (effort === (userSettings.reasoningEffort || settings.reasoningEffort)) {
          option.selected = true;
        }
        reasoningSelect.appendChild(option);
      }

      // If the user's saved model is paid, start on a tier that shows it.
      const saved = allModels.find((m) => m.id === chosenModel());
      if (saved && !saved.free) setTier('paid');
      else renderModelOptions();

      if (body.stale) {
        modelNote.textContent =
          'Showing a cached or fallback model list — OpenRouter could not be reached.';
      }
    } catch {
      modelNote.textContent =
        'Could not load the model list; paste an ID below or keep the server default.';
    }

    // Runs either way: with no catalogue the field is the only way to choose.
    describeModel();
  }

  /** @param {string} next */
  function setTier(next) {
    tier = next;
    for (const segment of segments) {
      segment.classList.toggle('is-active', segment.dataset.tier === next);
    }
    renderModelOptions();
  }

  settingsToggle.addEventListener('click', () => toggleSettings());

  keyReveal.addEventListener('click', () => {
    const revealed = apiKeyInput.type === 'text';
    apiKeyInput.type = revealed ? 'password' : 'text';
    keyReveal.textContent = revealed ? 'Show' : 'Hide';
  });

  for (const segment of segments) {
    segment.addEventListener('click', () => setTier(segment.dataset.tier));
  }

  modelSearch.addEventListener('input', renderModelOptions);

  // The list is a picker for the ID field, not a second source of truth.
  modelSelect.addEventListener('change', () => {
    if (modelSelect.value === '') return;
    modelIdInput.value = modelSelect.value;
    describeModel();
  });

  modelIdInput.addEventListener('input', () => {
    // Re-render so the list highlights the typed model, or nothing at all.
    renderModelOptions();
    describeModel();
  });

  // On commit, replace a pasted URL with the ID it resolved to. Doing this while
  // typing would fight the caret; doing it only on save would hide the reading.
  modelIdInput.addEventListener('change', () => {
    const model = chosenModel();
    if (model !== '') modelIdInput.value = model;
    renderModelOptions();
    describeModel();
  });

  modelIdReset.addEventListener('click', () => {
    modelIdInput.value = '';
    renderModelOptions();
    describeModel();
    modelIdInput.focus();
  });

  settingsSave.addEventListener('click', () => {
    const model = chosenModel();

    // Refuse here rather than spend a round trip discovering the same 400.
    if (modelIdInput.value.trim() !== '' && !isValidModelId(model)) {
      describeModel();
      modelIdInput.focus();
      flashSettingsStatus('That model ID cannot be used.', true);
      return;
    }

    // Store the parsed form, and show it, so what was saved is never a mystery.
    modelIdInput.value = model;
    userSettings = {
      apiKey: apiKeyInput.value.trim(),
      model,
      reasoningEffort: reasoningSelect.value || '',
    };

    const saved = persistSettings();
    updateSettingsNote();
    updateFooter();

    if (!saved) {
      // Keep the panel open so the warning is actually readable.
      flashSettingsStatus('Saved for this page only — local storage is unavailable.', true);
      return;
    }

    // Nothing left to change, so get the panel out of the way. The confirmation
    // moves to the toggle button, which stays visible once the panel closes.
    toggleSettings(false);
    confirmOnToggle('Saved');
  });

  settingsClear.addEventListener('click', () => {
    userSettings.apiKey = '';
    apiKeyInput.value = '';
    persistSettings();
    updateSettingsNote();
    updateFooter();
    // Stay open: a key is now required before anything can be analyzed.
    flashSettingsStatus('Key cleared.');
    apiKeyInput.focus();
  });

  // Escape closes the panel, as expected of any overlay-like disclosure.
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !settingsPanel.hidden) {
      toggleSettings(false);
      settingsToggle.focus();
    }
  });

  // Clicking anywhere outside dismisses it too.
  document.addEventListener('click', (event) => {
    if (settingsPanel.hidden) return;
    if (settingsPanel.contains(event.target) || settingsToggle.contains(event.target)) return;
    toggleSettings(false);
  });

  // ---------------------------------------------------------------- request

  function stopTimer() {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }

  function setBusy(busy) {
    input.disabled = busy;
    button.textContent = busy ? 'Cancel' : 'Analyze';
    button.classList.toggle('cancel', busy);
  }

  async function submit() {
    const text = input.value;
    if (text.trim() === '') {
      showError('Enter at least one headline first.');
      return;
    }

    // Fail fast and point at Settings rather than making a doomed round trip.
    if (userSettings.apiKey.trim() === '' && !settings.serverKeyAvailable) {
      showError('Add your OpenRouter API key in Settings first.');
      toggleSettings(true);
      return;
    }

    const controller = new AbortController();
    pending = controller;
    setBusy(true);
    clear(resultEl);
    resultEl.hidden = true;

    const started = Date.now();
    const tick = () => {
      const elapsed = Math.round((Date.now() - started) / 1000);
      setStatus(`Analyzing… ${elapsed}s (free models can take a while)`, 'working');
    };
    tick();
    timer = setInterval(tick, 1000);

    const headers = { 'Content-Type': 'application/json' };
    // The key travels as a header, never inside the logged/echoed JSON body.
    if (userSettings.apiKey.trim() !== '') {
      headers['X-OpenRouter-Key'] = userSettings.apiKey.trim();
    }

    /** @type {Record<string, string>} */
    const options = {};
    if (userSettings.model) options.model = userSettings.model;
    if (userSettings.reasoningEffort) options.reasoningEffort = userSettings.reasoningEffort;

    try {
      const response = await fetch('/api/analyze', {
        method: 'POST',
        headers,
        body: JSON.stringify({ text, options }),
        signal: controller.signal,
      });

      const body = await response.json().catch(() => null);

      if (!response.ok || !body || body.ok !== true) {
        const error = (body && body.error) || {};
        showError(error.message || `The server responded with ${response.status}.`, error);
        // A credential problem is actionable right here.
        if (response.status === 401 || error.code === 'INVALID_API_KEY') {
          toggleSettings(true);
        }
        return;
      }

      hideStatus();
      renderResult(body);
    } catch (error) {
      if (error && error.name === 'AbortError') {
        setStatus('Cancelled.', 'info');
        return;
      }
      showError('The server could not be reached. Is it still running?');
    } finally {
      stopTimer();
      pending = null;
      setBusy(false);
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (pending) {
      // Aborting here also aborts the upstream provider call server-side.
      pending.abort();
      return;
    }
    submit();
  });

  // Cmd/Ctrl+Enter submits, which is the expected shortcut in a textarea.
  input.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      form.requestSubmit();
    }
  });

  async function loadHealth() {
    try {
      const response = await fetch('/api/health');
      if (!response.ok) return;
      const body = await response.json();

      settings = {
        maxHeadlines: body.maxHeadlines,
        lowPriorityThreshold: body.lowPriorityThreshold,
        serverKeyAvailable: Boolean(body.serverKeyAvailable),
        model: body.model,
        reasoningEffort: body.reasoningEffort,
      };
      hintEl.textContent = `up to ${body.maxHeadlines} lines · Ctrl+Enter to analyze`;
      // The footer is owned by updateFooter(), which knows the user's overrides.
    } catch {
      // The page is fully usable without these extras.
      hintEl.textContent = 'Ctrl+Enter to analyze';
    }
  }

  async function init() {
    loadStoredSettings();
    apiKeyInput.value = userSettings.apiKey;
    modelIdInput.value = userSettings.model;

    // Health first: it decides whether a key is mandatory.
    await loadHealth();
    updateSettingsNote();
    await loadModels();
    updateFooter();

    // Only intrude when there is genuinely nothing to analyze with. Otherwise
    // the panel stays collapsed and the footer reports the effective settings.
    if (userSettings.apiKey.trim() === '' && !settings.serverKeyAvailable) {
      toggleSettings(true);
      // Leave focus in the key field, which is the one thing that must be filled.
    } else {
      input.focus();
    }
  }

  init();
})();
