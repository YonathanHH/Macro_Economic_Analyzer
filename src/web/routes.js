'use strict';

/**
 * HTTP routing for the web interface, built on node:http with no framework.
 *
 * This layer is a transport only. It parses a request, hands the text to the
 * shared analysis service (src/core/analyze.js), and serializes the result. It
 * contains no analysis logic, and it is the security boundary for the browser:
 *
 *   - only `AnalyzerError.userMessage` is ever sent to a client, so raw provider
 *     text (which can embed URLs or key fragments) never leaves the process;
 *   - static files are served from an explicit whitelist, so a request path is
 *     never resolved against the filesystem and path traversal is structurally
 *     impossible rather than filtered;
 *   - request bodies are capped before being buffered.
 */

const fs = require('node:fs/promises');
const path = require('node:path');

const { toAnalyzerError } = require('../util/errors');
const { InputErrorCode } = require('../core/analyze');
const { REASONING_EFFORTS } = require('../config');
const { normalizeOverrides } = require('./analyzers');

const PUBLIC_DIR = path.join(__dirname, 'public');

/**
 * Header carrying the visitor's own OpenRouter key.
 *
 * A header rather than a body field: credentials do not belong in a payload
 * that might later be logged or echoed, and nothing in this codebase logs
 * headers.
 */
const API_KEY_HEADER = 'x-openrouter-key';

/**
 * Request path -> file to serve. The value is a constant from this map, never
 * anything derived from the request, which is what makes traversal impossible.
 */
const STATIC_ROUTES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  // Also required by ./analyzers.js, so the panel validates a pasted model ID
  // exactly as POST /api/analyze will.
  '/model-id.js': { file: 'model-id.js', type: 'text/javascript; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
};

/** A headline list is small; anything larger is not a legitimate request. */
const MAX_BODY_BYTES = 64 * 1024;

/** Input mistakes the caller can fix, as opposed to upstream failures. */
const INPUT_ERROR_CODES = new Set([
  ...Object.values(InputErrorCode),
  'INVALID_OPTIONS',
  'INVALID_API_KEY',
  'INVALID_MODEL',
  'INVALID_REASONING_EFFORT',
]);

/**
 * Everything we serve is first-party, so lock the page down. No inline scripts
 * or styles are used, which is what lets `default-src 'self'` hold.
 */
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

/** Transport-level failure with a fixed status and a client-safe message. */
class HttpError extends Error {
  /**
   * @param {number} status
   * @param {string} userMessage
   */
  constructor(status, userMessage) {
    super(`HTTP ${status}: ${userMessage}`);
    this.name = 'HttpError';
    this.status = status;
    this.userMessage = userMessage;
  }
}

/**
 * Map an analysis failure onto an HTTP status.
 *
 * | Cause                                    | Status |
 * | ---------------------------------------- | ------ |
 * | Bad input (empty, too many, bad options)  | 400    |
 * | No API key available for the request       | 401    |
 * | Provider rate limited                      | 429    |
 * | Provider auth / credits / 5xx              | 502    |
 * | Provider timeout or unreachable            | 504    |
 * | Anything unclassified                      | 500    |
 *
 * 401 and 502 are deliberately distinct: 401 means *we* had no key to send,
 * while 502 means the key we sent was refused.
 *
 * @param {import('../util/errors').AnalyzerError} error
 * @returns {number}
 */
function httpStatusFor(error) {
  if (error.code === 'API_KEY_REQUIRED') return 401;
  if (INPUT_ERROR_CODES.has(error.code)) return 400;
  if (error.status === 429) return 429;
  // A status means we reached the provider and it refused.
  if (typeof error.status === 'number') return 502;
  // No status but retryable means a timeout, abort, or connection failure.
  if (error.retryable) return 504;
  return 500;
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} payload
 */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * Read and parse a JSON request body, refusing anything oversized.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [limit]
 * @returns {Promise<any>}
 */
function readJsonBody(req, limit = MAX_BODY_BYTES) {
  const contentType = req.headers['content-type'] ?? '';
  if (!contentType.toLowerCase().includes('application/json')) {
    return Promise.reject(new HttpError(415, 'the request must be sent as application/json'));
  }

  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        // Stop reading immediately rather than buffering the rest.
        reject(new HttpError(413, 'the request body is too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.trim() === '') {
        reject(new HttpError(400, 'the request body was empty'));
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        // The parser message can echo the payload, so it is not forwarded.
        reject(new HttpError(400, 'the request body was not valid JSON'));
      }
    });

    req.on('error', reject);
  });
}

/**
 * Build the request handler.
 *
 * @param {object} deps
 * @param {{analyze: Function, pending: number}} deps.service Shared analysis service.
 * @param {{resolve: Function, serverKeyUsable: boolean}} deps.resolver Per-request analyzer resolver.
 * @param {{list: Function}} deps.catalog OpenRouter model catalog.
 * @param {object} deps.config
 * @param {object} deps.logger
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>}
 */
