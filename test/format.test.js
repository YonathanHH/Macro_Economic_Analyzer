'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildSingleAnalysisMessage,
  buildBulkAnalysisMessage,
  buildErrorMessage,
  chunkText,
  escape,
  importanceEmoji,
  MAX_BLOCKS,
  MAX_SECTION_TEXT,
} = require('../src/slack/format');
const { validSinglePayload } = require('./helpers');

/** @param {object[]} blocks */
function allText(blocks) {
  return JSON.stringify(blocks);
}

test('single message renders Block Kit with a fallback text', () => {
  const analysis = { ...validSinglePayload(), headline: 'US CPI rises 3.4%' };
  const message = buildSingleAnalysisMessage(analysis);

  assert.ok(Array.isArray(message.blocks));
  assert.ok(message.text.length > 0);
  assert.ok(message.text.includes('8.4/10'));

  const rendered = allText(message.blocks);
  assert.ok(rendered.includes('Importance: 8.4/10'));
  assert.ok(rendered.includes('Inflation'));
  assert.ok(rendered.includes('Analyst detail'));
  assert.ok(rendered.includes('US10Y'));
});

test('single message splits multi-paragraph detail into separate blocks', () => {
  const analysis = {
    ...validSinglePayload(),
    analyst_detail: 'Para one.\n\nPara two.\n\nPara three.',
  };
  const message = buildSingleAnalysisMessage(analysis);
  const rendered = allText(message.blocks);

  assert.ok(rendered.includes('Para one.'));
  assert.ok(rendered.includes('Para three.'));
});

test('single message omits the movement section when there is nothing to show', () => {
  const analysis = {
    ...validSinglePayload(),
    potential_market_movement: { bullish: [], bearish: [], neutral_or_mixed: [], analysis: '' },
    suggested_symbols: [],
  };
  const rendered = allText(buildSingleAnalysisMessage(analysis).blocks);

  assert.ok(!rendered.includes('Potential market movement'));
  assert.ok(!rendered.includes('Symbols to watch'));
});

test('single message never exceeds Slack block and section limits', () => {
  const analysis = {
    ...validSinglePayload(),
    analyst_detail: 'word '.repeat(20_000),
    potential_market_movement: {
      bullish: Array.from({ length: 60 }, (_, i) => `asset-${i}`),
      bearish: [],
      neutral_or_mixed: [],
      analysis: 'x'.repeat(9_000),
    },
  };
  const message = buildSingleAnalysisMessage(analysis);

  assert.ok(message.blocks.length <= MAX_BLOCKS, 'block count within limit');
  assert.ok(message.text.length <= 3000, 'fallback text within limit');
  for (const block of message.blocks) {
    if (block.type === 'section' && block.text) {
      assert.ok(block.text.text.length <= MAX_SECTION_TEXT);
    }
  }
});

test('bulk message shows the headline text for each rank', () => {
  const results = [
    {
      index: 0,
      headline: 'Fed cuts rates 50bp',
      importance: 9.2,
      category: 'Central Bank',
      why_it_matters: 'Big surprise.',
      bullish: ['Gold'],
      bearish: ['USD'],
      suggested_symbols: ['DXY'],
    },
    {
      index: 1,
      headline: 'Oil surges on OPEC cuts',
      importance: 7,
      category: 'Energy',
      why_it_matters: 'Supply tightens.',
      bullish: ['WTI'],
      bearish: [],
      suggested_symbols: ['WTI'],
    },
  ];
  const rendered = allText(buildBulkAnalysisMessage(results).blocks);

  assert.ok(rendered.includes('Fed cuts rates 50bp'));
  assert.ok(rendered.includes('Oil surges on OPEC cuts'));
  assert.ok(rendered.includes('Central Bank'));
});

test('bulk message groups low-importance headlines separately', () => {
  const results = [
    {
      index: 0,
      headline: 'Major macro event',
      importance: 8,
      category: 'Macro',
      why_it_matters: 'Matters.',
      bullish: [],
      bearish: [],
      suggested_symbols: [],
    },
    {
      index: 1,
      headline: 'Trivial product news',
      importance: 2,
      category: 'Consumer',
      why_it_matters: 'Minor.',
      bullish: [],
      bearish: [],
      suggested_symbols: [],
    },
  ];
  const rendered = allText(buildBulkAnalysisMessage(results, { lowPriorityThreshold: 3 }).blocks);

  assert.ok(rendered.includes('Low priority'));
  assert.ok(rendered.includes('Trivial product news'));
});

test('bulk message surfaces warnings', () => {
  const results = [
    {
      index: 0,
      headline: 'A headline',
      importance: 5,
      category: 'Macro',
      why_it_matters: 'Reason.',
      bullish: [],
      bearish: [],
      suggested_symbols: [],
    },
  ];
  const rendered = allText(
    buildBulkAnalysisMessage(results, { warnings: ['1 of 2 headline(s) were not returned'] }).blocks
  );
  assert.ok(rendered.includes('not returned'));
});

test('bulk message stays within the block limit for a large batch', () => {
  const results = Array.from({ length: 60 }, (_, i) => ({
    index: i,
    headline: `Headline number ${i}`,
    importance: 9,
    category: 'Macro',
    why_it_matters: 'Reason.',
    bullish: ['SPX'],
    bearish: ['DXY'],
    suggested_symbols: ['SPX'],
  }));
  const message = buildBulkAnalysisMessage(results);
  assert.ok(message.blocks.length <= MAX_BLOCKS);
});

test('error message shows only the vetted text plus a reference id', () => {
  const message = buildErrorMessage('the analysis timed out', 'abc12345');
  assert.equal(message.text, ':warning: Sorry, the analysis timed out.');
  assert.ok(allText(message.blocks).includes('abc12345'));
});

test('escape neutralizes Slack markup characters', () => {
  assert.equal(escape('a < b & c > d'), 'a &lt; b &amp; c &gt; d');
});

test('user content cannot inject Slack markup', () => {
  const analysis = {
    ...validSinglePayload(),
    category: '<!channel>',
    headline: '<@U123456> ping',
  };
  const rendered = allText(buildSingleAnalysisMessage(analysis).blocks);

  assert.ok(!rendered.includes('<!channel>'));
  assert.ok(!rendered.includes('<@U123456>'));
  assert.ok(rendered.includes('&lt;!channel&gt;'));
});

test('chunkText splits on paragraph boundaries without cutting words', () => {
  const chunks = chunkText('a'.repeat(100) + '\n\n' + 'b'.repeat(100), 150);
  assert.equal(chunks.length, 2);
  assert.ok(chunks.every((chunk) => chunk.length <= 150));
});

test('chunkText handles a single oversized word without dropping content', () => {
  const chunks = chunkText('x'.repeat(500), 100);
  assert.ok(chunks.length >= 5);
  assert.ok(chunks.every((chunk) => chunk.length <= 100));
  assert.equal(chunks.join(''), 'x'.repeat(500));
});

test('chunkText returns an empty array for blank input', () => {
  assert.deepEqual(chunkText(''), []);
  assert.deepEqual(chunkText('   '), []);
});

test('importance emoji escalates with the score', () => {
  assert.equal(importanceEmoji(9.5), ':rotating_light:');
  assert.equal(importanceEmoji(8.1), ':red_circle:');
  assert.equal(importanceEmoji(7.2), ':large_orange_circle:');
  assert.equal(importanceEmoji(5.5), ':large_yellow_circle:');
  assert.equal(importanceEmoji(1), ':white_circle:');
});
