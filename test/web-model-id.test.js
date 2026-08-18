'use strict';

/**
 * Tests for the model-ID parser shared by the browser and the server.
 *
 * This is the one piece of the settings panel that is not a thin wrapper around
 * the DOM, and it decides what gets sent upstream as a model name, so it is
 * tested directly rather than through the UI.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseModelId, isValidModelId, looksLikeModelSlug } = require('../src/web/public/model-id');

test('a bare slug is passed through untouched', () => {
  for (const id of [
    'openai/gpt-oss-20b:free',
    'nvidia/nemotron-3-super-120b-a12b:free',
    'anthropic/claude-3.5-sonnet',
    'openrouter/auto',
    'mistralai/mistral-7b-instruct:nitro',
  ]) {
    assert.equal(parseModelId(id), id);
  }
});

test('a slug survives the clipboard', () => {
  // Copying out of docs, a JSON snippet, or a chat message drags characters in.
  assert.equal(parseModelId('  openai/gpt-4o  '), 'openai/gpt-4o');
  assert.equal(parseModelId('"openai/gpt-4o"'), 'openai/gpt-4o');
  assert.equal(parseModelId('`openai/gpt-4o`'), 'openai/gpt-4o');
  assert.equal(parseModelId('  "openai/gpt-4o",  '), 'openai/gpt-4o');
  assert.equal(parseModelId("'openai/gpt-4o';"), 'openai/gpt-4o');
  assert.equal(parseModelId('/openai/gpt-4o/'), 'openai/gpt-4o');
});

test('a model page URL is reduced to its slug', () => {
  const cases = {
    // What the address bar actually holds on a model page.
    'https://openrouter.ai/openai/gpt-4o': 'openai/gpt-4o',
    'https://openrouter.ai/models/openai/gpt-4o': 'openai/gpt-4o',
    'openrouter.ai/nvidia/nemotron-nano-9b-v2:free': 'nvidia/nemotron-nano-9b-v2:free',
    'https://openrouter.ai/api/v1/models/openai/gpt-oss-20b:free': 'openai/gpt-oss-20b:free',
    'http://openrouter.ai/openai/gpt-4o': 'openai/gpt-4o',
    'https://www.openrouter.ai/openai/gpt-4o': 'openai/gpt-4o',
    // Tabs on the model page are not part of the identifier.
    'https://openrouter.ai/openai/gpt-4o/providers': 'openai/gpt-4o',
    'https://openrouter.ai/openai/gpt-4o/apps?utm_source=x': 'openai/gpt-4o',
    'https://openrouter.ai/openai/gpt-4o/': 'openai/gpt-4o',
    'https://openrouter.ai/openai/gpt-4o#pricing': 'openai/gpt-4o',
    '  https://openrouter.ai/openai/gpt-4o  ': 'openai/gpt-4o',
  };

  for (const [url, expected] of Object.entries(cases)) {
    assert.equal(parseModelId(url), expected, url);
  }
});

test('the free variant of a model page keeps its suffix', () => {
  // The web page distinguishes variants with a query parameter; the API uses a
  // suffix on the slug. Pasting the free page must not silently select the paid
  // model, which would spend real credits.
  assert.equal(
    parseModelId('https://openrouter.ai/openai/gpt-oss-20b?variant=free'),
    'openai/gpt-oss-20b:free'
  );
  assert.equal(parseModelId('https://openrouter.ai/models/x/y?variant=nitro'), 'x/y:nitro');

  // An explicit suffix wins; it is the more specific of the two.
  assert.equal(parseModelId('https://openrouter.ai/x/y:free?variant=beta'), 'x/y:free');
  assert.equal(parseModelId('https://openrouter.ai/x/y?variant='), 'x/y');
});

test('a URL that names no model yields nothing', () => {
  // Critical: a bare URL consists only of characters a slug may contain, so
  // returning it unchanged would send `https://openrouter.ai/models` upstream as
  // a model name instead of failing validation.
  for (const url of [
    'https://openrouter.ai',
    'https://openrouter.ai/',
    'https://openrouter.ai/models',
    'https://openrouter.ai/models?q=nemotron',
    'openrouter.ai',
    'https://openrouter.ai/rankings',
    'http://',
  ]) {
    assert.equal(parseModelId(url), '', url);
  }
});

test('non-strings and empty input yield nothing', () => {
  for (const value of [undefined, null, 42, {}, [], '', '   ', '""']) {
    assert.equal(parseModelId(value), '');
  }
});

test('a parsed ID is validated on shape alone', () => {
  assert.ok(isValidModelId('openai/gpt-4o'));
  assert.ok(isValidModelId('vendor/name:free'));
  // Structure is left to OpenRouter; only unsafe content is refused.
  assert.ok(isValidModelId('one/two/three'));

  for (const bad of [
    '',
    'vendor/model name',
    'vendor/model\r\nX-Evil: 1',
    'vendor/model\u0000',
    'vendor/model?query=1',
    'a'.repeat(129),
    42,
    undefined,
  ]) {
    assert.equal(isValidModelId(bad), false, String(bad));
  }
});

test('slug shape is advisory, and only used to warn', () => {
  assert.ok(looksLikeModelSlug('openai/gpt-4o'));
  assert.ok(looksLikeModelSlug('nvidia/nemotron-3-super-120b-a12b:free'));

  for (const odd of ['auto', 'one/two/three', 'vendor/name:a:b', 'vendor/', '/name', 42]) {
    assert.equal(looksLikeModelSlug(odd), false, String(odd));
  }
});
