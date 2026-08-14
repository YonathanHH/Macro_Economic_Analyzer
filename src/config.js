'use strict';

/**
 * Centralized, validated configuration.
 *
 * Every environment variable is read exactly once, here, and validated at
 * startup so the process fails fast with an actionable message instead of
 * silently misbehaving at runtime (for example, a missing SLACK_CHANNEL_ID
 * previously caused the bot to ignore every message forever).
 */

const LOG_LEVELS = ['silent', 'error', 'warn', 'info', 'debug'];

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
 * @param {string | undefined} value
 * @param {string} name
 * @param {string} prefix
 * @param {string[]} problems
 */
function requirePrefixed(value, name, prefix, problems) {
  if (!value) {
    problems.push(`${name} is required but missing`);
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
 * @returns {Readonly<object>}
 * @throws {ConfigError} when any required value is missing or malformed
 */
function loadConfig(env = process.env) {
  /** @type {string[]} */
  const problems = [];

  const slackBotToken = requirePrefixed(
    readString(env, 'SLACK_BOT_TOKEN'),
    'SLACK_BOT_TOKEN',
    'xoxb-',
    problems
  );
  const slackAppToken = requirePrefixed(
    readString(env, 'SLACK_APP_TOKEN'),
    'SLACK_APP_TOKEN',
    'xapp-',
    problems
  );
  const openRouterApiKey = readString(env, 'OPENROUTER_API_KEY');
  if (!openRouterApiKey) {
    problems.push('OPENROUTER_API_KEY is required but missing');
  }

  const channelIds = readList(env, 'SLACK_CHANNEL_ID');
  if (channelIds.length === 0) {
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
    logLevel,
  };

  if (problems.length > 0) throw new ConfigError(problems);

  // Freeze so a stray assignment cannot mutate config at runtime.
  Object.freeze(config.slack);
  Object.freeze(config.openRouter);
  Object.freeze(config.analysis);
  return Object.freeze(config);
}

module.exports = { loadConfig, ConfigError, LOG_LEVELS, REASONING_EFFORTS };
