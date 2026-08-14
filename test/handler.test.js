'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createMessageHandler } = require('../src/slack/handler');
const { AnalyzerError } = require('../src/util/errors');
const { testConfig, silentLogger, stubSay, validSinglePayload } = require('./helpers');

const BOT_USER_ID = 'U0BOTBOT';
const CHANNEL = 'C0123456789';

/**
 * @param {object} [options]
 * @param {object} [options.analyzer]
 * @param {Record<string, string | undefined>} [options.env]
 */
function makeHandler({ analyzer, env = {} } = {}) {
  /** @type {{single: string[], bulk: string[][]}} */
  const calls = { single: [], bulk: [] };

  const defaultAnalyzer = {
    async analyzeHeadline(headline) {
      calls.single.push(headline);
      return { ...validSinglePayload(), headline };
    },
    async analyzeHeadlinesBulk(headlines) {
      calls.bulk.push(headlines);
      return {
        results: headlines.map((headline, index) => ({
          index,
          headline,
          is_headline: true,
          importance: 8 - index,
          category: 'Macro',
          why_it_matters: 'Reason.',
          bullish: [],
          bearish: [],
          suggested_symbols: [],
        })),
        warnings: [],
      };
    },
  };

  const say = stubSay();
  const handler = createMessageHandler({
    analyzer: analyzer ?? defaultAnalyzer,
    config: testConfig(env),
    logger: silentLogger(),
    getBotUserId: async () => BOT_USER_ID,
  });

  return { handler, say, calls };
}

/** @param {Partial<Record<string, unknown>>} [overrides] */
function message(overrides = {}) {
  return {
    type: 'message',
    channel: CHANNEL,
    user: 'U0HUMAN1',
    ts: '1700000000.000100',
    text: 'US CPI rises 3.4% YoY vs 3.1% expected',
    ...overrides,
  };
}

test('analyzes a plain single-line message and replies in thread', async () => {
  const { handler, say, calls } = makeHandler();
  await handler({ message: message(), say });

  assert.equal(calls.single.length, 1);
  assert.equal(say.calls.length, 1);
  assert.equal(say.calls[0].thread_ts, '1700000000.000100');
  assert.ok(Array.isArray(say.calls[0].blocks));
});

test('ignores message_changed and stays silent', async () => {
  // Regression: message_changed has no top-level text, so the old handler hit
  // the empty-text branch and posted "Please provide a valid headline" with an
  // undefined thread_ts, i.e. a stray top-level reply on every edit.
  const { handler, say, calls } = makeHandler();
  await handler({
    message: message({
      subtype: 'message_changed',
      text: undefined,
      message: { text: 'edited text', user: 'U0HUMAN1' },
    }),
    say,
  });

  assert.equal(calls.single.length, 0);
  assert.equal(say.calls.length, 0);
});

test('ignores message_deleted, channel_join and other subtypes', async () => {
  const { handler, say, calls } = makeHandler();
  for (const subtype of [
    'message_deleted',
    'channel_join',
    'channel_leave',
    'pinned_item',
    'bot_add',
  ]) {
    await handler({ message: message({ subtype, ts: `1700000000.00${subtype.length}` }), say });
  }
  assert.equal(calls.single.length, 0);
  assert.equal(say.calls.length, 0);
});

test('ignores hidden messages', async () => {
  const { handler, say, calls } = makeHandler();
  await handler({ message: message({ hidden: true }), say });
  assert.equal(calls.single.length, 0);
  assert.equal(say.calls.length, 0);
});

test('ignores replies inside an existing thread', async () => {
  // Regression: replying in an analysis thread used to trigger a fresh
  // analysis of the reply.
  const { handler, say, calls } = makeHandler();
  await handler({
    message: message({ ts: '1700000000.000200', thread_ts: '1700000000.000100' }),
    say,
  });

  assert.equal(calls.single.length, 0);
  assert.equal(say.calls.length, 0);
});

test('still analyzes a thread parent whose thread_ts equals its ts', async () => {
  const { handler, calls } = makeHandler();
  const say = stubSay();
  await handler({
    message: message({ ts: '1700000000.000100', thread_ts: '1700000000.000100' }),
    say,
  });
  assert.equal(calls.single.length, 1);
});

