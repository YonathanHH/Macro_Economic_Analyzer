'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createAnalysisService, InputErrorCode } = require('../src/core/analyze');
const { splitLines } = require('../src/util/text');
const { AnalyzerError } = require('../src/util/errors');
const { testConfig, silentLogger, validSinglePayload } = require('./helpers');

/**
 * Stub analyzer that records what it was asked to do. The real analyzer is
 * covered by analyzer.test.js; this suite only proves the orchestration.
 *
 * @param {object} [overrides]
 */
function stubAnalyzer(overrides = {}) {
  const calls = { single: [], bulk: [] };

  return {
    calls,
    async analyzeHeadline(headline, options) {
      calls.single.push({ headline, options });
      if (overrides.singleResult) return overrides.singleResult;
      if (overrides.singleError) throw overrides.singleError;
      return { ...validSinglePayload(), headline };
    },
    async analyzeHeadlinesBulk(headlines, options) {
      calls.bulk.push({ headlines, options });
      if (overrides.bulkResult) return overrides.bulkResult;
      if (overrides.bulkError) throw overrides.bulkError;
      return {
        results: headlines.map((headline, index) => ({
          index,
          headline,
          is_headline: true,
          importance: 8 - index,
          category: 'Macro',
          why_it_matters: 'Reason.',
          bullish: [],
          bearish: [],
          suggested_symbols: [],
        })),
        warnings: [],
      };
    },
    ...(overrides.extra ?? {}),
  };
}

/**
 * @param {object} [options]
 */
function makeService({ analyzer, env = {}, limiter } = {}) {
  const stub = analyzer ?? stubAnalyzer();
  const service = createAnalysisService({
    analyzer: stub,
    config: testConfig(env),
    logger: silentLogger(),
    limiter,
  });
  return { service, analyzer: stub };
}

test('a single line routes to the deep single-headline analysis', async () => {
  const { service, analyzer } = makeService();
  const result = await service.analyze('US CPI rises 3.4% YoY vs 3.1% expected');

  assert.equal(result.mode, 'single');
  assert.deepEqual(result.headlines, ['US CPI rises 3.4% YoY vs 3.1% expected']);
  assert.equal(result.analysis.importance, 8.4);
  assert.deepEqual(result.warnings, []);
  assert.equal(analyzer.calls.single.length, 1);
  assert.equal(analyzer.calls.bulk.length, 0);
});

test('multiple lines route to bulk ranking', async () => {
  const { service, analyzer } = makeService();
  const result = await service.analyze('Fed cuts rates\nOil surges\nGold slips');

  assert.equal(result.mode, 'bulk');
  assert.equal(result.results.length, 3);
  assert.deepEqual(
    result.results.map((r) => r.headline),
    ['Fed cuts rates', 'Oil surges', 'Gold slips']
  );
  assert.equal(analyzer.calls.bulk.length, 1);
  assert.equal(analyzer.calls.single.length, 0);
});

test('bullets and numbering are stripped before analysis', async () => {
  const { service, analyzer } = makeService();
  await service.analyze('1. Fed cuts rates\n- Oil surges\n\u2022 Gold slips');

  assert.deepEqual(analyzer.calls.bulk[0].headlines, [
    'Fed cuts rates',
    'Oil surges',
    'Gold slips',
  ]);
});

test('blank lines collapse so one real headline stays in single mode', async () => {
  // Regression guard: a textarea trailing newline must not flip the request
  // into bulk mode and produce a one-item ranking instead of a full note.
  const { service, analyzer } = makeService();
  const result = await service.analyze('\n\n  Fed cuts rates  \n\n');

  assert.equal(result.mode, 'single');
  assert.equal(analyzer.calls.single[0].headline, 'Fed cuts rates');
});

