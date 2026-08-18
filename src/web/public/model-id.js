'use strict';

/**
 * Model-ID parsing, shared verbatim by the browser and the server.
 *
 * The settings panel lists only models the analyzer can actually drive — JSON
 * mode plus text output — which is a minority of OpenRouter's catalogue. That is
 * the right default and the wrong ceiling: a model released after the cache was
 * filled, a preview whose metadata simply omits `response_format`, or anything
 * OpenRouter describes imprecisely is then unreachable from the UI even though
 * the account can use it. So the panel also accepts a model ID pasted straight
 * from openrouter.ai, and the list becomes a convenience rather than a gate.
 *
 * People paste whatever is in hand, which is usually the address bar rather than
 * a bare slug, so `parseModelId` reduces a model page URL to the `vendor/slug`
 * the API expects.
 *
 * This file is loaded twice on purpose, so the two ends cannot disagree about
 * what a model ID is: `require`d by src/web/analyzers.js, and served to the
 * browser as `/model-id.js`, where it attaches to `globalThis` instead.
 */

(function () {
  /**
   * Characters an OpenRouter slug may contain.
   *
   * Deliberately permissive about structure: vendors invent variant suffixes
   * (`:free`, `:nitro`, `:extended`) and the naming is theirs to change, so
   * anything harmless is forwarded and the provider is left to be the judge.
   * What the set excludes is what matters — whitespace, control characters and
   * anything that could break out of a header or a JSON field.
   */
  const MODEL_ID_PATTERN = /^[A-Za-z0-9_\-./:]{1,128}$/;

  /** The shape OpenRouter publishes today: `vendor/name` or `vendor/name:variant`. */
  const MODEL_SLUG_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?::[A-Za-z0-9._-]+)?$/;

  /**
   * Path segments that can precede a slug in a URL. `openrouter.ai/openai/gpt-4o`,
   * `openrouter.ai/models/openai/gpt-4o` and `openrouter.ai/api/v1/models/openai/gpt-4o`
   * all name the same model.
   */
  const URL_PREFIX_SEGMENTS = new Set(['api', 'v1', 'models', 'model', 'chat']);

  /** A URL, with or without a scheme, is the other thing people paste. */
  const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
  const OPENROUTER_HOST = /(^|\.)openrouter\.ai(\/|$)/i;

  /** Quotes and punctuation dragged along from docs, JSON snippets and chat. */
  const WRAPPING = /^["'`\s]+|["'`,;\s]+$/g;

  /**
   * Reduce a URL to the `vendor/slug` in its path.
   *
   * @param {string} value A URL, with or without a scheme.
   * @returns {string} The slug, or '' when the URL names no model.
   */
  function slugFromUrl(value) {
    let url;
    try {
      url = new URL(HAS_SCHEME.test(value) ? value : `https://${value}`);
    } catch {
      return '';
    }

    const parts = url.pathname.split('/').filter((part) => part !== '');
    while (parts.length > 0 && URL_PREFIX_SEGMENTS.has(parts[0].toLowerCase())) parts.shift();

    // A slug is exactly `vendor/name`; anything after it is a tab on the model
    // page (`/providers`, `/apps`), not part of the identifier.
    if (parts.length < 2) return '';
    const slug = `${parts[0]}/${parts[1]}`;

    // The free and paid pages of one model differ only by this query parameter,
    // while the API distinguishes them with a suffix on the slug.
    const variant = url.searchParams.get('variant');
    if (variant !== null && variant !== '' && !slug.includes(':')) return `${slug}:${variant}`;

    return slug;
  }

  /**
   * Normalize whatever was pasted into a bare model ID.
   *
   * Returns '' for anything that names no model, *including a URL that could not
   * be reduced to a slug*. That case cannot be passed through: a bare URL
   * happens to consist entirely of characters `MODEL_ID_PATTERN` allows, so
   * `https://openrouter.ai/models` would otherwise sail through validation and
   * be sent upstream as a model name.
   *
   * @param {unknown} raw
   * @returns {string}
   */
  function parseModelId(raw) {
    if (typeof raw !== 'string') return '';

    const trimmed = raw.replace(WRAPPING, '');
    if (trimmed === '') return '';

    if (HAS_SCHEME.test(trimmed) || OPENROUTER_HOST.test(trimmed)) return slugFromUrl(trimmed);

    // Not a URL, so hand it back for validation rather than guessing at it.
    return trimmed.replace(/^\/+/, '').replace(/\/+$/, '');
  }

  /**
   * Is this safe to forward as a model name? Shape only; whether the model
   * exists is the provider's answer to give.
   *
   * @param {unknown} value
   * @returns {boolean}
   */
  function isValidModelId(value) {
    return typeof value === 'string' && MODEL_ID_PATTERN.test(value);
  }

  /**
   * Does this look like a slug OpenRouter would publish? Advisory only — used to
   * warn in the UI, never to reject, because the naming convention is not ours.
   *
   * @param {unknown} value
   * @returns {boolean}
   */
  function looksLikeModelSlug(value) {
    return typeof value === 'string' && MODEL_SLUG_PATTERN.test(value);
  }

  const api = {
    parseModelId,
    isValidModelId,
    looksLikeModelSlug,
    MODEL_ID_PATTERN,
    MODEL_SLUG_PATTERN,
  };

  if (typeof module === 'object' && module !== null && module.exports) module.exports = api;
  else globalThis.ModelId = api;
})();