test('ignores messages from other channels', async () => {
  const { handler, say, calls } = makeHandler();
  await handler({ message: message({ channel: 'C9999999999' }), say });
  assert.equal(calls.single.length, 0);
  assert.equal(say.calls.length, 0);
});

test('watches every channel in a comma-separated list', async () => {
  const { handler, say, calls } = makeHandler({
    env: { SLACK_CHANNEL_ID: 'C0123456789,C5555555555' },
  });
  await handler({ message: message({ channel: 'C5555555555' }), say });
  assert.equal(calls.single.length, 1);
});

test('ignores its own messages', async () => {
  const { handler, say, calls } = makeHandler();
  await handler({ message: message({ user: BOT_USER_ID }), say });
  assert.equal(calls.single.length, 0);
  assert.equal(say.calls.length, 0);
});

test('ignores other bots by default', async () => {
  const { handler, say, calls } = makeHandler();
  await handler({ message: message({ bot_id: 'B0FEEDBOT', subtype: 'bot_message' }), say });
  assert.equal(calls.single.length, 0);
  assert.equal(say.calls.length, 0);
});

test('analyzes other bots when ANALYZE_BOT_MESSAGES is on', async () => {
  const { handler, say, calls } = makeHandler({ env: { ANALYZE_BOT_MESSAGES: 'true' } });
  await handler({ message: message({ bot_id: 'B0FEEDBOT' }), say });
  assert.equal(calls.single.length, 1);
});

test('analyzes an allowlisted bot even when bot messages are off', async () => {
  const { handler, say, calls } = makeHandler({ env: { ALLOWED_BOT_IDS: 'B0FEEDBOT' } });
  await handler({ message: message({ bot_id: 'B0FEEDBOT' }), say });
  assert.equal(calls.single.length, 1);

  const other = makeHandler({ env: { ALLOWED_BOT_IDS: 'B0FEEDBOT' } });
  await other.handler({ message: message({ bot_id: 'B0OTHERBOT' }), say: other.say });
  assert.equal(other.calls.single.length, 0);
});

test('ignores a redelivered duplicate event', async () => {
  const { handler, say, calls } = makeHandler();
  const msg = message();
  await handler({ message: msg, say });
  await handler({ message: { ...msg }, say });

  assert.equal(calls.single.length, 1);
  assert.equal(say.calls.length, 1);
});

test('stays silent on an empty or whitespace-only message', async () => {
  const { handler, say, calls } = makeHandler();
  await handler({ message: message({ text: '   \n  ' }), say });
  assert.equal(calls.single.length, 0);
  assert.equal(say.calls.length, 0);
});

test('routes a multi-line message to bulk mode', async () => {
  const { handler, say, calls } = makeHandler();
  await handler({
    message: message({ text: 'Fed cuts rates\nOil surges\nYen weakens' }),
    say,
  });

  assert.equal(calls.bulk.length, 1);
  assert.deepEqual(calls.bulk[0], ['Fed cuts rates', 'Oil surges', 'Yen weakens']);
  assert.equal(say.calls.length, 1);
});

test('strips Slack markup before analyzing', async () => {
  const { handler, say, calls } = makeHandler();
  await handler({
    message: message({ text: '<@U0BOTBOT> <https://ex.com|Fed cuts rates> &amp; more' }),
    say,
  });
  assert.equal(calls.single[0], 'Fed cuts rates & more');
});

test('rejects a message that exceeds the headline limit', async () => {
  const { handler, say, calls } = makeHandler({ env: { MAX_HEADLINES_PER_MESSAGE: '3' } });
  await handler({ message: message({ text: 'a\nb\nc\nd\ne' }), say });

  assert.equal(calls.bulk.length, 0);
  assert.equal(say.calls.length, 1);
  assert.match(say.calls[0].text, /at most 3/);
  assert.equal(say.calls[0].thread_ts, '1700000000.000100');
});

