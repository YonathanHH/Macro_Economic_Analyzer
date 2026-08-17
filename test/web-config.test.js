'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig, PROFILES } = require('../src/config');
const { BASE_ENV } = require('./helpers');

/** The minimum a web-only user should have to configure. */
const WEB_ONLY_ENV = {
  OPENROUTER_API_KEY: 'sk-or-v1-test-key-value',
  LOG_LEVEL: 'silent',
};

test('web profile boots with no configuration at all', () => {
  // The whole point of the web interface: `npm run dev` must work for someone
  // who never created a Slack app, and now also for someone who has no
  // OpenRouter key yet because they will paste one into the settings panel.
  const config = loadConfig({ LOG_LEVEL: 'silent' }, { profile: 'web' });

  assert.equal(config.profile, 'web');
  assert.equal(config.slack.botToken, undefined);
  assert.equal(config.slack.appToken, undefined);
  assert.deepEqual(config.slack.channelIds, []);
  assert.equal(config.openRouter.apiKey, undefined);
});

test('web profile accepts a server key when one is provided', () => {
  const config = loadConfig(WEB_ONLY_ENV, { profile: 'web' });
  assert.equal(config.openRouter.apiKey, 'sk-or-v1-test-key-value');
  assert.equal(config.web.requireUserApiKey, false);
});

test('REQUIRE_USER_API_KEY is parsed and defaults to false', () => {
  // Safety switch for a publicly reachable deployment: when true, the
  // operator's key is never spent on a visitor's request.
  assert.equal(loadConfig(WEB_ONLY_ENV, { profile: 'web' }).web.requireUserApiKey, false);
  assert.equal(
    loadConfig({ ...WEB_ONLY_ENV, REQUIRE_USER_API_KEY: 'true' }, { profile: 'web' }).web
      .requireUserApiKey,
    true
  );
  assert.throws(
    () => loadConfig({ ...WEB_ONLY_ENV, REQUIRE_USER_API_KEY: 'maybe' }, { profile: 'web' }),
    /REQUIRE_USER_API_KEY must be a boolean/
  );
});

test('web profile still supplies everything the analyzer needs', () => {
  // Regression guard: the web interface reuses src/analyzer.js unchanged, so a
  // web-profile config must carry the same openRouter/analysis shape.
  const config = loadConfig(WEB_ONLY_ENV, { profile: 'web' });

  assert.equal(config.openRouter.apiKey, 'sk-or-v1-test-key-value');
  assert.equal(config.openRouter.baseURL, 'https://openrouter.ai/api/v1');
  assert.equal(config.openRouter.model, 'nvidia/nemotron-3-super-120b-a12b:free');
  assert.equal(config.openRouter.bulkModel, config.openRouter.model);
  assert.equal(config.openRouter.reasoningEffort, 'low');
  assert.equal(config.openRouter.timeoutMs, 120_000);
  assert.equal(config.openRouter.maxRetries, 1);
  assert.equal(config.openRouter.temperature, 0.3);
  assert.equal(config.analysis.maxConcurrent, 2);
  assert.equal(config.analysis.maxHeadlinesPerMessage, 25);
  assert.equal(config.analysis.bulkBatchSize, 8);
  assert.equal(config.analysis.lowPriorityThreshold, 3);
});

test('the Slack profile still requires an OpenRouter key', () => {
  // Only the web profile relaxes this: the bot has no UI to ask for a key, so
  // booting it without one would just fail on the first headline.
  assert.throws(
    () => loadConfig({ ...BASE_ENV, OPENROUTER_API_KEY: '' }),
    /OPENROUTER_API_KEY is required but missing/
  );
});

test('web profile format-checks Slack values that are present', () => {
  // Not required does not mean not validated: a typo must still be reported
  // rather than silently ignored.
  assert.throws(
    () => loadConfig({ ...WEB_ONLY_ENV, SLACK_BOT_TOKEN: 'nope' }, { profile: 'web' }),
    /SLACK_BOT_TOKEN should start with "xoxb-"/
  );
  assert.throws(
    () => loadConfig({ ...WEB_ONLY_ENV, SLACK_APP_TOKEN: 'xoxb-wrong' }, { profile: 'web' }),
    /SLACK_APP_TOKEN should start with "xapp-"/
  );
  assert.throws(
    () => loadConfig({ ...WEB_ONLY_ENV, SLACK_CHANNEL_ID: 'not-a-channel' }, { profile: 'web' }),
    /invalid channel ID/
  );
});

test('web profile accepts a fully populated Slack environment too', () => {
  // Running both interfaces from one .env must not be penalized.
  const config = loadConfig(BASE_ENV, { profile: 'web' });
  assert.equal(config.slack.botToken, 'xoxb-test-token-value');
  assert.deepEqual(config.slack.channelIds, ['C0123456789']);
  assert.equal(config.profile, 'web');
});

test('the default profile is slack and is unchanged by the profile option', () => {
  // Regression guard for every existing caller: omitting options, and passing
  // the slack profile explicitly, must produce identical results.
  const implicit = loadConfig(BASE_ENV);
  const explicit = loadConfig(BASE_ENV, { profile: 'slack' });

  assert.equal(implicit.profile, 'slack');
  assert.deepEqual(JSON.parse(JSON.stringify(implicit)), JSON.parse(JSON.stringify(explicit)));
});

test('slack profile still rejects missing Slack credentials under an explicit profile', () => {
  assert.throws(
    () => loadConfig({ OPENROUTER_API_KEY: 'sk-or-v1-key' }, { profile: 'slack' }),
    (error) => {
      assert.equal(error.problems.length, 3);
      assert.ok(error.problems.some((p) => p.includes('SLACK_BOT_TOKEN')));
      assert.ok(error.problems.some((p) => p.includes('SLACK_APP_TOKEN')));
      assert.ok(error.problems.some((p) => p.includes('SLACK_CHANNEL_ID')));
      return true;
    }
  );
});

test('an unknown profile is a programming error, not a config error', () => {
  assert.throws(() => loadConfig(BASE_ENV, { profile: 'grpc' }), {
    name: 'TypeError',
    message: /Unknown config profile "grpc"/,
  });
  assert.deepEqual(PROFILES, ['slack', 'web']);
});

test('web server defaults to loopback on port 3000', () => {
  // Every request spends real credits and there is no auth, so the default must
  // not be reachable from the network.
  const config = loadConfig(WEB_ONLY_ENV, { profile: 'web' });
  assert.equal(config.web.host, '127.0.0.1');
  assert.equal(config.web.port, 3000);
});

test('PORT and HOST are configurable', () => {
  const config = loadConfig({ ...WEB_ONLY_ENV, PORT: '8080', HOST: '0.0.0.0' }, { profile: 'web' });
  assert.equal(config.web.port, 8080);
  assert.equal(config.web.host, '0.0.0.0');
});

test('PORT is validated like every other number', () => {
  assert.throws(
    () => loadConfig({ ...WEB_ONLY_ENV, PORT: '0' }, { profile: 'web' }),
    /PORT must be >= 1/
  );
  assert.throws(
    () => loadConfig({ ...WEB_ONLY_ENV, PORT: '70000' }, { profile: 'web' }),
    /PORT must be <= 65535/
  );
  assert.throws(
    () => loadConfig({ ...WEB_ONLY_ENV, PORT: 'http' }, { profile: 'web' }),
    /PORT must be a number/
  );
});

test('the web section is frozen like the rest of the config', () => {
  const config = loadConfig(WEB_ONLY_ENV, { profile: 'web' });
  assert.throws(() => {
    'use strict';
    config.web.port = 9999;
  }, TypeError);
});
