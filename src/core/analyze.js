'use strict';

/**
 * Interface-neutral analysis service.
 *
 * This is the seam that lets Slack and the web interface share one analysis
 * pipeline. It owns the orchestration that is *not* Slack-specific:
 *
 *   - splitting input into candidate headlines,
 *   - enforcing the per-request headline cap,
 *   - choosing single (deep note) vs bulk (ranking) mode,
 *   - running the work through a bounded-concurrency limiter,
 *   - dropping model-flagged non-headlines without ever returning nothing.
 *
 * It deliberately owns NO analysis logic and NO presentation logic. The
 * analysis lives in src/analyzer.js and stays the single source of truth; the
 * presentation lives in src/slack/format.js and src/web/public respectively.
 * Results are returned as plain data so each interface can render them its own
 * way.
 */

const { splitLines } = require('../util/text');
const { createLimiter } = require('../util/limiter');
const { AnalyzerError } = require('../util/errors');
const { Logger } = require('../util/logger');

/**
 * Codes for input the caller supplied incorrectly, as opposed to an upstream
 * provider failure. Transports use these to pick a 4xx instead of a 5xx.
 * @readonly
 */
const InputErrorCode = {
  EMPTY: 'EMPTY_INPUT',
  TOO_MANY_HEADLINES: 'TOO_MANY_HEADLINES',
};

/**
 * @param {object} deps
 * @param {{analyzeHeadline: Function, analyzeHeadlinesBulk: Function}} [deps.analyzer]
 *   The default engine. Optional because the web interface resolves an analyzer
 *   per request from the caller's own API key and model choice, and therefore
 *   may have no default at boot.
 * @param {object} deps.config Validated config from src/config.js.
 * @param {Logger} [deps.logger]
 * @param {{run: Function, pending: number, active: number}} [deps.limiter]
 *   Injectable so a process running both interfaces can share one global
 *   concurrency budget rather than doubling it.
 */
function createAnalysisService({ analyzer, config, logger, limiter }) {
  if (!config) throw new TypeError('createAnalysisService requires a config object');

  const log = logger ?? new Logger();
  const queue = limiter ?? createLimiter(config.analysis.maxConcurrent);
  const { maxHeadlinesPerMessage } = config.analysis;

  /**
   * Analyze a block of text containing one or more headlines.
   *
   * @param {string} text One headline per line.
   * @param {object} [options]
   * @param {AbortSignal} [options.signal] Aborts the upstream provider request,
   *   so a disconnected client stops costing credits.
   * @param {object} [options.analyzer] Per-request engine, used instead of the
   *   default. The concurrency limit still applies to it.
   * @returns {Promise<
   *   | {mode: 'single', headlines: string[], analysis: object, warnings: string[]}
   *   | {mode: 'bulk', headlines: string[], results: object[], warnings: string[]}
   * >}
   * @throws {AnalyzerError}
   */
  async function analyze(text, { signal, analyzer: requestAnalyzer } = {}) {
    const engine = requestAnalyzer ?? analyzer;
    if (!engine) {
      throw new TypeError('analyze requires an analyzer, either at construction or per request');
    }

    const headlines = splitLines(text);

    if (headlines.length === 0) {
      throw new AnalyzerError('analyze requires at least one non-empty line', {
        code: InputErrorCode.EMPTY,
        userMessage: 'there was no headline text to analyze',
      });
    }

    if (headlines.length > maxHeadlinesPerMessage) {
      throw new AnalyzerError(
        `received ${headlines.length} headlines, limit is ${maxHeadlinesPerMessage}`,
        {
          code: InputErrorCode.TOO_MANY_HEADLINES,
          userMessage:
            `that input has ${headlines.length} lines and I can analyze at most ` +
            `${maxHeadlinesPerMessage} at once`,
        }
      );
    }

    log.debug('analysis queued', { headlines: headlines.length, queued: queue.pending });

    return queue.run(async () => {
      const started = Date.now();

      if (headlines.length === 1) {
        const analysis = await engine.analyzeHeadline(headlines[0], { signal });
        log.info('single analysis complete', {
          isHeadline: analysis.is_headline !== false,
          importance: analysis.importance,
          category: analysis.category,
          durationMs: Date.now() - started,
        });
        return { mode: 'single', headlines, analysis, warnings: [] };
      }

      const { results, warnings } = await engine.analyzeHeadlinesBulk(headlines, { signal });

      // Drop lines the model flagged as non-headlines, but never end up with an
      // empty ranking just because the model was over-eager.
      const usable = results.filter((result) => result.is_headline !== false);
      const finalResults = usable.length > 0 ? usable : results;

      log.info('bulk analysis complete', {
        requested: headlines.length,
        returned: finalResults.length,
        warnings: warnings.length,
        durationMs: Date.now() - started,
      });

      return { mode: 'bulk', headlines, results: finalResults, warnings };
    });
  }

  return {
    analyze,
    get pending() {
      return queue.pending;
    },
    get active() {
      return queue.active;
    },
  };
}

module.exports = { createAnalysisService, InputErrorCode };