test('stays silent when the model says the input is not a headline', async () => {
  const analyzer = {
    async analyzeHeadline() {
      return { is_headline: false };
    },
    async analyzeHeadlinesBulk() {
      throw new Error('should not be called');
    },
  };
  const { handler, say } = makeHandler({ analyzer });
  await handler({ message: message({ text: 'anyone up for lunch?' }), say });
  assert.equal(say.calls.length, 0);
});

test('reports a vetted error message and never leaks provider detail', async () => {
  const analyzer = {
    async analyzeHeadline() {
      throw new AnalyzerError('auth failed for key sk-or-v1-secret000000000000', {
        userMessage: 'the analysis service rejected our credentials',
        status: 401,
      });
    },
    async analyzeHeadlinesBulk() {
      throw new Error('unused');
    },
  };
  const { handler, say } = makeHandler({ analyzer });
  await handler({ message: message(), say });

  assert.equal(say.calls.length, 1);
  const rendered = JSON.stringify(say.calls[0]);
  assert.match(say.calls[0].text, /rejected our credentials/);
  assert.ok(!rendered.includes('sk-or-'));
  assert.ok(!rendered.includes('auth failed'));
  assert.equal(say.calls[0].thread_ts, '1700000000.000100');
});

test('maps a timeout to a readable reply', async () => {
  const timeout = new Error('Request timed out.');
  // @ts-expect-error test shape
  timeout.code = 'ABORT_ERR';
  const analyzer = {
    async analyzeHeadline() {
      throw timeout;
    },
    async analyzeHeadlinesBulk() {
      throw timeout;
    },
  };
  const { handler, say } = makeHandler({ analyzer });
  await handler({ message: message(), say });
  assert.match(say.calls[0].text, /timed out/);
});

test('a failed error reply does not crash the handler', async () => {
  const analyzer = {
    async analyzeHeadline() {
      throw new Error('primary failure');
    },
    async analyzeHeadlinesBulk() {
      throw new Error('unused');
    },
  };
  const { handler } = makeHandler({ analyzer });
  const failingSay = async () => {
    throw new Error('slack is down');
  };

  await handler({ message: message(), say: failingSay });
});

test('bulk mode filters out lines the model flagged as non-headlines', async () => {
  const analyzer = {
    async analyzeHeadline() {
      throw new Error('unused');
    },
    async analyzeHeadlinesBulk(headlines) {
      return {
        results: headlines.map((headline, index) => ({
          index,
          headline,
          is_headline: index !== 0,
          importance: 7,
          category: 'Macro',
          why_it_matters: 'Reason.',
          bullish: [],
          bearish: [],
          suggested_symbols: [],
        })),
        warnings: [],
      };
    },
  };
  const { handler, say } = makeHandler({ analyzer });
  await handler({ message: message({ text: 'lunch?\nFed cuts rates\nOil surges' }), say });

  const rendered = JSON.stringify(say.calls[0]);
  assert.ok(!rendered.includes('lunch?'));
  assert.ok(rendered.includes('Fed cuts rates'));
});

test('concurrency limit is respected across simultaneous messages', async () => {
  let active = 0;
  let peak = 0;
  const analyzer = {
    async analyzeHeadline(headline) {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return { ...validSinglePayload(), headline };
    },
    async analyzeHeadlinesBulk() {
      throw new Error('unused');
    },
  };
  const { handler, say } = makeHandler({ analyzer, env: { MAX_CONCURRENT_ANALYSES: '2' } });

  await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      handler({ message: message({ ts: `1700000000.00010${i}` }), say })
    )
  );

  assert.equal(peak, 2);
  assert.equal(say.calls.length, 6);
});

test('a failure to resolve the bot user id does not block analysis', async () => {
  const say = stubSay();
  const handler = createMessageHandler({
    analyzer: {
      async analyzeHeadline(headline) {
        return { ...validSinglePayload(), headline };
      },
      async analyzeHeadlinesBulk() {
        throw new Error('unused');
      },
    },
    config: testConfig(),
    logger: silentLogger(),
    getBotUserId: async () => {
      throw new Error('auth.test failed');
    },
  });

  await handler({ message: message(), say });
  assert.equal(say.calls.length, 1);
});