test('empty input is rejected before the provider is called', async () => {
  const { service, analyzer } = makeService();

  await assert.rejects(
    () => service.analyze('   \n\n  '),
    (error) => {
      assert.ok(error instanceof AnalyzerError);
      assert.equal(error.code, InputErrorCode.EMPTY);
      assert.equal(error.userMessage, 'there was no headline text to analyze');
      return true;
    }
  );
  assert.equal(analyzer.calls.single.length + analyzer.calls.bulk.length, 0);
});

test('non-string input is treated as empty rather than crashing', async () => {
  const { service } = makeService();
  for (const value of [undefined, null, 42, {}, []]) {
    await assert.rejects(() => service.analyze(value), { code: InputErrorCode.EMPTY });
  }
});

test('too many headlines is rejected before the provider is called', async () => {
  const { service, analyzer } = makeService({ env: { MAX_HEADLINES_PER_MESSAGE: '3' } });
  const text = ['a', 'b', 'c', 'd'].join('\n');

  await assert.rejects(
    () => service.analyze(text),
    (error) => {
      assert.equal(error.code, InputErrorCode.TOO_MANY_HEADLINES);
      assert.match(error.userMessage, /4 lines and I can analyze at most 3/);
      return true;
    }
  );
  assert.equal(analyzer.calls.bulk.length, 0);
});

test('exactly the maximum number of headlines is allowed', async () => {
  const { service } = makeService({ env: { MAX_HEADLINES_PER_MESSAGE: '3' } });
  const result = await service.analyze('a\nb\nc');
  assert.equal(result.results.length, 3);
});

test('a non-headline verdict is returned rather than hidden', async () => {
  // Slack stays silent on this, but the browser must show something, so the
  // service reports the verdict and lets each interface decide.
  const { service } = makeService({
    analyzer: stubAnalyzer({ singleResult: { is_headline: false, headline: 'hi there' } }),
  });

  const result = await service.analyze('hi there');
  assert.equal(result.mode, 'single');
  assert.equal(result.analysis.is_headline, false);
});

test('bulk drops model-flagged non-headlines', async () => {
  const { service } = makeService({
    analyzer: stubAnalyzer({
      bulkResult: {
        results: [
          { index: 0, headline: 'Fed cuts rates', is_headline: true, importance: 9 },
          { index: 1, headline: 'lol', is_headline: false, importance: 0 },
        ],
        warnings: [],
      },
    }),
  });

  const result = await service.analyze('Fed cuts rates\nlol');
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].headline, 'Fed cuts rates');
});

test('bulk keeps every result when the model flags them all as non-headlines', async () => {
  // Regression guard mirroring the Slack handler: never return an empty
  // ranking just because the model was over-eager.
  const { service } = makeService({
    analyzer: stubAnalyzer({
      bulkResult: {
        results: [
          { index: 0, headline: 'a', is_headline: false, importance: 1 },
          { index: 1, headline: 'b', is_headline: false, importance: 2 },
        ],
        warnings: ['everything looked odd'],
      },
    }),
  });

  const result = await service.analyze('a\nb');
  assert.equal(result.results.length, 2);
  assert.deepEqual(result.warnings, ['everything looked odd']);
});

test('an abort signal is forwarded to the analyzer in both modes', async () => {
  // This is what stops a disconnected browser from burning credits.
  const controller = new AbortController();
  const { service, analyzer } = makeService();

  await service.analyze('one headline', { signal: controller.signal });
  assert.equal(analyzer.calls.single[0].options.signal, controller.signal);

  await service.analyze('one\ntwo', { signal: controller.signal });
  assert.equal(analyzer.calls.bulk[0].options.signal, controller.signal);
});

test('provider errors propagate untouched for the transport to map', async () => {
  const upstream = new AnalyzerError('rate limited', {
    status: 429,
    userMessage: 'the analysis service is rate limited right now',
    retryable: true,
  });
  const { service } = makeService({ analyzer: stubAnalyzer({ singleError: upstream }) });

  await assert.rejects(
    () => service.analyze('Fed cuts rates'),
    (error) => {
      assert.equal(error, upstream);
      assert.equal(error.status, 429);
      return true;
    }
  );
});

