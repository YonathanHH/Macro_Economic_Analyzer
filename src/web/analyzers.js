'use strict';

/**
 * Per-request analyzer resolution for the web interface.
 *
 * The Slack bot has exactly one credential and one model, fixed at boot. The
 * web interface does not: each visitor supplies their own OpenRouter key and
 * picks their own model in the settings panel. This module turns that
 * per-request choice into an `Analyzer` instance.
 *
 * It creates no second analysis pipeline. `src/analyzer.js` remains the single
 * source of truth; all this does is construct it with a derived config.
 *
 * Instances are cached because constructing one builds an HTTP client, and a
 * user analyzing ten headlines in a row should reuse it. The cache is keyed on a
 * SHA-256 hash of the credential, never the credential itself, so a heap dump or
 * an accidental log of the cache keys cannot reveal a key.
 */

const { createHash } = require('node:crypto');

const Analyzer = require('../analyzer');
const { AnalyzerError } = require('../util/errors');
const { REASONING_EFFORTS } = require('../config');
// Served to the browser as /model-id.js as well, so the settings panel and this
// validator cannot disagree about what a model ID is.
const { parseModelId, isValidModelId } = require('./public/model-id');

/** Plenty for a local tool; bounded so a hostile client cannot grow it. */
const MAX_CACHED_ANALYZERS = 16;

/** OpenRouter keys look like `sk-or-v1-…`; stay loose in case that changes. */
const API_KEY_PATTERN = /^[A-Za-z0-9_\-.]{16,256}$/;

/**
 * Validate a client-supplied API key's *shape* only. The value itself is never
 * logged and never echoed back.
 *
 * @param {unknown} value
 * @returns {string | undefined}
 * @throws {AnalyzerError} when present but obviously malformed
 */
function normalizeApiKey(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') {
    throw new AnalyzerError('api key was not a string', {
      code: 'INVALID_API_KEY',
      userMessage: 'that API key is not valid',
    });
  }

  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (!API_KEY_PATTERN.test(trimmed)) {
    // Deliberately vague and never quoting the value.
    throw new AnalyzerError('api key failed shape validation', {
      code: 'INVALID_API_KEY',
      userMessage: 'that API key does not look like an OpenRouter key',
    });
  }
  return trimmed;
}

/**
 * Validate and normalize a client-supplied model choice.
 *
 * The value may be a slug or a model page URL copied from openrouter.ai, which
 * the settings panel offers so that a model the catalogue filters out is still
 * reachable. A URL that names no model is rejected rather than forwarded: see
 * `parseModelId` in ./public/model-id.js for why that case cannot be passed
 * through.
 *
 * @param {unknown} value
 * @param {string} label
 * @returns {string | undefined}
 */
function normalizeModel(value, label = 'model') {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') {
    throw new AnalyzerError(`${label} was not a string`, {
      code: 'INVALID_MODEL',
      userMessage: `that ${label} name is not valid`,
    });
  }
  if (value.trim() === '') return undefined;

  const model = parseModelId(value);
  if (!isValidModelId(model)) {
    throw new AnalyzerError(`${label} failed shape validation`, {
      code: 'INVALID_MODEL',
      userMessage: `that ${label} name is not valid — use a slug such as vendor/model-name`,
    });
  }
  return model;
}

/**
 * @param {unknown} value
 * @returns {string | undefined}
 */
function normalizeReasoningEffort(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const effort = String(value).toLowerCase();
  if (!REASONING_EFFORTS.includes(effort)) {
    throw new AnalyzerError(`unknown reasoning effort "${effort}"`, {
      code: 'INVALID_REASONING_EFFORT',
      userMessage: `reasoning effort must be one of ${REASONING_EFFORTS.join(', ')}`,
    });
  }
  return effort;
}

/**
 * Validate and normalize the whole per-request settings object.
 *
 * The credential is passed separately from `raw` rather than merged into it by
 * the caller: merging first would spread an array or other non-object into `{}`
 * and silently accept a malformed payload instead of rejecting it.
 *
 * @param {unknown} [raw] The client's `options` object, unvalidated.
 * @param {unknown} [apiKey] Credential from the request header.
 * @returns {{apiKey?: string, model?: string, bulkModel?: string, reasoningEffort?: string}}
 */
