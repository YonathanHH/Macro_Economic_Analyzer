'use strict';

const { truncate } = require('../util/text');

/**
 * Slack Block Kit builders.
 *
 * Replaces the previous single plain-text blob, which had no structure and
 * could silently exceed Slack's limits. Hard limits enforced here:
 *   - 50 blocks per message
 *   - 3000 characters per section text
 *   - 150 characters per header
 */
const MAX_BLOCKS = 50;
const MAX_SECTION_TEXT = 3000;
const MAX_HEADER_TEXT = 150;
const MAX_FALLBACK_TEXT = 3000;

/**
 * Escape the three characters Slack treats as markup control characters.
 * @param {string} text
 * @returns {string}
 */
function escape(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * @param {number} importance
 * @returns {string}
 */
function importanceEmoji(importance) {
  if (importance >= 9) return ':rotating_light:';
  if (importance >= 8) return ':red_circle:';
  if (importance >= 7) return ':large_orange_circle:';
  if (importance >= 5) return ':large_yellow_circle:';
  return ':white_circle:';
}

/**
 * Split text into chunks that fit a section block, breaking on paragraph then
 * line then word boundaries so words are never cut in half.
 *
 * @param {string} text
 * @param {number} [limit]
 * @returns {string[]}
 */
function chunkText(text, limit = MAX_SECTION_TEXT) {
  const source = String(text ?? '').trim();
  if (source === '') return [];
  if (source.length <= limit) return [source];

  /** @type {string[]} */
  const chunks = [];
  let current = '';

  const flush = () => {
    if (current.trim() !== '') chunks.push(current.trim());
    current = '';
  };

  for (const paragraph of source.split(/\n\n+/)) {
    const candidate = current === '' ? paragraph : `${current}\n\n${paragraph}`;
    if (candidate.length <= limit) {
      current = candidate;
      continue;
    }
    flush();

    if (paragraph.length <= limit) {
      current = paragraph;
      continue;
    }

    // Paragraph alone is oversized: fall back to word splitting, and hard-split
    // any single word longer than the limit so no content is ever dropped.
    let line = '';
    for (const word of paragraph.split(/\s+/)) {
      const wordCandidate = line === '' ? word : `${line} ${word}`;
      if (wordCandidate.length <= limit) {
        line = wordCandidate;
        continue;
      }

      if (line !== '') {
        chunks.push(line);
        line = '';
      }

      let rest = word;
      while (rest.length > limit) {
        chunks.push(rest.slice(0, limit));
        rest = rest.slice(limit);
      }
      line = rest;
    }
    current = line;
  }
  flush();

  return chunks;
}

/** @param {string} text */
function section(text) {
  return { type: 'section', text: { type: 'mrkdwn', text: truncate(text, MAX_SECTION_TEXT) } };
}

/** @param {string} text */
function header(text) {
  return {
    type: 'header',
    text: { type: 'plain_text', text: truncate(escape(text), MAX_HEADER_TEXT), emoji: true },
  };
}

/** @param {string} text */
function context(text) {
  return {
    type: 'context',
    elements: [{ type: 'mrkdwn', text: truncate(text, MAX_SECTION_TEXT) }],
  };
}

function divider() {
  return { type: 'divider' };
}

/**
 * @param {string[]} items
 * @returns {string}
 */
function formatList(items) {
  if (!Array.isArray(items) || items.length === 0) return '_None_';
  return items.map((item) => `\u2022 ${escape(item)}`).join('\n');
}

/**
 * Render symbols as inline code, which is monospaced and easy to copy.
 * @param {string[]} symbols
 * @returns {string}
 */
function formatSymbols(symbols) {
  if (!Array.isArray(symbols) || symbols.length === 0) return '_None suggested_';
  return symbols.map((symbol) => `\`${escape(symbol)}\``).join('  ');
}

/**
 * Trim a block list to Slack's per-message maximum.
 * @param {object[]} blocks
 * @returns {object[]}
 */
function capBlocks(blocks) {
  if (blocks.length <= MAX_BLOCKS) return blocks;
  return [
    ...blocks.slice(0, MAX_BLOCKS - 1),
    context(':scissors: _Output truncated to fit Slack limits._'),
  ];
}

/**
 * Build the message for a single deep analysis.
 *
 * @param {object} analysis
 * @returns {{text: string, blocks: object[]}}
 */
function buildSingleAnalysisMessage(analysis) {
  const score = analysis.importance.toFixed(1);
  const emoji = importanceEmoji(analysis.importance);
  const movement = analysis.potential_market_movement ?? {};

  /** @type {object[]} */
  const blocks = [
    section(`${emoji} *Importance: ${score}/10*  \u2022  :label: *${escape(analysis.category)}*`),
  ];

  if (analysis.headline) {
    blocks.push(context(`:newspaper: ${escape(truncate(analysis.headline, 400))}`));
  }

  blocks.push(divider(), section('*:brain: Analyst detail*'));
  for (const chunk of chunkText(analysis.analyst_detail)) {
    blocks.push(section(escape(chunk)));
  }

  const hasMovement =
    (movement.bullish?.length ?? 0) > 0 ||
    (movement.bearish?.length ?? 0) > 0 ||
    (movement.neutral_or_mixed?.length ?? 0) > 0 ||
    Boolean(movement.analysis);

  if (hasMovement) {
    blocks.push(divider(), section('*:chart_with_upwards_trend: Potential market movement*'));

    // fields render as a two-column grid, which is far more compact than the
    // previous stacked plain-text lists.
    const fields = [
      { type: 'mrkdwn', text: `:green_circle: *Bullish*\n${formatList(movement.bullish)}` },
      { type: 'mrkdwn', text: `:red_circle: *Bearish*\n${formatList(movement.bearish)}` },
    ];
    if ((movement.neutral_or_mixed?.length ?? 0) > 0) {
      fields.push({
        type: 'mrkdwn',
        text: `:white_circle: *Neutral / mixed*\n${formatList(movement.neutral_or_mixed)}`,
      });
    }
    blocks.push({ type: 'section', fields });

    for (const chunk of chunkText(movement.analysis)) {
      blocks.push(section(escape(chunk)));
    }
  }

  if (analysis.suggested_symbols?.length > 0) {
    blocks.push(
      divider(),
      section(`*:desktop_computer: Symbols to watch*\n${formatSymbols(analysis.suggested_symbols)}`)
    );
  }

  return {
    // Fallback text drives notifications and accessibility.
    text: truncate(
      `Importance ${score}/10 - ${analysis.category}: ${analysis.analyst_detail}`,
      MAX_FALLBACK_TEXT
    ),
    blocks: capBlocks(blocks),
  };
}

/**
 * Build the ranking message for a bulk analysis.
 *
 * @param {object[]} results
 * @param {object} [options]
 * @param {number} [options.lowPriorityThreshold]
 * @param {string[]} [options.warnings]
 * @returns {{text: string, blocks: object[]}}
 */
function buildBulkAnalysisMessage(results, { lowPriorityThreshold = 3, warnings = [] } = {}) {
  const ranked = results.filter((r) => r.importance > lowPriorityThreshold);
  const low = results.filter((r) => r.importance <= lowPriorityThreshold);

  /** @type {object[]} */
  const blocks = [header(`Macro headline ranking (${results.length})`)];

  ranked.forEach((result, position) => {
    const score = Number.isInteger(result.importance)
      ? String(result.importance)
      : result.importance.toFixed(1);

    const lines = [
      `${importanceEmoji(result.importance)} *${position + 1}. ${score}/10 \u2022 ${escape(
        result.category
      )}*`,
      `*${escape(truncate(result.headline ?? '', 300))}*`,
      `_${escape(result.why_it_matters)}_`,
    ];

    const direction = [];
    if (result.bullish?.length > 0) {
      direction.push(`:green_circle: ${result.bullish.map(escape).join(', ')}`);
    }
    if (result.bearish?.length > 0) {
      direction.push(`:red_circle: ${result.bearish.map(escape).join(', ')}`);
    }
    if (direction.length > 0) lines.push(direction.join('   '));

    if (result.suggested_symbols?.length > 0) {
      lines.push(formatSymbols(result.suggested_symbols));
    }

    blocks.push(section(lines.join('\n')));
  });

  if (low.length > 0) {
    blocks.push(divider(), section('*:white_circle: Low priority*'));
    const lowLines = low.map((result) => {
      const score = Number.isInteger(result.importance)
        ? String(result.importance)
        : result.importance.toFixed(1);
      return `\u2022 *${score}/10* ${escape(truncate(result.headline ?? result.category, 160))}`;
    });
    for (const chunk of chunkText(lowLines.join('\n'))) {
      blocks.push(context(chunk));
    }
  }

  if (warnings.length > 0) {
    blocks.push(context(`:warning: ${escape(warnings.join(' \u2022 '))}`));
  }

  return {
    text: truncate(
      `Macro headline ranking: ${results.length} headline(s) analyzed.`,
      MAX_FALLBACK_TEXT
    ),
    blocks: capBlocks(blocks),
  };
}

/**
 * Build a user-facing error message. Only the vetted `userMessage` is shown;
 * raw provider text never reaches Slack.
 *
 * @param {string} userMessage
 * @param {string} [errorId]
 * @returns {{text: string, blocks: object[]}}
 */
function buildErrorMessage(userMessage, errorId) {
  const base = `:warning: Sorry, ${userMessage}.`;
  const withId = errorId ? `${base}\n\`ref: ${escape(errorId)}\`` : base;
  return { text: base, blocks: [section(withId)] };
}

module.exports = {
  buildSingleAnalysisMessage,
  buildBulkAnalysisMessage,
  buildErrorMessage,
  chunkText,
  escape,
  formatList,
  formatSymbols,
  importanceEmoji,
  MAX_BLOCKS,
  MAX_SECTION_TEXT,
};