test('concurrency is capped by MAX_CONCURRENT_ANALYSES', async () => {
  let active = 0;
  let peak = 0;
  const analyzer = {
    async analyzeHeadline() {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return validSinglePayload();
    },
    async analyzeHeadlinesBulk() {
      throw new Error('unused');
    },
  };

  const { service } = makeService({ analyzer, env: { MAX_CONCURRENT_ANALYSES: '2' } });
  await Promise.all(Array.from({ length: 6 }, () => service.analyze('Fed cuts rates')));

  assert.equal(peak, 2);
});

test('a shared limiter can be injected so both interfaces share one budget', async () => {
  let active = 0;
  let peak = 0;
  const { createLimiter } = require('../src/util/limiter');
  const shared = createLimiter(1);

  const analyzer = {
    async analyzeHeadline() {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return validSinglePayload();
    },
    async analyzeHeadlinesBulk() {
      throw new Error('unused');
    },
  };

  // Two independent services, one limiter: the cap must still be global.
  const a = makeService({ analyzer, env: { MAX_CONCURRENT_ANALYSES: '8' }, limiter: shared });
  const b = makeService({ analyzer, env: { MAX_CONCURRENT_ANALYSES: '8' }, limiter: shared });

  await Promise.all([
    a.service.analyze('one'),
    a.service.analyze('two'),
    b.service.analyze('three'),
    b.service.analyze('four'),
  ]);

  assert.equal(peak, 1);
});

test('the service requires a config, and an analyzer by the time it runs', async () => {
  assert.throws(() => createAnalysisService({ analyzer: stubAnalyzer() }), {
    name: 'TypeError',
    message: /requires a config object/,
  });

  // The analyzer is optional at construction because the web interface resolves
  // one per request from the caller's own key, but it must exist by call time.
  const service = createAnalysisService({ config: testConfig(), logger: silentLogger() });
  await assert.rejects(() => service.analyze('Fed cuts rates'), {
    name: 'TypeError',
    message: /requires an analyzer/,
  });
});

test('a per-request analyzer overrides the default one', async () => {
  // This is how the web interface runs each visitor's own key and model choice
  // through the shared pipeline.
  const fallback = stubAnalyzer();
  const perRequest = stubAnalyzer();
  const { service } = makeService({ analyzer: fallback });

  await service.analyze('Fed cuts rates', { analyzer: perRequest });

  assert.equal(perRequest.calls.single.length, 1);
  assert.equal(fallback.calls.single.length, 0);
});

test('a per-request analyzer is still subject to the concurrency limit', async () => {
  let active = 0;
  let peak = 0;
  const perRequest = {
    async analyzeHeadline() {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return validSinglePayload();
    },
    async analyzeHeadlinesBulk() {
      throw new Error('unused');
    },
  };

  const { service } = makeService({ env: { MAX_CONCURRENT_ANALYSES: '2' } });
  await Promise.all(
    Array.from({ length: 6 }, () => service.analyze('Fed cuts rates', { analyzer: perRequest }))
  );

  assert.equal(peak, 2);
});

test('splitLines applies no Slack-specific cleanup', () => {
  // The Slack path decodes &amp; and strips <@U123>; browser input must not be
  // rewritten that way.
  assert.deepEqual(splitLines('CPI &gt; expected &amp; rising'), [
    'CPI &gt; expected &amp; rising',
  ]);
  assert.deepEqual(splitLines('<@U123456> hello'), ['<@U123456> hello']);
});

test('splitLines removes bullets, numbering and padding', () => {
  assert.deepEqual(splitLines('1. Fed cuts rates\n-   Oil    surges\n\u2022 Gold slips'), [
    'Fed cuts rates',
    'Oil surges',
    'Gold slips',
  ]);
  assert.deepEqual(splitLines('  \n\n '), []);
  assert.deepEqual(splitLines(undefined), []);
});