function normalizeOverrides(raw = {}, apiKey) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AnalyzerError('options was not an object', {
      code: 'INVALID_OPTIONS',
      userMessage: 'the request options must be an object',
    });
  }

  return {
    apiKey: normalizeApiKey(apiKey ?? raw.apiKey),
    model: normalizeModel(raw.model),
    bulkModel: normalizeModel(raw.bulkModel, 'bulk model'),
    reasoningEffort: normalizeReasoningEffort(raw.reasoningEffort),
  };
}

/**
 * Build a config whose openRouter section reflects the request's overrides.
 * The `analysis`, `web` and `slack` sections are shared by reference and stay
 * frozen, so nothing a client sends can influence them.
 *
 * @param {object} config
 * @param {object} overrides
 * @returns {object}
 */
function deriveConfig(config, overrides) {
  const openRouter = Object.freeze({
    ...config.openRouter,
    apiKey: overrides.apiKey ?? config.openRouter.apiKey,
    model: overrides.model ?? config.openRouter.model,
    // A single model choice drives both modes, matching how OPENROUTER_MODEL
    // already defaults OPENROUTER_BULK_MODEL.
    bulkModel: overrides.bulkModel ?? overrides.model ?? config.openRouter.bulkModel,
    reasoningEffort: overrides.reasoningEffort ?? config.openRouter.reasoningEffort,
  });

  return Object.freeze({ ...config, openRouter });
}

/**
 * @param {string} value
 * @returns {string}
 */
function fingerprint(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

/**
 * Create the resolver.
 *
 * @param {object} deps
 * @param {object} deps.config Base config from src/config.js.
 * @param {object} deps.logger
 * @param {object} [deps.client] Injectable provider client for tests. When
 *   supplied it is used for every resolved analyzer, bypassing credentials.
 * @param {typeof Analyzer} [deps.AnalyzerClass] Injectable for tests.
 */
function createAnalyzerResolver({ config, logger, client, AnalyzerClass = Analyzer }) {
  if (!config) throw new TypeError('createAnalyzerResolver requires a config object');

  /** @type {Map<string, Analyzer>} */
  const cache = new Map();

  /** Whether the operator's own key may serve browser requests. */
  const serverKeyUsable = Boolean(config.openRouter.apiKey) && !config.web.requireUserApiKey;

  /**
   * @param {object} [overrides] Already normalized by `normalizeOverrides`.
   * @returns {{analyzer: Analyzer, model: string, usingServerKey: boolean}}
   * @throws {AnalyzerError} when no usable credential is available
   */
  function resolve(overrides = {}) {
    const apiKey = overrides.apiKey ?? (serverKeyUsable ? config.openRouter.apiKey : undefined);

    // In tests a stub client stands in for credentials entirely.
    if (!apiKey && !client) {
      throw new AnalyzerError('no OpenRouter API key available for this request', {
        code: 'API_KEY_REQUIRED',
        userMessage: 'no OpenRouter API key is configured — open Settings and add your own key',
      });
    }

    const effective = deriveConfig(config, { ...overrides, apiKey });
    const cacheKey = [
      apiKey ? fingerprint(apiKey) : 'stub',
      effective.openRouter.model,
      effective.openRouter.bulkModel,
      effective.openRouter.reasoningEffort,
    ].join('|');

    let analyzer = cache.get(cacheKey);
    if (analyzer) {
      // Refresh recency so the cache behaves as an LRU.
      cache.delete(cacheKey);
      cache.set(cacheKey, analyzer);
    } else {
      analyzer = new AnalyzerClass({
        config: effective,
        logger: logger.child({ component: 'analyzer', model: effective.openRouter.model }),
        client,
      });
      cache.set(cacheKey, analyzer);

      while (cache.size > MAX_CACHED_ANALYZERS) {
        const oldest = cache.keys().next();
        if (oldest.done) break;
        cache.delete(oldest.value);
      }
    }

    return {
      analyzer,
      model: effective.openRouter.model,
      usingServerKey: !overrides.apiKey,
    };
  }

  return {
    resolve,
    /** True when a browser can analyze without supplying its own key. */
    get serverKeyUsable() {
      return serverKeyUsable;
    },
    get size() {
      return cache.size;
    },
  };
}

module.exports = {
  createAnalyzerResolver,
  normalizeOverrides,
  normalizeApiKey,
  normalizeModel,
  normalizeReasoningEffort,
  deriveConfig,
  MAX_CACHED_ANALYZERS,
};
