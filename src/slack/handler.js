'use strict';

const { splitHeadlines } = require('../util/text');
const { toAnalyzerError } = require('../util/errors');
const { createLimiter } = require('../util/limiter');
const { createSeenCache } = require('../util/dedupe');
const {
  buildSingleAnalysisMessage,
  buildBulkAnalysisMessage,
  buildErrorMessage,
} = require('./format');

/**
 * Message subtypes that carry real user text worth analyzing.
 *
 * Everything else (message_changed, message_deleted, channel_join, pins, and
 * so on) is ignored. Previously every subtype reached the handler, so editing
 * any message produced a `message_changed` event with no top-level `text`,
 * which made the bot post "Please provide a valid headline to analyze" into
 * the channel.
 */
const ANALYZABLE_SUBTYPES = new Set([undefined, 'file_share', 'thread_broadcast']);

/**
 * Reasons a message is skipped, exposed for logging and tests.
 * @readonly
 */
const SkipReason = {
  SUBTYPE: 'unsupported_subtype',
  CHANNEL: 'channel_not_watched',
  THREAD_REPLY: 'thread_reply',
  SELF: 'own_message',
  OTHER_BOT: 'other_bot',
  HIDDEN: 'hidden_message',
  DUPLICATE: 'duplicate_event',
  EMPTY: 'no_text',
  NOT_HEADLINE: 'not_a_headline',
};

/**
 * Build the Slack message handler.
 *
 * Returned as a factory so the whole pipeline can be unit-tested with a stub
 * analyzer and a stub `say`, with no Slack connection and no API credits.
 *
 * @param {object} deps
 * @param {object} deps.analyzer
 * @param {object} deps.config
 * @param {object} deps.logger
 * @param {() => Promise<string | undefined>} deps.getBotUserId
 * @param {object} [deps.limiter]
 * @param {object} [deps.seenCache]
 */
function createMessageHandler({
  analyzer,
  config,
  logger,
  getBotUserId,
  limiter = createLimiter(config.analysis.maxConcurrent),
  seenCache = createSeenCache(),
}) {
  const watchedChannels = new Set(config.slack.channelIds);
  const allowedBotIds = new Set(config.slack.allowedBotIds);

  /**
   * Decide whether a message should be analyzed.
   *
   * @param {any} message
   * @param {string | undefined} botUserId
   * @returns {{skip: true, reason: string} | {skip: false}}
   */
  function screen(message, botUserId) {
    if (!ANALYZABLE_SUBTYPES.has(message.subtype)) {
      return { skip: true, reason: SkipReason.SUBTYPE };
    }
    if (message.hidden === true) {
      return { skip: true, reason: SkipReason.HIDDEN };
    }
    if (!watchedChannels.has(message.channel)) {
      return { skip: true, reason: SkipReason.CHANNEL };
    }
    // A reply inside a thread has thread_ts pointing at the parent. Analyzing
    // those turned every follow-up comment into a new analysis.
    if (message.thread_ts && message.thread_ts !== message.ts) {
      return { skip: true, reason: SkipReason.THREAD_REPLY };
    }
    if (botUserId && message.user === botUserId) {
      return { skip: true, reason: SkipReason.SELF };
    }
    if (message.bot_id || message.subtype === 'bot_message') {
      const allowed = config.slack.analyzeBotMessages || allowedBotIds.has(message.bot_id);
      if (!allowed) return { skip: true, reason: SkipReason.OTHER_BOT };
    }
    return { skip: false };
  }

  /**
   * @param {object} params
   * @param {any} params.message
   * @param {Function} params.say
   */
  return async function handleMessage({ message, say }) {
    const log = logger.child({ channel: message?.channel, ts: message?.ts });

    /**
     * Reply in the thread of the triggering message.
     * @param {{text: string, blocks?: object[]}} payload
     */
    const reply = (payload) => say({ ...payload, thread_ts: message.ts });

    try {
      let botUserId;
      try {
        botUserId = await getBotUserId();
      } catch (error) {
        // Not fatal: the Bolt `ignoreSelf` option is the primary self-guard.
        log.warn('could not resolve bot user id', { error });
      }

      const screened = screen(message, botUserId);
      if (screened.skip) {
        log.debug('skipping message', { reason: screened.reason, subtype: message.subtype });
        return;
      }

      const eventKey = `${message.channel}:${message.ts}`;
      if (seenCache.checkAndAdd(eventKey)) {
        log.debug('skipping message', { reason: SkipReason.DUPLICATE });
        return;
      }

      const headlines = splitHeadlines(message.text ?? '');
      if (headlines.length === 0) {
        // Stay silent. Posting an error here was pure channel noise.
        log.debug('skipping message', { reason: SkipReason.EMPTY });
        return;
      }

      const { maxHeadlinesPerMessage } = config.analysis;
      if (headlines.length > maxHeadlinesPerMessage) {
        log.info('message exceeded headline limit', { count: headlines.length });
        await reply(
          buildErrorMessage(
            `that message has ${headlines.length} lines and I can analyze at most ` +
              `${maxHeadlinesPerMessage} at once`
          )
        );
        return;
      }

      log.info('analyzing message', { headlines: headlines.length, queued: limiter.pending });

      await limiter.run(async () => {
        if (headlines.length === 1) {
          await handleSingle(headlines[0], reply, log);
        } else {
          await handleBulk(headlines, reply, log);
        }
      });
    } catch (error) {
      const analyzerError = toAnalyzerError(error);
      log.error('failed to handle message', {
        errorId: analyzerError.errorId,
        status: analyzerError.status,
        error: analyzerError,
      });
      try {
        await reply(buildErrorMessage(analyzerError.userMessage, analyzerError.errorId));
      } catch (replyError) {
        log.error('failed to deliver error reply', { error: replyError });
      }
    }
  };

  /**
   * @param {string} headline
   * @param {(payload: object) => Promise<unknown>} reply
   * @param {object} log
   */
  async function handleSingle(headline, reply, log) {
    const started = Date.now();
    const analysis = await analyzer.analyzeHeadline(headline);

    if (!analysis.is_headline) {
      log.info('input was not a headline; staying silent', {
        durationMs: Date.now() - started,
      });
      return;
    }

    log.info('analysis complete', {
      importance: analysis.importance,
      category: analysis.category,
      durationMs: Date.now() - started,
    });
    await reply(buildSingleAnalysisMessage(analysis));
  }

  /**
   * @param {string[]} headlines
   * @param {(payload: object) => Promise<unknown>} reply
   * @param {object} log
   */
  async function handleBulk(headlines, reply, log) {
    const started = Date.now();
    const { results, warnings } = await analyzer.analyzeHeadlinesBulk(headlines);

    // Drop lines the model flagged as non-headlines, but never end up with an
    // empty ranking just because the model was over-eager.
    const usable = results.filter((result) => result.is_headline !== false);
    const finalResults = usable.length > 0 ? usable : results;

    log.info('bulk analysis complete', {
      requested: headlines.length,
      returned: finalResults.length,
      warnings: warnings.length,
      durationMs: Date.now() - started,
    });

    await reply(
      buildBulkAnalysisMessage(finalResults, {
        lowPriorityThreshold: config.analysis.lowPriorityThreshold,
        warnings,
      })
    );
  }
}

module.exports = { createMessageHandler, ANALYZABLE_SUBTYPES, SkipReason };
