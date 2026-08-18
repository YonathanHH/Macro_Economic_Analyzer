'use strict';

/**
 * Centralized, validated configuration.
 *
 * Every environment variable is read exactly once, here, and validated at
 * startup so the process fails fast with an actionable message instead of
 * silently misbehaving at runtime (for example, a missing SLACK_CHANNEL_ID
 * previously caused the bot to ignore every message forever).
 *
 * Two interfaces share this module, and they need different things:
 *   - the Slack bot cannot work without Slack credentials and a channel;
 *   - the web interface never touches Slack, so demanding `xoxb-`/`xapp-`
 *     tokens would make `npm run dev` impossible without a Slack app.
 *
 * That is what `profile` selects. Both profiles parse and validate the exact
 * same variables with the exact same rules; the only difference is which ones
 * are *required*. Slack values supplied under the web profile are still format
 * checked, so a typo is reported rather than ignored.
 */

const LOG_LEVELS = ['silent', 'error', 'warn', 'info', 'debug'];

/**
 * Which interface is booting.
 *   - "slack": requires Slack tokens + channel (the historical behaviour).
 *   - "web": requires only an OpenRouter key.
 */
const PROFILES = ['slack', 'web'];

/**
 * OpenRouter reasoning effort levels. "none" omits the parameter entirely,
 * which is the right choice for models that do not support it.
 */
const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high'];

