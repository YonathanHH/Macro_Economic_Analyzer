'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig, ConfigError } = require('../src/config');
const { BASE_ENV } = require('./helpers');

test('loadConfig accepts a valid environment and applies defaults', () => {
  // BASE_ENV pins reasoning effort for the analyzer tests; check the real
  // default here by omitting it.
  const bare = { ...BASE_ENV };
  delete bare.OPENROUTER_REASONING_EFFORT;
  const config = loadConfig(bare);

  assert.equal(config.slack.botToken, 'xoxb-test-token-value');
  assert.deepEqual(config.slack.channelIds, ['C0123456789']);
  assert.equal(config.openRouter.model, 'nvidia/nemotron-3-super-120b-a12b:free');
  assert.equal(config.openRouter.timeoutMs, 120_000);
  assert.equal(config.openRouter.maxRetries, 1);
  assert.equal(config.openRouter.reasoningEffort, 'low');
  assert.equal(config.analysis.maxConcurrent, 2);
  assert.equal(config.analysis.maxHeadlinesPerMessage, 25);
  assert.equal(config.analysis.bulkBatchSize, 8);
  assert.equal(config.slack.analyzeBotMessages, false);
});

test('bulkModel defaults to the main model and follows an OPENROUTER_MODEL override', () => {
  const inherited = loadConfig({ ...BASE_ENV, OPENROUTER_MODEL: 'vendor/custom' });
  assert.equal(inherited.openRouter.bulkModel, 'vendor/custom');

  const split = loadConfig({
    ...BASE_ENV,
    OPENROUTER_MODEL: 'vendor/deep',
    OPENROUTER_BULK_MODEL: 'vendor/fast',
  });
  assert.equal(split.openRouter.model, 'vendor/deep');
  assert.equal(split.openRouter.bulkModel, 'vendor/fast');
});

test('loadConfig validates reasoning effort', () => {
  assert.equal(
    loadConfig({ ...BASE_ENV, OPENROUTER_REASONING_EFFORT: 'none' }).openRouter.reasoningEffort,
    'none'
  );
  assert.throws(
    () => loadConfig({ ...BASE_ENV, OPENROUTER_REASONING_EFFORT: 'extreme' }),
    /OPENROUTER_REASONING_EFFORT must be one of/
  );
});

test('loadConfig reports every problem at once instead of the first', () => {
  assert.throws(
    () => loadConfig({}),
    (error) => {
      assert.ok(error instanceof ConfigError);
      assert.equal(error.problems.length, 4);
      assert.ok(error.problems.some((p) => p.includes('SLACK_BOT_TOKEN')));
      assert.ok(error.problems.some((p) => p.includes('SLACK_APP_TOKEN')));
      assert.ok(error.problems.some((p) => p.includes('OPENROUTER_API_KEY')));
      assert.ok(error.problems.some((p) => p.includes('SLACK_CHANNEL_ID')));
      return true;
    }
  );
});

test('loadConfig rejects a missing channel id rather than silently ignoring every message', () => {
  assert.throws(
    () => loadConfig({ ...BASE_ENV, SLACK_CHANNEL_ID: '' }),
    /SLACK_CHANNEL_ID is required/
  );
});

test('loadConfig validates token prefixes', () => {
  assert.throws(
    () => loadConfig({ ...BASE_ENV, SLACK_BOT_TOKEN: 'nope' }),
    /SLACK_BOT_TOKEN should start with "xoxb-"/
  );
  assert.throws(
    () => loadConfig({ ...BASE_ENV, SLACK_APP_TOKEN: 'xoxb-wrong' }),
    /SLACK_APP_TOKEN should start with "xapp-"/
  );
});

test('loadConfig never echoes a secret value in its error message', () => {
  const secret = 'xoxb-super-secret-value-1234567890';
  try {
    loadConfig({ ...BASE_ENV, SLACK_APP_TOKEN: secret });
    assert.fail('expected a ConfigError');
  } catch (error) {
    assert.ok(!error.message.includes(secret));
  }
});

test('loadConfig parses a comma-separated channel list and de-duplicates it', () => {
  const config = loadConfig({
    ...BASE_ENV,
    SLACK_CHANNEL_ID: 'C0123456789, G9876543210 ,C0123456789',
  });
  assert.deepEqual(config.slack.channelIds, ['C0123456789', 'G9876543210']);
});

test('loadConfig rejects a malformed channel id', () => {
  assert.throws(
    () => loadConfig({ ...BASE_ENV, SLACK_CHANNEL_ID: 'not-a-channel' }),
    /invalid channel ID/
  );
});

test('loadConfig validates numeric bounds', () => {
  assert.throws(
    () => loadConfig({ ...BASE_ENV, OPENROUTER_TIMEOUT_MS: '10' }),
    /OPENROUTER_TIMEOUT_MS must be >= 1000/
  );
  assert.throws(
    () => loadConfig({ ...BASE_ENV, MAX_CONCURRENT_ANALYSES: '0' }),
    /MAX_CONCURRENT_ANALYSES must be >= 1/
  );
  assert.throws(
    () => loadConfig({ ...BASE_ENV, OPENROUTER_TEMPERATURE: 'hot' }),
    /OPENROUTER_TEMPERATURE must be a number/
  );
});

test('loadConfig parses booleans and bot allowlists', () => {
  const config = loadConfig({
    ...BASE_ENV,
    ANALYZE_BOT_MESSAGES: 'true',
    ALLOWED_BOT_IDS: 'B111,B222',
  });
  assert.equal(config.slack.analyzeBotMessages, true);
  assert.deepEqual(config.slack.allowedBotIds, ['B111', 'B222']);
});

test('loadConfig rejects an unknown log level', () => {
  assert.throws(() => loadConfig({ ...BASE_ENV, LOG_LEVEL: 'chatty' }), /LOG_LEVEL must be one of/);
});

test('returned config is frozen', () => {
  const config = loadConfig(BASE_ENV);
  assert.throws(() => {
    'use strict';
    config.openRouter.model = 'other';
  }, TypeError);
});
