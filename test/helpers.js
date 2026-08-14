'use strict';

const { loadConfig } = require('../src/config');
const { Logger } = require('../src/util/logger');

/** A complete, valid environment for tests. */
const BASE_ENV = {
  SLACK_BOT_TOKEN: 'xoxb-test-token-value',
  SLACK_APP_TOKEN: 'xapp-1-test-token-value',
  OPENROUTER_API_KEY: 'sk-or-v1-test-key-value',
  SLACK_CHANNEL_ID: 'C0123456789',
  LOG_LEVEL: 'silent',
  OPENROUTER_REASONING_EFFORT: 'none',
};

/**
 * @param {Record<string, string | undefined>} [overrides]
 * @returns {Readonly<object>}
 */
function testConfig(overrides = {}) {
  return loadConfig({ ...BASE_ENV, ...overrides });
}

/** A logger that produces no output during tests. */
function silentLogger() {
  return new Logger({ level: 'silent' });
}

/**
 * Build a chat-completion payload shaped like the OpenAI SDK's response.
 *
 * @param {string} content
 * @param {string} [finishReason]
 */
function completion(content, finishReason = 'stop') {
  return { choices: [{ message: { content }, finish_reason: finishReason }] };
}

/**
 * Stub OpenAI-compatible client. Queue responses (or Errors to throw) and
 * inspect `client.calls` afterwards.
 *
 * @param {Array<object | Error>} responses
 */
function stubClient(responses) {
  const queue = [...responses];
  /** @type {Array<{params: any, options: any}>} */
  const calls = [];

  return {
    calls,
    chat: {
      completions: {
        async create(params, options) {
          calls.push({ params, options });
          const next = queue.shift();
          if (next === undefined) throw new Error('stubClient: no queued response');
          if (next instanceof Error) throw next;
          return next;
        },
      },
    },
  };
}

/**
 * Build an error shaped like an OpenAI SDK APIError.
 *
 * @param {number} status
 * @param {string} [message]
 */
function apiError(status, message = 'upstream failure') {
  const error = new Error(message);
  // @ts-expect-error - mirroring the SDK's shape
  error.status = status;
  return error;
}

/** Collect Slack `say` calls. */
function stubSay() {
  /** @type {any[]} */
  const calls = [];
  const say = async (payload) => {
    calls.push(payload);
    return { ok: true };
  };
  say.calls = calls;
  return say;
}

/**
 * A valid single-headline analysis payload as the model would return it.
 * @param {Record<string, unknown>} [overrides]
 */
function validSinglePayload(overrides = {}) {
  return {
    is_headline: true,
    importance: 8.4,
    category: 'Inflation',
    analyst_detail: 'First paragraph of detail.\n\nSecond paragraph of detail.',
    potential_market_movement: {
      bullish: ['US Treasury yields: higher', 'USD'],
      bearish: ['SPX', 'Gold'],
      neutral_or_mixed: ['Crude oil'],
      analysis: 'Hotter inflation pushes back rate-cut pricing.',
    },
    suggested_symbols: ['DXY', 'US10Y', 'SPX'],
    ...overrides,
  };
}

module.exports = {
  BASE_ENV,
  testConfig,
  silentLogger,
  completion,
  stubClient,
  apiError,
  stubSay,
  validSinglePayload,
};