function createRequestHandler({ service, resolver, catalog, config, logger }) {
  if (!service) throw new TypeError('createRequestHandler requires an analysis service');
  if (!resolver) throw new TypeError('createRequestHandler requires an analyzer resolver');
  if (!catalog) throw new TypeError('createRequestHandler requires a model catalog');
  if (!config) throw new TypeError('createRequestHandler requires a config object');

  /**
   * POST /api/analyze — the only route that spends credits.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleAnalyze(req, res) {
    const body = await readJsonBody(req);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'the request body must be a JSON object');
    }
    const { text } = body;
    if (typeof text !== 'string') {
      throw new HttpError(400, 'the request body needs a "text" string');
    }

    // Settings come from the body; the credential comes from a header. The raw
    // options object is validated as-is, never spread first.
    const overrides = normalizeOverrides(body.options, req.headers[API_KEY_HEADER]);
    const { analyzer, model, usingServerKey } = resolver.resolve(overrides);

    // Abort the upstream provider call if the browser goes away mid-request. A
    // single analysis can run for a minute, so this is real money saved.
    const controller = new AbortController();
    const abortIfIncomplete = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', abortIfIncomplete);

    const started = Date.now();
    try {
      const result = await service.analyze(text, { signal: controller.signal, analyzer });
      const durationMs = Date.now() - started;

      if (res.writableEnded || res.destroyed) {
        logger.debug('client disconnected before the analysis finished', { durationMs });
        return;
      }

      sendJson(res, 200, {
        ok: true,
        ...result,
        meta: {
          model,
          // Never the key itself, only which source was used.
          usingServerKey,
          reasoningEffort: overrides.reasoningEffort ?? config.openRouter.reasoningEffort,
          lowPriorityThreshold: config.analysis.lowPriorityThreshold,
          durationMs,
        },
      });
    } finally {
      res.off('close', abortIfIncomplete);
    }
  }

  /**
   * GET /api/models — the catalogue the settings panel offers.
   *
   * @param {import('node:http').ServerResponse} res
   */
  async function handleModels(res) {
    const { models, stale } = await catalog.list();
    sendJson(res, 200, {
      ok: true,
      // Only models the analyzer can actually drive are listed; see models.js.
      models,
      stale,
      defaultModel: config.openRouter.model,
      reasoningEfforts: REASONING_EFFORTS,
    });
  }

  /**
   * GET /api/health — readiness plus the non-secret settings the UI displays.
   *
   * @param {import('node:http').ServerResponse} res
   */
  function handleHealth(res) {
    sendJson(res, 200, {
      ok: true,
      // Deliberately no tokens, no API key: this endpoint is browser-visible.
      model: config.openRouter.model,
      bulkModel: config.openRouter.bulkModel,
      reasoningEffort: config.openRouter.reasoningEffort,
      maxHeadlines: config.analysis.maxHeadlinesPerMessage,
      maxConcurrent: config.analysis.maxConcurrent,
      lowPriorityThreshold: config.analysis.lowPriorityThreshold,
      // Tells the UI whether it must demand a key before the first analysis.
      serverKeyAvailable: resolver.serverKeyUsable,
      requireUserApiKey: config.web.requireUserApiKey,
      pending: service.pending,
    });
  }

  /**
   * @param {string} pathname
   * @param {import('node:http').ServerResponse} res
   */
  async function handleStatic(pathname, res) {
    const entry = STATIC_ROUTES[pathname];
    if (!entry) throw new HttpError(404, 'that page does not exist');

    let contents;
    try {
      contents = await fs.readFile(path.join(PUBLIC_DIR, entry.file));
    } catch (error) {
      logger.error('static asset missing', { file: entry.file, error });
      throw new HttpError(500, 'a required asset is missing from this build');
    }

    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': entry.type,
      'Content-Length': contents.length,
      // Always revalidate so `npm run dev` edits show up on reload.
      'Cache-Control': 'no-cache',
    });
    res.end(contents);
  }

  return async function handleRequest(req, res) {
    // A relative URL needs a base; the host header is never trusted for
    // anything beyond parsing the path.
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    const log = logger.child({ method: req.method, path: pathname });

    try {
      if (pathname === '/api/analyze') {
        if (req.method !== 'POST') throw new HttpError(405, 'that route only accepts POST');
        await handleAnalyze(req, res);
        return;
      }

      if (pathname === '/api/health') {
        if (req.method !== 'GET') throw new HttpError(405, 'that route only accepts GET');
        handleHealth(res);
        return;
      }

      if (pathname === '/api/models') {
        if (req.method !== 'GET') throw new HttpError(405, 'that route only accepts GET');
        await handleModels(res);
        return;
      }

      if (req.method !== 'GET') throw new HttpError(405, 'that route only accepts GET');
      await handleStatic(pathname, res);
    } catch (error) {
      if (res.writableEnded || res.destroyed) {
        log.debug('request failed after the response was closed', { error });
        return;
      }

      if (error instanceof HttpError) {
        log.debug('rejected request', { status: error.status, reason: error.userMessage });
        sendJson(res, error.status, { ok: false, error: { message: error.userMessage } });
        return;
      }

      const analyzerError = toAnalyzerError(error);
      const status = httpStatusFor(analyzerError);

      // Full detail to the log (redacted by the logger), vetted text to the client.
      log[status >= 500 ? 'error' : 'info']('analysis request failed', {
        status,
        errorId: analyzerError.errorId,
        providerStatus: analyzerError.status,
        error: analyzerError,
      });

      sendJson(res, status, {
        ok: false,
        error: {
          message: analyzerError.userMessage,
          code: analyzerError.code,
          errorId: analyzerError.errorId,
          retryable: analyzerError.retryable,
        },
      });
    }
  };
}

module.exports = {
  createRequestHandler,
  httpStatusFor,
  readJsonBody,
  HttpError,
  STATIC_ROUTES,
  MAX_BODY_BYTES,
  API_KEY_HEADER,
  PUBLIC_DIR,
};
