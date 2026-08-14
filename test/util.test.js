'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createLimiter } = require('../src/util/limiter');
const { createSeenCache } = require('../src/util/dedupe');
const { cleanSlackText, splitHeadlines, truncate } = require('../src/util/text');
const { Logger, redactString, addSecret } = require('../src/util/logger');

test('limiter never exceeds its concurrency cap', async () => {
  const limiter = createLimiter(2);
  let active = 0;
  let peak = 0;

  const task = () =>
    limiter.run(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
    });

  await Promise.all(Array.from({ length: 10 }, task));
  assert.equal(peak, 2);
  assert.equal(limiter.active, 0);
  assert.equal(limiter.pending, 0);
});

test('limiter releases its slot when a task rejects', async () => {
  const limiter = createLimiter(1);
  await assert.rejects(
    limiter.run(() => Promise.reject(new Error('boom'))),
    /boom/
  );
  assert.equal(limiter.active, 0);
  assert.equal(await limiter.run(() => 'recovered'), 'recovered');
});

test('limiter rejects an invalid cap', () => {
  assert.throws(() => createLimiter(0), TypeError);
  assert.throws(() => createLimiter(1.5), TypeError);
});

test('seen cache detects duplicate delivery of the same event', () => {
  const cache = createSeenCache();
  assert.equal(cache.checkAndAdd('C1:1700000000.0001'), false);
  assert.equal(cache.checkAndAdd('C1:1700000000.0001'), true);
  assert.equal(cache.checkAndAdd('C1:1700000000.0002'), false);
});

test('seen cache expires entries after the ttl', () => {
  let now = 1_000;
  const cache = createSeenCache({ ttlMs: 100, now: () => now });
  cache.checkAndAdd('key');
  assert.equal(cache.checkAndAdd('key'), true);
  now += 500;
  assert.equal(cache.checkAndAdd('key'), false);
});

test('seen cache is bounded', () => {
  const cache = createSeenCache({ maxEntries: 10 });
  for (let i = 0; i < 100; i += 1) cache.checkAndAdd(`key-${i}`);
  assert.ok(cache.size <= 10);
});

test('cleanSlackText strips Slack markup', () => {
  assert.equal(cleanSlackText('<@U123456> hello'), 'hello');
  assert.equal(cleanSlackText('see <#C123456|markets> now'), 'see #markets now');
  assert.equal(cleanSlackText('<https://example.com|Fed cuts rates>'), 'Fed cuts rates');
  assert.equal(cleanSlackText('<https://example.com>'), 'https://example.com');
  assert.equal(cleanSlackText('CPI &gt; expected &amp; rising'), 'CPI > expected & rising');
  assert.equal(cleanSlackText('<!channel> urgent'), 'urgent');
});

test('cleanSlackText preserves newlines but collapses spaces', () => {
  assert.equal(cleanSlackText('a    b\n\nc   d'), 'a b\n\nc d');
});

test('splitHeadlines removes bullets and numbering', () => {
  const text = '1. Fed cuts rates\n- Oil surges\n* Gold slips\n\n\u2022 Yen weakens';
  assert.deepEqual(splitHeadlines(text), [
    'Fed cuts rates',
    'Oil surges',
    'Gold slips',
    'Yen weakens',
  ]);
});

test('splitHeadlines returns an empty array for blank input', () => {
  assert.deepEqual(splitHeadlines('   \n\n  '), []);
  assert.deepEqual(splitHeadlines(''), []);
});

test('truncate breaks on a word boundary and adds an ellipsis', () => {
  assert.equal(truncate('short', 20), 'short');
  const result = truncate('the quick brown fox jumps over', 20);
  assert.ok(result.length <= 20);
  assert.ok(result.endsWith('\u2026'));
});

test('logger redacts Slack and OpenRouter tokens', () => {
  assert.equal(redactString('token xoxb-1111-2222-abcdef'), 'token [REDACTED]');
  assert.equal(redactString('app xapp-1-A0-123-deadbeef'), 'app [REDACTED]');
  assert.equal(redactString('key sk-or-v1-abcdef0123456789'), 'key [REDACTED]');
  assert.equal(redactString('Authorization: Bearer abc.def-123'), 'Authorization: [REDACTED]');
});

test('logger redacts registered exact secrets', () => {
  addSecret('super-secret-channel-key');
  assert.equal(redactString('value=super-secret-channel-key'), 'value=[REDACTED]');
});

test('logger honours its level', () => {
  const lines = [];
  const sink = {
    log: (l) => lines.push(l),
    warn: (l) => lines.push(l),
    error: (l) => lines.push(l),
  };
  const logger = new Logger({ level: 'warn', sink });

  logger.debug('debug line');
  logger.info('info line');
  logger.warn('warn line');
  logger.error('error line');

  assert.equal(lines.length, 2);
  assert.ok(lines[0].includes('warn line'));
  assert.ok(lines[1].includes('error line'));
});

test('logger child merges context and redacts metadata', () => {
  const lines = [];
  const sink = {
    log: (l) => lines.push(l),
    warn: (l) => lines.push(l),
    error: (l) => lines.push(l),
  };
  const logger = new Logger({ level: 'info', sink }).child({ component: 'test' });

  logger.info('hello', { token: 'xoxb-abc-123-def' });

  assert.ok(lines[0].includes('"component":"test"'));
  assert.ok(lines[0].includes('[REDACTED]'));
  assert.ok(!lines[0].includes('xoxb-abc-123-def'));
});

test('logger flattens errors without leaking a stack', () => {
  const lines = [];
  const sink = {
    log: (l) => lines.push(l),
    warn: (l) => lines.push(l),
    error: (l) => lines.push(l),
  };
  const logger = new Logger({ level: 'error', sink });

  const error = new Error('failed calling sk-or-v1-abcdef0123456789');
  // @ts-expect-error test shape
  error.status = 401;
  logger.error('request failed', { error });

  assert.ok(lines[0].includes('"status":401'));
  assert.ok(lines[0].includes('[REDACTED]'));
  assert.ok(!lines[0].includes('sk-or-v1-abcdef0123456789'));
});
