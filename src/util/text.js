'use strict';

/**
 * Slack text normalization.
 *
 * Slack delivers message text with its own markup: `<@U123>` mentions,
 * `<#C123|general>` channel refs, `<https://x|label>` links and HTML entities.
 * Feeding that raw into the model wastes tokens and occasionally derails the
 * analysis, so it is stripped before the headline is sent upstream.
 */

/**
 * @param {string} text
 * @returns {string}
 */
function cleanSlackText(text) {
  if (typeof text !== 'string') return '';

  return (
    text
      // <@U123|name> or <@U123>
      .replace(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/gi, '')
      // <#C123|general> -> #general
      .replace(/<#[CG][A-Z0-9]+\|([^>]*)>/gi, '#$1')
      .replace(/<#[CG][A-Z0-9]+>/gi, '')
      // <!here>, <!channel>, <!subteam^S123|@team>
      .replace(/<!(?:here|channel|everyone)(?:\|[^>]*)?>/gi, '')
      .replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>/gi, '$1')
      // <https://example.com|label> -> label, <https://example.com> -> url
      .replace(/<((?:https?|mailto):[^|>]+)\|([^>]*)>/gi, '$2')
      .replace(/<((?:https?|mailto):[^|>]+)>/gi, '$1')
      // HTML entities Slack escapes
      .replace(/&gt;/g, '>')
      .replace(/&lt;/g, '<')
      .replace(/&amp;/g, '&')
      // Collapse runs of spaces/tabs but preserve newlines
      .replace(/[^\S\n]+/g, ' ')
      .trim()
  );
}

/**
 * Split plain text into candidate headlines: one per non-empty line, with list
 * bullets and leading numbering removed.
 *
 * This is the interface-neutral core. It performs no Slack-specific cleanup, so
 * the web interface can reuse the same splitting rules without having `<@U123>`
 * mention stripping or Slack HTML-entity decoding applied to browser input.
 *
 * @param {string} text
 * @returns {string[]}
 */
function splitLines(text) {
  if (typeof text !== 'string') return [];

  return text
    .split('\n')
    .map((line) =>
      line
        .replace(/^\s*[-*\u2022]\s+/, '') // "- item", "* item", bullet
        .replace(/^\s*\d{1,3}[.)]\s+/, '') // "1. item", "2) item"
        // Collapse runs of spaces/tabs so the model is not billed for padding.
        .replace(/[^\S\n]+/g, ' ')
        .trim()
    )
    .filter((line) => line.length > 0);
}

/**
 * Split a Slack message into candidate headlines.
 *
 * Slack markup is stripped first, then the shared line rules are applied.
 *
 * @param {string} text
 * @returns {string[]}
 */
function splitHeadlines(text) {
  return splitLines(cleanSlackText(text));
}

/**
 * Truncate for safe display, on a word boundary where possible.
 *
 * @param {string} text
 * @param {number} maxLength
 * @returns {string}
 */
function truncate(text, maxLength) {
  if (typeof text !== 'string' || text.length <= maxLength) return text ?? '';
  const hard = text.slice(0, maxLength - 1);
  const lastSpace = hard.lastIndexOf(' ');
  const base = lastSpace > maxLength * 0.6 ? hard.slice(0, lastSpace) : hard;
  return `${base.trimEnd()}\u2026`;
}

module.exports = { cleanSlackText, splitLines, splitHeadlines, truncate };
