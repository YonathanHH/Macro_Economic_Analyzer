#!/usr/bin/env node
'use strict';

/**
 * Web interface entrypoint.
 *
 * This is the second front end onto the same analysis engine. It boots the
 * exact same `Analyzer` the Slack bot uses (src/analyzer.js), wraps it in the
 * shared analysis service (src/core/analyze.js), and exposes it over HTTP.
 * There is no second analysis pipeline.
 *
 * It runs independently of the Slack bot: `loadConfig` is called with the
 * "web" profile, so no Slack token or channel is required and someone who has
 * never created a Slack app can still `npm install && npm run dev`.
 *
 * Built on node:http with no framework, matching this project's
 * no-unnecessary-dependencies approach.
 */

const http = require('node:http');
const dotenv = require('dotenv');

dotenv.config({ quiet: true });

const { loadConfig, ConfigError } = require('../config');
const Analyzer = require('../analyzer');
const { createAnalysisService } = require('../core/analyze');
const { Logger, addSecret } = require('../util/logger');
const { createRequestHandler } = require('./routes');
const { createAnalyzerResolver } = require('./analyzers');
const { createModelCatalog } = require('./models');

/**
 * How long a single HTTP request may take before Node destroys the socket.
 *
 * The Node default is 300s, which is shorter than a legitimate worst-case bulk
 * analysis on a slow free-tier model, so it would abort real work. The bound is
 * therefore derived from the configured provider budget:
 *
 *   per attempt  = timeoutMs x (maxRetries + 1)   (SDK timeouts are per attempt)
 *   per request  = per attempt x 2                (the JSON truncation retry)
 *   worst case   = per request x sub-batch count  (sub-batches run sequentially)
 *
 * A generous socket timeout is safe here because a disconnecting client aborts
 * the upstream call immediately (see routes.js), so the credits stop either way.
 *
 * @param {object} config
 * @returns {number}
 */
function deriveRequestTimeout(config) {
  const perAttempt = config.openRouter.timeoutMs * (config.openRouter.maxRetries + 1);
  const subBatches = Math.ceil(
    config.analysis.maxHeadlinesPerMessage / config.analysis.bulkBatchSize
  );
  return perAttempt * 2 * Math.max(1, subBatches) + 60_000;
}

/**
 * Wire the web server together without listening, so tests can import this
 * module and drive it on an ephemeral port.
 *
 * @param {object} [options]
 * @param {Record<string, string | undefined>} [options.env]
 * @param {object} [options.client] Injectable OpenAI-compatible client, so the
 *   whole HTTP stack can be tested without network access or API credits.
 * @param {typeof fetch} [options.fetchImpl] Injectable fetch for the model catalog.
 * @returns {{server: import('node:http').Server, config: object, logger: Logger, resolver: object, service: object}}
 */
function createWebServer({ env = process.env, client, fetchImpl } = {}) {
  const config = loadConfig(env, { profile: 'web' });

  // Register secrets so they can never appear in a log line. The Slack tokens
  // and the OpenRouter key are all optional here but are masked when present.
  // Keys supplied per request by a browser are covered by the logger's generic
  // `sk-or-…` pattern, so they need no registration (and registering them would
  // grow an unbounded set).
  addSecret(config.openRouter.apiKey);
  addSecret(config.slack.botToken);
  addSecret(config.slack.appToken);

  const logger = new Logger({ level: config.logLevel });

  // Analyzers are resolved per request, because each visitor brings their own
  // API key and model choice. The engine itself is still src/analyzer.js.
  const resolver = createAnalyzerResolver({ config, logger, client, AnalyzerClass: Analyzer });

  const catalog = createModelCatalog({ config, logger, fetchImpl });

  // No default analyzer: the service receives one per request from the resolver.
  const service = createAnalysisService({
    config,
    logger: logger.child({ component: 'analysis' }),
  });

  const handler = createRequestHandler({
    service,
    resolver,
    catalog,
    config,
    logger: logger.child({ component: 'web' }),
  });

  const server = http.createServer((req, res) => {
    // The handler already converts every failure into a response; this guard
    // only exists so a bug there cannot take the process down.
    handler(req, res).catch((error) => {
      logger.error('request handler rejected', { error });
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      if (!res.writableEnded)
        res.end('{"ok":false,"error":{"message":"an internal error occurred"}}');
    });
  });

  server.requestTimeout = deriveRequestTimeout(config);

  return { server, config, logger, resolver, service };
}

/**
 * Boot the web server and install signal handlers.
 * @returns {Promise<void>}
 */
async function main() {
  let wired;
  try {
    wired = createWebServer();
  } catch (error) {
    if (error instanceof ConfigError) {
      // Config problems are operator errors: print them plainly, no stack.
      console.error(`\n${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }

  const { server, config, logger, resolver } = wired;
  const { host, port } = config.web;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  logger.info('Macro Headline Analyst web interface is running', {
    url: `http://${host}:${port}`,
    model: config.openRouter.model,
    logLevel: config.logLevel,
    maxConcurrent: config.analysis.maxConcurrent,
    maxHeadlines: config.analysis.maxHeadlinesPerMessage,
    serverKeyAvailable: resolver.serverKeyUsable,
  });

  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';

  // The API has no authentication. If it is reachable off-box AND the operator's
  // own key will serve requests, then strangers spend the operator's credits.
  // This is the single most expensive way to misconfigure this server, so it is
  // called out loudly rather than buried in the README.
  if (!loopback && resolver.serverKeyUsable) {
    logger.warn(
      'this server is bound to a non-loopback address AND will serve requests with ' +
        'your own OPENROUTER_API_KEY; anyone who can reach it can spend your credits. ' +
        'Set REQUIRE_USER_API_KEY=true so every visitor must supply their own key.',
      { host }
    );
    console.warn(
      '\n  WARNING: bound to a public address with your own API key enabled.' +
        '\n  Set REQUIRE_USER_API_KEY=true to make visitors bring their own key.\n'
    );
  }

  if (!resolver.serverKeyUsable) {
    // Plain ASCII: this goes to a terminal, and Windows consoles mangle
    // non-ASCII punctuation under the default code page.
    console.log('  No server API key in use - add your own key in the Settings panel.');
  }
  console.log(`\n  Open http://${host}:${port} in your browser\n`);

  let shuttingDown = false;
  /** @param {NodeJS.Signals} signal */
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutting down', { signal });

    // Stop accepting connections, then let in-flight analyses finish.
    server.close((error) => {
      if (error) {
        logger.error('error during shutdown', { error });
        process.exit(1);
      }
      logger.info('server closed cleanly');
      process.exit(0);
    });
    server.closeIdleConnections();

    // Do not hang forever on a client that will not let go.
    setTimeout(() => {
      logger.warn('forcing shutdown after timeout');
      process.exit(1);
    }, 10_000).unref();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  process.on('unhandledRejection', (reason) => {
    logger.error('unhandled promise rejection', { error: reason });
  });
  process.on('uncaughtException', (error) => {
    logger.error('uncaught exception; exiting', { error });
    process.exit(1);
  });
}

// Only boot when executed directly, never on import.
if (require.main === module) {
  main().catch((error) => {
    console.error('Failed to start:', error);
    process.exit(1);
  });
}

module.exports = { createWebServer, deriveRequestTimeout, main };