class ConfigError extends Error {
  /** @param {string[]} problems */
  constructor(problems) {
    super(
      `Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}\n\n` +
        'Copy .env.example to .env and fill in the required values.'
    );
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 * @returns {string | undefined}
 */
function readString(env, name) {
  const raw = env[name];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 * @returns {string[]}
 */
function readList(env, name) {
  const raw = readString(env, name);
  if (!raw) return [];
  return [
    ...new Set(
      raw
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
    ),
  ];
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 * @param {boolean} fallback
 * @param {string[]} problems
 */
function readBoolean(env, name, fallback, problems) {
  const raw = readString(env, name);
  if (raw === undefined) return fallback;
  const normalized = raw.toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  problems.push(`${name} must be a boolean (true/false), received "${raw}"`);
  return fallback;
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 * @param {number} fallback
 * @param {{min?: number, max?: number, integer?: boolean}} bounds
 * @param {string[]} problems
 */
function readNumber(env, name, fallback, bounds, problems) {
  const raw = readString(env, name);
  if (raw === undefined) return fallback;

  const value = Number(raw);
  if (!Number.isFinite(value)) {
    problems.push(`${name} must be a number, received "${raw}"`);
    return fallback;
  }
  if (bounds.integer && !Number.isInteger(value)) {
    problems.push(`${name} must be an integer, received "${raw}"`);
    return fallback;
  }
  if (bounds.min !== undefined && value < bounds.min) {
    problems.push(`${name} must be >= ${bounds.min}, received ${value}`);
    return fallback;
  }
  if (bounds.max !== undefined && value > bounds.max) {
    problems.push(`${name} must be <= ${bounds.max}, received ${value}`);
    return fallback;
  }
  return value;
}

/**
 * Validate a token's expected prefix. Only the prefix is ever inspected so
 * secrets never reach an error message.
 *
 * A missing value is only a problem when the active profile needs it, but a
 * value that *is* present is always format checked. That way the web profile
 * never demands a Slack token, yet still catches a mistyped one.
 *
 * @param {string | undefined} value
 * @param {string} name
 * @param {string} prefix
 * @param {string[]} problems
 * @param {boolean} required
 */
function requirePrefixed(value, name, prefix, problems, required) {
  if (!value) {
    if (required) problems.push(`${name} is required but missing`);
    return undefined;
  }
  if (!value.startsWith(prefix)) {
    problems.push(`${name} should start with "${prefix}"`);
  }
  return value;
}

/**
 * Build a validated config object.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {object} [options]
 * @param {'slack' | 'web'} [options.profile] Which interface is booting.
 *   Defaults to "slack" so every existing caller keeps its exact behaviour.
 * @returns {Readonly<object>}
 * @throws {TypeError} when the profile name is not recognized
 * @throws {ConfigError} when any required value is missing or malformed
 */
function loadConfig(env = process.env, { profile = 'slack' } = {}) {
  // A bad profile is a programming mistake, not an operator mistake, so it is
  // not reported through ConfigError alongside environment problems.
  if (!PROFILES.includes(profile)) {
    throw new TypeError(
      `Unknown config profile "${profile}"; expected one of ${PROFILES.join(', ')}`
    );
  }

  const slackRequired = profile === 'slack';

  /** @type {string[]} */
  const problems = [];

  const slackBotToken = requirePrefixed(
    readString(env, 'SLACK_BOT_TOKEN'),
    'SLACK_BOT_TOKEN',
    'xoxb-',
    problems,
    slackRequired
  );
  const slackAppToken = requirePrefixed(
    readString(env, 'SLACK_APP_TOKEN'),
    'SLACK_APP_TOKEN',
    'xapp-',
    problems,
    slackRequired
  );
  // Required by Slack, optional for the web interface: browser users supply
  // their own key through the settings panel, which is what lets a public
  // deployment work without the operator funding every visitor's analyses.
  const openRouterApiKey = readString(env, 'OPENROUTER_API_KEY');
  if (!openRouterApiKey && profile !== 'web') {
    problems.push('OPENROUTER_API_KEY is required but missing');
  }

  const channelIds = readList(env, 'SLACK_CHANNEL_ID');
  if (channelIds.length === 0 && slackRequired) {
    problems.push(
      'SLACK_CHANNEL_ID is required but missing (comma-separated for multiple channels)'
    );
  }
  for (const id of channelIds) {
    // Channel IDs are C… (public), G… (private), D… (DM).
    if (!/^[CGD][A-Z0-9]{6,}$/i.test(id)) {
      problems.push(`SLACK_CHANNEL_ID contains an invalid channel ID: "${id}"`);
    }
  }

  const logLevel = (readString(env, 'LOG_LEVEL') ?? 'info').toLowerCase();
  if (!LOG_LEVELS.includes(logLevel)) {
    problems.push(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}, received "${logLevel}"`);
  }

  const reasoningEffort = (readString(env, 'OPENROUTER_REASONING_EFFORT') ?? 'low').toLowerCase();
  if (!REASONING_EFFORTS.includes(reasoningEffort)) {
    problems.push(
      `OPENROUTER_REASONING_EFFORT must be one of ${REASONING_EFFORTS.join(', ')}, ` +
        `received "${reasoningEffort}"`
    );
  }

  // Chosen by benchmarking the free OpenRouter tier against these prompts.
  // nemotron-3-ultra-550b is a reasoning model whose chain-of-thought counts
  // against max_tokens, so it burned its whole budget thinking and returned
  // truncated JSON. This model emits 0 reasoning tokens on these prompts and
  // returns ~133 output tokens per headline in bulk.
  const defaultModel = 'nvidia/nemotron-3-super-120b-a12b:free';
  const model = readString(env, 'OPENROUTER_MODEL') ?? defaultModel;

  const config = {
    slack: {
      botToken: slackBotToken,
      appToken: slackAppToken,
      channelIds,
      analyzeBotMessages: readBoolean(env, 'ANALYZE_BOT_MESSAGES', false, problems),
      allowedBotIds: readList(env, 'ALLOWED_BOT_IDS'),
    },
    openRouter: {
      apiKey: openRouterApiKey,
      baseURL: readString(env, 'OPENROUTER_BASE_URL') ?? 'https://openrouter.ai/api/v1',
      model,
      // Bulk triage is a one-sentence-per-headline job and does not need the
      // same model as the deep single-headline note. Defaults to the same
      // model so a single OPENROUTER_MODEL override still works as expected.
      bulkModel: readString(env, 'OPENROUTER_BULK_MODEL') ?? model,
      reasoningEffort,
      // Free reasoning endpoints are slow. The old 30s default combined with
      // 2 retries produced ~86s of wall time and three full generations for
      // one headline, because SDK timeouts are per-attempt and retryable.
      timeoutMs: readNumber(
        env,
        'OPENROUTER_TIMEOUT_MS',
        120_000,
        { min: 1_000, max: 600_000, integer: true },
        problems
      ),
      maxRetries: readNumber(
        env,
        'OPENROUTER_MAX_RETRIES',
        1,
        { min: 0, max: 10, integer: true },
        problems
      ),
      temperature: readNumber(env, 'OPENROUTER_TEMPERATURE', 0.3, { min: 0, max: 2 }, problems),
      siteUrl: readString(env, 'OPENROUTER_SITE_URL'),
      appTitle: readString(env, 'OPENROUTER_APP_TITLE') ?? 'Macro Headline Analyst',
    },
    analysis: {
      maxConcurrent: readNumber(
        env,
        'MAX_CONCURRENT_ANALYSES',
        2,
        { min: 1, max: 32, integer: true },
        problems
      ),
      maxHeadlinesPerMessage: readNumber(
        env,
        'MAX_HEADLINES_PER_MESSAGE',
        25,
        { min: 1, max: 100, integer: true },
        problems
      ),
      // Bulk requests are split into sub-batches so one truncation cannot
      // destroy a large ranking, and each request keeps a generous budget.
      bulkBatchSize: readNumber(
        env,
        'BULK_BATCH_SIZE',
        8,
        { min: 1, max: 50, integer: true },
        problems
      ),
      lowPriorityThreshold: readNumber(
        env,
        'LOW_PRIORITY_THRESHOLD',
        3,
        { min: 0, max: 10 },
        problems
      ),
    },
    web: {
      port: readNumber(env, 'PORT', 3000, { min: 1, max: 65_535, integer: true }, problems),
      // Loopback by default. Every request spends real OpenRouter credits and
      // there is no authentication, so the server must not be reachable from
      // the network unless an operator explicitly opts in via HOST.
      host: readString(env, 'HOST') ?? '127.0.0.1',
      // When true, OPENROUTER_API_KEY is never used to serve a browser request:
      // every visitor must supply their own key. Set this on any deployment
      // that is reachable by someone you would not hand your key to.
      requireUserApiKey: readBoolean(env, 'REQUIRE_USER_API_KEY', false, problems),
    },
    profile,
    logLevel,
  };

  if (problems.length > 0) throw new ConfigError(problems);

  // Freeze so a stray assignment cannot mutate config at runtime.
  Object.freeze(config.slack);
  Object.freeze(config.openRouter);
  Object.freeze(config.analysis);
  Object.freeze(config.web);
  return Object.freeze(config);
}

module.exports = { loadConfig, ConfigError, LOG_LEVELS, REASONING_EFFORTS, PROFILES };
