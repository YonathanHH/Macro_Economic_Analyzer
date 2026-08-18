'use strict';

/**
 * OpenRouter model catalog for the settings panel.
 *
 * OpenRouter publishes its catalog at a public, unauthenticated endpoint, so no
 * key is needed to list models. Three things matter here:
 *
 *  1. **Compatibility filtering.** The analyzer always requests
 *     `response_format: {type: 'json_object'}`. Roughly a seventh of the
 *     catalogue does not support that parameter, and picking one of those is a
 *     guaranteed failure. Only models that support it and emit text are offered.
 *  2. **Free vs paid.** Determined from `pricing`, not from the `:free` suffix,
 *     because the suffix misses some genuinely free models.
 *  3. **Caching.** The catalogue barely changes, and the settings panel should
 *     not hit OpenRouter on every page load. A stale entry is served if a later
 *     refresh fails, and a small curated list is the last resort so the picker
 *     is never empty offline.
 */

const CATALOG_TTL_MS = 10 * 60 * 1000;
const CATALOG_TIMEOUT_MS = 10_000;

/**
 * Last-resort list used only when OpenRouter cannot be reached and nothing has
 * been cached. These are the models benchmarked against these prompts.
 */
const FALLBACK_MODELS = [
  {
    id: 'nvidia/nemotron-3-super-120b-a12b:free',
    name: 'NVIDIA: Nemotron 3 Super (free)',
    free: true,
    contextLength: 131072,
    promptPrice: 0,
    completionPrice: 0,
  },
  {
    id: 'openai/gpt-oss-20b:free',
    name: 'OpenAI: gpt-oss-20b (free)',
    free: true,
    contextLength: 131072,
    promptPrice: 0,
    completionPrice: 0,
  },
  {
    id: 'google/gemma-4-26b-a4b-it:free',
    name: 'Google: Gemma 4 26B A4B (free)',
    free: true,
    contextLength: 131072,
    promptPrice: 0,
    completionPrice: 0,
  },
  {
    id: 'nvidia/nemotron-nano-9b-v2:free',
    name: 'NVIDIA: Nemotron Nano 9B V2 (free)',
    free: true,
    contextLength: 131072,
    promptPrice: 0,
    completionPrice: 0,
  },
];

/**
 * @param {unknown} value
 * @returns {number}
 */
function toPrice(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

/**
 * Is this model usable by the analyzer at all?
 * @param {any} model
 * @returns {boolean}
 */
function isUsable(model) {
  const params = Array.isArray(model?.supported_parameters) ? model.supported_parameters : [];
  const outputs = Array.isArray(model?.architecture?.output_modalities)
    ? model.architecture.output_modalities
    : [];
  // JSON mode is mandatory; text output is what we parse.
  return params.includes('response_format') && outputs.includes('text');
}

/**
 * Reduce OpenRouter's verbose entries to what the picker needs. The full
 * payload is ~400 entries with long descriptions; this keeps it small.
 *
 * @param {any[]} raw
 * @returns {object[]}
 */
function normalizeModels(raw) {
  if (!Array.isArray(raw)) return [];

  return raw
    .filter((model) => typeof model?.id === 'string' && isUsable(model))
    .map((model) => {
      const promptPrice = toPrice(model.pricing?.prompt);
      const completionPrice = toPrice(model.pricing?.completion);
      return {
        id: model.id,
        name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
        // Free means genuinely zero on both sides, not merely tagged ":free".
        free: promptPrice === 0 && completionPrice === 0,
        contextLength: Number(model.context_length) || null,
        promptPrice,
        completionPrice,
      };
    })
    .sort((a, b) => {
      // Free first, then by name, so the cheapest options are the obvious ones.
      if (a.free !== b.free) return a.free ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
}

/**
 * Create the catalog reader.
 *
 * @param {object} deps
 * @param {object} deps.config
 * @param {object} deps.logger
 * @param {typeof fetch} [deps.fetchImpl] Injectable for tests.
 * @param {() => number} [deps.now] Injectable clock for tests.
 */
function createModelCatalog({ config, logger, fetchImpl = fetch, now = Date.now }) {
  /** @type {{models: object[], fetchedAt: number, stale: boolean} | undefined} */
  let cached;
  /** @type {Promise<object> | undefined} */
  let inFlight;

  const endpoint = `${config.openRouter.baseURL.replace(/\/+$/, '')}/models`;

  async function refresh() {
    const response = await fetchImpl(endpoint, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(`model catalog request failed with ${response.status}`);
    }

    const payload = await response.json();
    const models = normalizeModels(payload?.data);
    if (models.length === 0) throw new Error('model catalog contained no usable models');

    return { models, fetchedAt: now(), stale: false };
  }

  /**
   * @param {{force?: boolean}} [options]
   * @returns {Promise<{models: object[], fetchedAt: number, stale: boolean}>}
   */
  async function list({ force = false } = {}) {
    const fresh = cached && now() - cached.fetchedAt < CATALOG_TTL_MS;
    if (fresh && !force) return cached;

    // Collapse concurrent refreshes into one upstream request.
    if (!inFlight) {
      inFlight = refresh()
        .then((result) => {
          cached = result;
          logger.debug('model catalog refreshed', { models: result.models.length });
          return result;
        })
        .catch((error) => {
          logger.warn('could not refresh the model catalog', { error });

          if (cached) {
            // Serving a stale list beats breaking the settings panel.
            cached = { ...cached, stale: true };
            return cached;
          }
          return { models: FALLBACK_MODELS, fetchedAt: now(), stale: true };
        })
        .finally(() => {
          inFlight = undefined;
        });
    }

    return inFlight;
  }

  return { list, endpoint };
}

module.exports = {
  createModelCatalog,
  normalizeModels,
  isUsable,
  FALLBACK_MODELS,
  CATALOG_TTL_MS,
};
