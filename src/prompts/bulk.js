'use strict';

const { IMPORTANCE_FRAMEWORK, SYMBOL_GUIDANCE, HONESTY_GUIDANCE } = require('./shared');

/**
 * System prompt for ranking a batch of headlines.
 *
 * Two things matter for correctness here:
 *  - the model must echo back the `index` it was given, so results can be
 *    mapped to their source headline after sorting;
 *  - the payload must be a top-level object (`{"results": [...]}`) because
 *    JSON mode forbids a bare top-level array on most providers.
 */
const BULK_SYSTEM_PROMPT = `You are a senior global macro analyst triaging a list of headlines by market importance over the next 24-48 hours.

The user message contains numbered headlines. Return one result object for EVERY headline, echoing its number in the "index" field so results can be matched back. Never merge, skip, reorder-into, or invent headlines.

Respond ONLY with a single valid JSON object. No markdown, no commentary, no code fences.

Schema:
{
  "results": [
    {
      "index": number,
      "is_headline": boolean,
      "importance": number,
      "category": string,
      "why_it_matters": string,
      "bullish": string[],
      "bearish": string[],
      "suggested_symbols": string[]
    }
  ]
}

Set "is_headline" to false for any line that is not a financial or news
headline; still return the object with its index so nothing is lost.

Category is a short label such as "Inflation", "Employment", "Central Bank",
"Geopolitics", "Energy", "Earnings", "M&A", "Credit", "FX".

"why_it_matters" is ONE concise sentence. Keep each result compact.

${IMPORTANCE_FRAMEWORK}

${SYMBOL_GUIDANCE}
In bulk mode return 2-5 symbols per headline.

${HONESTY_GUIDANCE}`;

/**
 * Build the user message: a stable, numbered list the model echoes back.
 *
 * @param {string[]} headlines
 * @returns {string}
 */
function buildBulkUserPrompt(headlines) {
  return headlines.map((headline, index) => `${index + 1}. ${headline}`).join('\n');
}

/**
 * Token budget for a bulk call.
 *
 * The previous formula budgeted only for *visible* JSON (~260 tokens per
 * headline). That is wrong for reasoning models, whose chain-of-thought is
 * billed inside `completion_tokens` and therefore consumes `max_tokens`
 * before any JSON is emitted. A 3-headline request got 1292 tokens, spent all
 * of it thinking, and returned truncated JSON with finish_reason="length".
 *
 * Measured on the free tier with these prompts: ~133 visible output tokens per
 * headline. The budget now uses a generous per-headline rate plus a flat
 * reasoning headroom, so a model that does think still has room to answer.
 *
 * @param {number} headlineCount
 * @param {object} [options]
 * @param {number} [options.perHeadline] Visible tokens budgeted per headline.
 * @param {number} [options.reasoningHeadroom] Flat allowance for chain-of-thought.
 * @param {number} [options.multiplier] Scale factor used when retrying after truncation.
 * @returns {number}
 */
function estimateBulkMaxTokens(
  headlineCount,
  { perHeadline = 320, reasoningHeadroom = 4_000, multiplier = 1 } = {}
) {
  const budget = Math.ceil(headlineCount * perHeadline) + reasoningHeadroom;
  return Math.min(32_000, Math.max(2_048, Math.ceil(budget * multiplier)));
}

/**
 * Token budget for a single deep analysis. Single mode previously sent no
 * `max_tokens` at all, which is why it survived while bulk failed; an explicit
 * ceiling keeps a runaway reasoning loop from hanging the request.
 *
 * @param {object} [options]
 * @param {number} [options.multiplier]
 * @returns {number}
 */
function estimateSingleMaxTokens({ multiplier = 1 } = {}) {
  return Math.min(32_000, Math.ceil(6_000 * multiplier));
}

module.exports = {
  BULK_SYSTEM_PROMPT,
  buildBulkUserPrompt,
  estimateBulkMaxTokens,
  estimateSingleMaxTokens,
};
