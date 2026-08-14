'use strict';

const { randomUUID } = require('node:crypto');

/**
 * Error type for analysis failures.
 *
 * The previous implementation rewrapped every failure in a bare `new Error()`,
 * which discarded the HTTP status. Callers then read `error.status` and always
 * saw `undefined`. This class preserves the status and the original cause, and
 * carries a separate operator-safe `userMessage` so raw provider text (which
 * can embed URLs or key fragments) is never posted to Slack.
 */
class AnalyzerError extends Error {
  /**
   * @param {string} message Internal message, safe for logs (still redacted).
   * @param {object} [options]
   * @param {string} [options.userMessage] Text safe to show a Slack user.
   * @param {number} [options.status] HTTP status when known.
   * @param {string} [options.code] Machine-readable code.
   * @param {boolean} [options.retryable]
   * @param {unknown} [options.cause]
   */
  constructor(message, { userMessage, status, code, retryable = false, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'AnalyzerError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.userMessage = userMessage ?? 'The analysis service returned an unexpected response.';
    /** Short correlation ID so a Slack reply can be matched to a log line. */
    this.errorId = randomUUID().slice(0, 8);
  }
}

/**
 * Convert an unknown thrown value into an AnalyzerError, preserving whatever
 * status/code information the OpenAI SDK attached.
 *
 * @param {unknown} error
 * @returns {AnalyzerError}
 */
function toAnalyzerError(error) {
  if (error instanceof AnalyzerError) return error;

  const err = /** @type {Record<string, any>} */ (error && typeof error === 'object' ? error : {});
  const status = typeof err.status === 'number' ? err.status : undefined;
  const code = typeof err.code === 'string' ? err.code : undefined;
  const message = typeof err.message === 'string' ? err.message : String(error);

  const isAbort = code === 'ABORT_ERR' || err.name === 'AbortError' || /timed? ?out/i.test(message);
  const isNetwork =
    code === 'ECONNRESET' ||
    code === 'ENOTFOUND' ||
    code === 'ETIMEDOUT' ||
    code === 'EAI_AGAIN' ||
    err.name === 'APIConnectionError';

  let userMessage = 'The analysis service returned an unexpected response.';
  let retryable = false;

  if (isAbort) {
    userMessage = 'the analysis timed out';
    retryable = true;
  } else if (isNetwork) {
    userMessage = 'the analysis service could not be reached';
    retryable = true;
  } else if (status === 429) {
    userMessage = 'the analysis service is rate limited right now';
    retryable = true;
  } else if (status === 401 || status === 403) {
    userMessage = 'the analysis service rejected our credentials';
  } else if (status === 402) {
    userMessage = 'the analysis account is out of credits';
  } else if (status !== undefined && status >= 500) {
    userMessage = 'the analysis service is temporarily unavailable';
    retryable = true;
  }

  return new AnalyzerError(message, { userMessage, status, code, retryable, cause: error });
}

module.exports = { AnalyzerError, toAnalyzerError };
