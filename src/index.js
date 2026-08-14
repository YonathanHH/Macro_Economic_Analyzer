'use strict';

const { App } = require('@slack/bolt');
const dotenv = require('dotenv');

dotenv.config({ quiet: true });

const { loadConfig, ConfigError } = require('./config');
const Analyzer = require('./analyzer');
const { Logger, addSecret } = require('./util/logger');
const { createMessageHandler } = require('./slack/handler');

/**
 * Wire the application together without starting it, so tests and tooling can
 * import this module without opening a socket. The previous version started
 * the bot as an import side effect, which made it untestable.
 *
 * @param {object} [options]
 * @param {Record<string, string | undefined>} [options.env]
 * @returns {{app: import('@slack/bolt').App, config: object, logger: Logger, analyzer: Analyzer}}
 */
function createBot({ env = process.env } = {}) {
  const config = loadConfig(env);

  // Register secrets so they can never appear in a log line.
  addSecret(config.slack.botToken);
  addSecret(config.slack.appToken);
  addSecret(config.openRouter.apiKey);

  const logger = new Logger({ level: config.logLevel });
  const analyzer = new Analyzer({ config, logger: logger.child({ component: 'analyzer' }) });

  const app = new App({
    token: config.slack.botToken,
    appToken: config.slack.appToken,
    socketMode: true,
    // Belt and braces alongside the explicit self-check in the handler.
    ignoreSelf: true,
    logLevel: config.logLevel === 'debug' ? 'debug' : 'warn',
  });

  /** @type {string | undefined} */
  let cachedBotUserId;
  /** @type {Promise<string | undefined> | undefined} */
  let botUserIdPromise;

  /**
   * Resolve and cache the bot's own user ID. Failures are not cached, so a
   * transient auth.test outage does not permanently disable self-detection.
   */
  async function getBotUserId() {
    if (cachedBotUserId) return cachedBotUserId;
    if (!botUserIdPromise) {
      botUserIdPromise = app.client.auth
        .test()
        .then((result) => {
          cachedBotUserId = /** @type {string} */ (result.user_id);
          return cachedBotUserId;
        })
        .finally(() => {
          botUserIdPromise = undefined;
        });
    }
    return botUserIdPromise;
  }

  app.message(
    createMessageHandler({
      analyzer,
      config,
      logger: logger.child({ component: 'handler' }),
      getBotUserId,
    })
  );

  // Catch anything a listener throws that is not already handled.
  app.error(async (error) => {
    logger.error('unhandled Bolt error', { error });
  });

  return { app, config, logger, analyzer };
}

/**
 * Boot the bot and install signal handlers.
 * @returns {Promise<void>}
 */
async function main() {
  let bot;
  try {
    bot = createBot();
  } catch (error) {
    if (error instanceof ConfigError) {
      // Config problems are operator errors: print them plainly, no stack.
      console.error(`\n${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }

  const { app, config, logger } = bot;

  await app.start();
  logger.info('Macro Headline Analyst is running (Socket Mode)', {
    channels: config.slack.channelIds,
    model: config.openRouter.model,
    logLevel: config.logLevel,
    maxConcurrent: config.analysis.maxConcurrent,
  });

  let shuttingDown = false;
  /** @param {NodeJS.Signals} signal */
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutting down', { signal });
    try {
      await app.stop();
      logger.info('socket closed cleanly');
      process.exit(0);
    } catch (error) {
      logger.error('error during shutdown', { error });
      process.exit(1);
    }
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

module.exports = { createBot, main };
