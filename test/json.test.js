'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { extractJson, findBalanced, stripCodeFences } = require('../src/util/json');

test('parses clean JSON', () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
});

test('parses JSON wrapped in markdown code fences', () => {
  const text = 'Here you go:\n```json\n{"a": 1, "b": [2, 3]}\n```\nHope that helps.';
  assert.deepEqual(extractJson(text), { a: 1, b: [2, 3] });
});

test('stops at the matching brace instead of swallowing trailing prose', () => {
  // The old greedy /\{[\s\S]*\}/ captured through the final brace of the
  // trailing sentence and failed to parse.
  const text = '{"a": 1} Note: use {curly braces} carefully.';
  assert.deepEqual(extractJson(text), { a: 1 });
});

test('ignores braces that appear inside string values', () => {
  const text = 'prefix {"note": "a } brace and a \\" quote", "ok": true} suffix';
  assert.deepEqual(extractJson(text), { note: 'a } brace and a " quote', ok: true });
});

test('handles nested objects and arrays', () => {
  const payload = {
    results: [
      { index: 1, tags: ['a', 'b'] },
      { index: 2, nested: { x: 1 } },
    ],
  };
  const text = `Sure thing.\n${JSON.stringify(payload)}\nDone.`;
  assert.deepEqual(extractJson(text), payload);
});

test('reports a truncated payload distinctly', () => {
  const text = '{"results": [{"index": 1, "importance": 8';
  assert.throws(() => extractJson(text), /cut off before the JSON was complete/);
});

test('rejects empty or non-string input', () => {
  assert.throws(() => extractJson(''), /empty response/);
  assert.throws(() => extractJson('   '), /empty response/);
  assert.throws(() => extractJson(null), /empty response/);
  assert.throws(() => extractJson(undefined), /empty response/);
});

test('rejects text with no JSON at all', () => {
  assert.throws(() => extractJson('I cannot help with that.'), /no JSON value found/);
});

test('extracts a bare top-level array when one is expected', () => {
  assert.deepEqual(extractJson('[{"a":1},{"a":2}]', { expect: 'array' }), [{ a: 1 }, { a: 2 }]);
});

test('allows a wrapper object when an array is expected', () => {
  // JSON mode forbids a bare top-level array on most providers, so the wrapper
  // form must be accepted and unwrapped by the caller.
  const value = extractJson('{"results":[{"a":1}]}', { expect: 'array' });
  assert.deepEqual(value, { results: [{ a: 1 }] });
});

test('rejects an array when an object is required', () => {
  assert.throws(() => extractJson('[1,2,3]', { expect: 'object' }), /expected a JSON object/);
});

test('findBalanced flags unterminated input', () => {
  assert.deepEqual(findBalanced('{"a":1}', '{'), { value: '{"a":1}', truncated: false });
  assert.equal(findBalanced('{"a":1', '{').truncated, true);
  assert.equal(findBalanced('no braces here', '{'), null);
});

test('stripCodeFences leaves unfenced text untouched', () => {
  assert.equal(stripCodeFences('{"a":1}'), '{"a":1}');
  assert.equal(stripCodeFences('```\n{"a":1}\n```'), '{"a":1}');
});
