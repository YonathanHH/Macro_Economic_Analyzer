'use strict';

/**
 * Minimal leveled logger with secret redaction.
 *
 * Two problems are solved here:
 *  1. Unconditional `[DEBUG]` output on every message. Levels are now gated by
 *     LOG_LEVEL, so production runs stay quiet.
 *  2. Secrets reaching logs. Known token shapes are redacted from every string
 *     that passes through, and any exact secret registered via `addSecret()`
 *     is masked too.
 *
 * LOG_LEVEL is read straight from the environment rather than from config.js so
 * that configuration errors themselves can be logged without a circular import.
 */

const LEVELS = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 };

/** Token shapes that must never be logged. */
const SECRET_PATTERNS = [
  /xox[abposr]-[A-Za-z0-9-]+/g, // Slack bot/user/app tokens
  /xapp-[A-Za-z0-9-]+/g, // Slack app-level tokens
  /sk-or-[A-Za-z0-9-]+/g, // OpenRouter keys
  /sk-[A-Za-z0-9]{20,}/g, // OpenAI-style keys
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/g,
];

const REDACTED = '[REDACTED]';

/** @type {Set<string>} */
const knownSecrets = new Set();

/**
 * Register an exact secret value for masking.
 * @param {string | undefined} secret
 */
function addSecret(secret) {
  if (typeof secret === 'string' && secret.length >= 8) knownSecrets.add(secret);
}

/**
 * @param {string} text
 * @returns {string}
 */
function redactString(text) {
  let output = text;
  for (const secret of knownSecrets) {
    if (output.includes(secret)) output = output.split(secret).join(REDACTED);
  }
  for (const pattern of SECRET_PATTERNS) {
    output = output.replace(pattern, REDACTED);
  }
  return output;
}

/**
 * Deep-redact any loggable value. Cycles are handled, Errors are flattened to
 * name/message/status so a stack never leaks a URL with credentials.
 *
 * @param {unknown} value
 * @param {WeakSet<object>} [seen]
 * @returns {unknown}
 */
function redact(value, seen = new WeakSet()) {
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') return value;

  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (value instanceof Error) {
    /** @type {Record<string, unknown>} */
    const out = { name: value.name, message: redactString(value.message) };
    if ('status' in value && value.status !== undefined) out.status = value.status;
    if ('code' in value && value.code !== undefined) out.code = value.code;
    return out;
  }

  if (Array.isArray(value)) return value.map((item) => redact(item, seen));

  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = redact(item, seen);
  }
  return out;
}

class Logger {
  /**
   * @param {object} [options]
   * @param {keyof typeof LEVELS} [options.level]
   * @param {Console} [options.sink]
   * @param {Record<string, unknown>} [options.context]
   */
  constructor({ level, sink = console, context = {} } = {}) {
    const envLevel = /** @type {keyof typeof LEVELS} */ (
      (process.env.LOG_LEVEL ?? '').toLowerCase()
    );
    const resolved = level ?? (envLevel in LEVELS ? envLevel : 'info');
    this.level = resolved;
    this.threshold = LEVELS[resolved];
    this.sink = sink;
    this.context = context;
  }

  /**
   * Derive a logger that stamps extra context on every line.
   * @param {Record<string, unknown>} context
   * @returns {Logger}
   */
  child(context) {
    return new Logger({
      level: /** @type {keyof typeof LEVELS} */ (this.level),
      sink: this.sink,
      context: { ...this.context, ...context },
    });
  }

  /**
   * @param {keyof typeof LEVELS} level
   * @param {string} message
   * @param {Record<string, unknown>} [meta]
   */
  log(level, message, meta) {
    if (LEVELS[level] > this.threshold) return;

    const merged = { ...this.context, ...(meta ?? {}) };
    const parts = [`[${level.toUpperCase()}]`, redactString(message)];
    if (Object.keys(merged).length > 0) {
      parts.push(JSON.stringify(redact(merged)));
    }

    const line = parts.join(' ');
    if (level === 'error') this.sink.error(line);
    else if (level === 'warn') this.sink.warn(line);
    else this.sink.log(line);
  }

  /** @param {string} message @param {Record<string, unknown>} [meta] */
  error(message, meta) {
    this.log('error', message, meta);
  }

  /** @param {string} message @param {Record<string, unknown>} [meta] */
  warn(message, meta) {
    this.log('warn', message, meta);
  }

  /** @param {string} message @param {Record<string, unknown>} [meta] */
  info(message, meta) {
    this.log('info', message, meta);
  }

  /** @param {string} message @param {Record<string, unknown>} [meta] */
  debug(message, meta) {
    this.log('debug', message, meta);
  }
}

module.exports = { Logger, addSecret, redact, redactString, LEVELS };
