'use strict';

const { OpenAI } = require('openai');

const { SINGLE_SYSTEM_PROMPT } = require('./prompts/single');
const {
  BULK_SYSTEM_PROMPT,
  buildBulkUserPrompt,
  estimateBulkMaxTokens,
  estimateSingleMaxTokens,
} = require('./prompts/bulk');
const { extractJson } = require('./util/json');
const { AnalyzerError, toAnalyzerError } = require('./util/errors');
const { Logger } = require('./util/logger');

/** Category label used when the model omits one on a valid result. */
const DEFAULT_CATEGORY = 'Uncategorized';

/**
 * Coerce a model-supplied importance into a number in [0, 10].
 * Decimals are legal in both single and bulk mode; the old bulk path rejected
 * them outright and discarded the whole batch as a result.
 *
 * @param {unknown} value
 * @returns {number | null}
 */
function normalizeImportance(value) {
  const num = typeof value === 'string' ? Number(value.trim()) : value;
  if (typeof num !== 'number' || !Number.isFinite(num)) return null;
  return Math.min(10, Math.max(0, num));
}

/**
 * Keep only non-empty strings from a possibly-malformed array field.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
function normalizeStringArray(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function normalizeString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

class Analyzer {
  /**
   * @param {object} options
   * @param {object} options.config Validated config from src/config.js.
   * @param {Logger} [options.logger]
   * @param {{chat: {completions: {create: Function}}}} [options.client]
   *   Injectable OpenAI-compatible client. Tests pass a stub; production lets
   *   the constructor build a real one. This is what makes the analyzer
   *   testable without network access or API credits.
   */
  constructor({ config, logger, client }) {
    if (!config) throw new TypeError('Analyzer requires a config object');

    this.config = config;
    this.logger = logger ?? new Logger();
    this.model = config.openRouter.model;
    this.bulkModel = config.openRouter.bulkModel ?? config.openRouter.model;
    this.reasoningEffort = config.openRouter.reasoningEffort ?? 'none';

    this.client =
      client ??
      new OpenAI({
        baseURL: config.openRouter.baseURL,
        apiKey: config.openRouter.apiKey,
        // The SDK aborts the underlying request on timeout. The previous
        // Promise.race left the request running (and billable) after it lost.
        timeout: config.openRouter.timeoutMs,
        maxRetries: config.openRouter.maxRetries,
        defaultHeaders: {
          // OpenRouter uses these for attribution and rate-limit tiering.
          ...(config.openRouter.siteUrl ? { 'HTTP-Referer': config.openRouter.siteUrl } : {}),
          'X-Title': config.openRouter.appTitle,
        },
      });
  }

  /**
   * OpenRouter's unified reasoning control. Omitted entirely when set to
   * "none" so models without reasoning support are unaffected.
   *
   * Bulk triage in particular needs almost no deliberation, and capping effort
   * is what keeps chain-of-thought from eating the whole token budget.
   *
   * @returns {object}
   */
  #reasoningParam() {
    if (!this.reasoningEffort || this.reasoningEffort === 'none') return {};
    return { reasoning: { effort: this.reasoningEffort } };
  }

  /**
   * Issue a chat completion and return the raw assistant text.
   *
   * @param {object} params
   * @param {object} [options]
   * @param {AbortSignal} [options.signal]
   * @param {string} [options.model]
   * @returns {Promise<{content: string, finishReason: string | undefined}>}
   */
  async #complete(params, { signal, model } = {}) {
    const resolvedModel = model ?? this.model;
    let completion;
    try {
      completion = await this.client.chat.completions.create(
        { model: resolvedModel, ...params },
        signal ? { signal } : undefined
      );
    } catch (error) {
      // toAnalyzerError keeps .status/.code, which the old code destroyed by
      // rewrapping in a bare Error.
      throw toAnalyzerError(error);
    }

    // OpenRouter can return HTTP 200 with an error envelope in the body.
    const envelopeError = completion?.error;
    if (envelopeError) {
      throw new AnalyzerError(
        `provider returned an error envelope: ${envelopeError.message ?? 'unknown'}`,
        {
          status: typeof envelopeError.code === 'number' ? envelopeError.code : undefined,
          userMessage: 'the analysis provider rejected the request',
        }
      );
    }

    const choice = completion?.choices?.[0];
    if (!choice) {
      throw new AnalyzerError('provider response contained no choices', {
        userMessage: 'the analysis service returned an empty response',
        retryable: true,
      });
    }

    const finishReason = choice.finish_reason;
    const content = choice.message?.content;

    if (typeof content !== 'string' || content.trim() === '') {
      // Empty content with finish_reason "length" means the model spent its
      // entire budget on reasoning tokens before emitting anything.
      const exhausted = finishReason === 'length';
      throw new AnalyzerError(
        `provider returned empty content (finish_reason=${finishReason ?? 'unknown'})`,
        {
          userMessage: exhausted
            ? 'the model used its whole token budget before answering'
            : 'the analysis service returned an empty response',
          code: exhausted ? 'TOKEN_BUDGET_EXHAUSTED' : undefined,
          retryable: true,
        }
      );
    }

    const usage = completion?.usage;
    this.logger.debug('completion received', {
      model: resolvedModel,
      finishReason,
      outputTokens: usage?.completion_tokens,
      reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens,
    });

    return { content, finishReason };
  }

  /**
   * Request JSON, and retry once with a larger budget when the first attempt is
   * cut off mid-payload.
   *
   * Truncation is recoverable and was previously fatal: a single `length`
   * finish discarded an entire bulk batch.
   *
   * @param {object} options
   * @param {object[]} options.messages
   * @param {(multiplier: number) => number} options.budget
   * @param {'object' | 'array'} options.expect
   * @param {string} options.model
   * @param {AbortSignal} [options.signal]
   * @param {string} options.label
   * @returns {Promise<any>}
   */
  async #completeJson({ messages, budget, expect, model, signal, label }) {
    let lastError;
    const multipliers = [1, 2];

    for (let attempt = 0; attempt < multipliers.length; attempt += 1) {
      const isFinalAttempt = attempt === multipliers.length - 1;
      const maxTokens = budget(multipliers[attempt]);
      let result;

      try {
        result = await this.#complete(
          {
            messages,
            response_format: { type: 'json_object' },
            temperature: this.config.openRouter.temperature,
            max_tokens: maxTokens,
            ...this.#reasoningParam(),
          },
          { signal, model }
        );
      } catch (error) {
        // A budget-exhausted response is worth one more try with more room.
        if (error?.code === 'TOKEN_BUDGET_EXHAUSTED' && !isFinalAttempt) {
          lastError = error;
          this.logger.warn('model exhausted its token budget; retrying with a larger one', {
            model,
            maxTokens,
          });
          continue;
        }
        throw error;
      }

      if (result.finishReason === 'length') {
        this.logger.warn('model response hit the token limit; JSON may be truncated', {
          model,
          maxTokens,
        });
      }

      try {
        return extractJson(result.content, { expect });
      } catch (error) {
        lastError = error;
        const truncated = result.finishReason === 'length' || /cut off/.test(error.message);

        if (truncated && !isFinalAttempt) {
          this.logger.warn('retrying after a truncated response', {
            model,
            previousMaxTokens: maxTokens,
          });
          continue;
        }

        // A non-truncation parse failure will not improve with more tokens.
        if (!truncated) {
          throw new AnalyzerError(`could not read the ${label}: ${error.message}`, {
            userMessage: 'the analysis service returned a response I could not read',
            cause: error,
          });
        }
      }
    }

    throw new AnalyzerError(
      `could not read the ${label} after retrying: ${lastError?.message ?? 'unknown'}`,
      {
        userMessage: 'the analysis service kept returning an incomplete response',
        cause: lastError,
      }
    );
  }

  /**
   * Deep analysis of a single headline.
   *
   * @param {string} headline
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<object>} `{ is_headline: false }` or a full analysis.
   * @throws {AnalyzerError}
   */
  async analyzeHeadline(headline, { signal } = {}) {
    if (typeof headline !== 'string' || headline.trim() === '') {
      throw new AnalyzerError('analyzeHeadline requires a non-empty headline', {
        userMessage: 'there was no headline text to analyze',
      });
    }

    const parsed = await this.#completeJson({
      messages: [
        { role: 'system', content: SINGLE_SYSTEM_PROMPT },
        { role: 'user', content: headline.trim() },
      ],
      budget: (multiplier) => estimateSingleMaxTokens({ multiplier }),
      expect: 'object',
      model: this.model,
      signal,
      label: 'model response',
    });

    return this.#normalizeSingle(parsed, headline);
  }

  /**
   * Validate and normalize a single-headline payload.
   *
   * @param {any} parsed
   * @param {string} headline
   * @returns {object}
   */
  #normalizeSingle(parsed, headline) {
    if (parsed?.is_headline === false) return { is_headline: false, headline };

    // Treat a missing is_headline as true when the rest of the payload looks
    // like a real analysis; models occasionally omit the flag.
    const looksLikeAnalysis =
      parsed?.importance !== undefined || parsed?.analyst_detail !== undefined;
    if (parsed?.is_headline !== true && !looksLikeAnalysis) {
      throw new AnalyzerError('response missing is_headline and any analysis fields', {
        userMessage: 'the analysis service returned an incomplete response',
      });
    }

    const importance = normalizeImportance(parsed.importance);
    if (importance === null) {
      throw new AnalyzerError('response missing a numeric importance field', {
        userMessage: 'the analysis service returned an incomplete response',
      });
    }

    const analystDetail = normalizeString(parsed.analyst_detail);
    if (analystDetail === '') {
      throw new AnalyzerError('response missing a non-empty analyst_detail field', {
        userMessage: 'the analysis service returned an incomplete response',
      });
    }

    const movement =
      parsed.potential_market_movement && typeof parsed.potential_market_movement === 'object'
        ? parsed.potential_market_movement
        : {};

    return {
      is_headline: true,
      headline,
      importance,
      category: normalizeString(parsed.category) || DEFAULT_CATEGORY,
      analyst_detail: analystDetail,
      potential_market_movement: {
        bullish: normalizeStringArray(movement.bullish),
        bearish: normalizeStringArray(movement.bearish),
        neutral_or_mixed: normalizeStringArray(movement.neutral_or_mixed),
        analysis: normalizeString(movement.analysis),
      },
      suggested_symbols: normalizeStringArray(parsed.suggested_symbols),
    };
  }

  /**
   * Rank a batch of headlines.
   *
   * Large requests are split into sub-batches so that one truncated response
   * cannot destroy an entire ranking, and so each request keeps a generous
   * token budget. Sub-batches run sequentially to stay friendly to free-tier
   * rate limits.
   *
   * Returns results paired with the headline they describe. Malformed entries
   * are dropped and reported in `warnings` rather than throwing away the entire
   * batch, which is what the previous implementation did on the first bad item.
   *
   * @param {string[]} headlines
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<{results: object[], warnings: string[]}>}
   * @throws {AnalyzerError} only when the whole call or payload is unusable
   */
  async analyzeHeadlinesBulk(headlines, { signal } = {}) {
    if (!Array.isArray(headlines) || headlines.length === 0) {
      throw new AnalyzerError('analyzeHeadlinesBulk requires a non-empty array', {
        userMessage: 'there were no headlines to analyze',
      });
    }

    const batchSize = this.config.analysis?.bulkBatchSize ?? headlines.length;
    /** @type {object[]} */
    const allResults = [];
    /** @type {string[]} */
    const allWarnings = [];
    /** @type {AnalyzerError | undefined} */
    let lastFailure;

    for (let offset = 0; offset < headlines.length; offset += batchSize) {
      const batch = headlines.slice(offset, offset + batchSize);

      try {
        const { results, warnings } = await this.#analyzeBatch(batch, signal);
        // Re-base indexes onto the full request so sorting stays stable.
        for (const result of results) {
          allResults.push({ ...result, index: result.index + offset });
        }
        allWarnings.push(...warnings);
      } catch (error) {
        // One failed sub-batch should not discard the ones that succeeded.
        lastFailure = toAnalyzerError(error);
        allWarnings.push(
          `${batch.length} headline(s) could not be analyzed (${lastFailure.userMessage})`
        );
        this.logger.warn('bulk sub-batch failed', {
          offset,
          size: batch.length,
          error: lastFailure,
        });
      }
    }

    if (allResults.length === 0) {
      throw (
        lastFailure ??
        new AnalyzerError(`bulk request yielded no usable results: ${allWarnings.join('; ')}`, {
          userMessage: 'none of those headlines could be analyzed',
        })
      );
    }

    // Stable sort: importance descending, original order as the tiebreak.
    allResults.sort((a, b) => b.importance - a.importance || a.index - b.index);

    if (allWarnings.length > 0) {
      this.logger.warn('bulk analysis completed with warnings', {
        warnings: allWarnings,
        returned: allResults.length,
        requested: headlines.length,
      });
    }

    return { results: allResults, warnings: allWarnings };
  }

  /**
   * Analyze one sub-batch. Indexes in the returned results are local to
   * `headlines`.
   *
   * @param {string[]} headlines
   * @param {AbortSignal} [signal]
   * @returns {Promise<{results: object[], warnings: string[]}>}
   */
  async #analyzeBatch(headlines, signal) {
    const parsed = await this.#completeJson({
      messages: [
        { role: 'system', content: BULK_SYSTEM_PROMPT },
        { role: 'user', content: buildBulkUserPrompt(headlines) },
      ],
      budget: (multiplier) => estimateBulkMaxTokens(headlines.length, { multiplier }),
      expect: 'array',
      model: this.bulkModel,
      signal,
      label: 'bulk response',
    });

    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.results)
        ? parsed.results
        : Array.isArray(parsed?.headlines)
          ? parsed.headlines
          : null;

    if (!items) {
      throw new AnalyzerError('bulk response contained no results array', {
        userMessage: 'the analysis service returned an unexpected response shape',
      });
    }

    /** @type {string[]} */
    const warnings = [];
    /** @type {object[]} */
    const results = [];
    /** @type {Set<number>} */
    const usedIndexes = new Set();

    items.forEach((item, position) => {
      if (!item || typeof item !== 'object') {
        warnings.push(`result ${position + 1} was not an object`);
        return;
      }

      // Prefer the echoed index; fall back to array position so a model that
      // ignores the instruction still produces usable output.
      const rawIndex = normalizeImportance(item.index);
      let zeroBased = rawIndex !== null && Number.isInteger(rawIndex) ? rawIndex - 1 : position;
      if (zeroBased < 0 || zeroBased >= headlines.length || usedIndexes.has(zeroBased)) {
        if (position < headlines.length && !usedIndexes.has(position)) {
          zeroBased = position;
        } else {
          warnings.push(`result ${position + 1} referenced an unknown headline`);
          return;
        }
      }

      const importance = normalizeImportance(item.importance);
      if (importance === null) {
        warnings.push(`"${headlines[zeroBased]}" had no usable importance score`);
        return;
      }

      const whyItMatters = normalizeString(item.why_it_matters);
      if (whyItMatters === '') {
        warnings.push(`"${headlines[zeroBased]}" had no explanation`);
        return;
      }

      usedIndexes.add(zeroBased);
      results.push({
        index: zeroBased,
        // Pairing the headline to its result is what makes the Slack output
        // readable; previously the ranking showed a category with no headline.
        headline: headlines[zeroBased],
        is_headline: item.is_headline !== false,
        importance,
        category: normalizeString(item.category) || DEFAULT_CATEGORY,
        why_it_matters: whyItMatters,
        bullish: normalizeStringArray(item.bullish),
        bearish: normalizeStringArray(item.bearish),
        suggested_symbols: normalizeStringArray(item.suggested_symbols),
      });
    });

    const missing = headlines.filter((_, index) => !usedIndexes.has(index));
    if (missing.length > 0) {
      warnings.push(
        `${missing.length} of ${headlines.length} headline(s) were not returned by the model`
      );
    }

    if (results.length === 0) {
      throw new AnalyzerError(`bulk response yielded no usable results: ${warnings.join('; ')}`, {
        userMessage: 'none of those headlines could be analyzed',
      });
    }

    return { results, warnings };
  }
}

module.exports = Analyzer;
module.exports.normalizeImportance = normalizeImportance;
module.exports.normalizeStringArray = normalizeStringArray;
