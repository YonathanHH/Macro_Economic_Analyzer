'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const Analyzer = require('../src/analyzer');
const { AnalyzerError } = require('../src/util/errors');
const {
  testConfig,
  silentLogger,
  completion,
  stubClient,
  apiError,
  validSinglePayload,
} = require('./helpers');

/**
 * @param {Array<object | Error>} responses
 * @param {Record<string, string | undefined>} [envOverrides]
 */
function makeAnalyzer(responses, envOverrides = {}) {
  const client = stubClient(responses);
  const analyzer = new Analyzer({
    config: testConfig(envOverrides),
    logger: silentLogger(),
    client,
  });
  return { analyzer, client };
}

test('single: normalizes a valid payload', async () => {
  const { analyzer } = makeAnalyzer([completion(JSON.stringify(validSinglePayload()))]);
  const result = await analyzer.analyzeHeadline('US CPI rises 3.4% YoY vs 3.1% expected');

  assert.equal(result.is_headline, true);
  assert.equal(result.importance, 8.4);
  assert.equal(result.category, 'Inflation');
  assert.equal(result.headline, 'US CPI rises 3.4% YoY vs 3.1% expected');
  assert.deepEqual(result.potential_market_movement.bullish, ['US Treasury yields: higher', 'USD']);
  assert.deepEqual(result.suggested_symbols, ['DXY', 'US10Y', 'SPX']);
});

test('single: requests JSON mode and the configured model', async () => {
  const { analyzer, client } = makeAnalyzer([completion(JSON.stringify(validSinglePayload()))], {
    OPENROUTER_MODEL: 'some/other-model',
  });
  await analyzer.analyzeHeadline('headline');

  const { params } = client.calls[0];
  assert.equal(params.model, 'some/other-model');
  assert.deepEqual(params.response_format, { type: 'json_object' });
  assert.equal(params.temperature, 0.3);
});

test('single: short-circuits when the input is not a headline', async () => {
  const { analyzer } = makeAnalyzer([completion(JSON.stringify({ is_headline: false }))]);
  const result = await analyzer.analyzeHeadline('good morning everyone');
  assert.deepEqual(result, { is_headline: false, headline: 'good morning everyone' });
});

test('single: accepts a fenced response', async () => {
  const body = '```json\n' + JSON.stringify(validSinglePayload()) + '\n```';
  const { analyzer } = makeAnalyzer([completion(body)]);
  const result = await analyzer.analyzeHeadline('headline');
  assert.equal(result.importance, 8.4);
});

test('single: clamps an out-of-range importance instead of failing', async () => {
  const { analyzer } = makeAnalyzer([
    completion(JSON.stringify(validSinglePayload({ importance: 42 }))),
  ]);
  const result = await analyzer.analyzeHeadline('headline');
  assert.equal(result.importance, 10);
});

test('single: coerces a stringified importance', async () => {
  const { analyzer } = makeAnalyzer([
    completion(JSON.stringify(validSinglePayload({ importance: '7.5' }))),
  ]);
  const result = await analyzer.analyzeHeadline('headline');
  assert.equal(result.importance, 7.5);
});

test('single: tolerates a missing market-movement block', async () => {
  const payload = validSinglePayload();
  delete payload.potential_market_movement;
  const { analyzer } = makeAnalyzer([completion(JSON.stringify(payload))]);

  const result = await analyzer.analyzeHeadline('headline');
  assert.deepEqual(result.potential_market_movement, {
    bullish: [],
    bearish: [],
    neutral_or_mixed: [],
    analysis: '',
  });
});

test('single: drops non-string entries from array fields', async () => {
  const { analyzer } = makeAnalyzer([
    completion(JSON.stringify(validSinglePayload({ suggested_symbols: ['DXY', 42, null, 'SPX'] }))),
  ]);
  const result = await analyzer.analyzeHeadline('headline');
  assert.deepEqual(result.suggested_symbols, ['DXY', 'SPX']);
});

test('single: rejects a payload with no analyst detail', async () => {
  const { analyzer } = makeAnalyzer([
    completion(JSON.stringify(validSinglePayload({ analyst_detail: '   ' }))),
  ]);
  await assert.rejects(analyzer.analyzeHeadline('headline'), /analyst_detail/);
});

test('single: preserves the HTTP status from the provider error', async () => {
  // Regression: the old implementation rewrapped errors in a bare Error, so
  // callers reading error.status always saw undefined.
  const { analyzer } = makeAnalyzer([apiError(429, 'rate limited')]);

  await assert.rejects(analyzer.analyzeHeadline('headline'), (error) => {
    assert.ok(error instanceof AnalyzerError);
    assert.equal(error.status, 429);
    assert.equal(error.retryable, true);
    assert.match(error.userMessage, /rate limited/);
    return true;
  });
});

test('single: maps auth failures to a safe user message', async () => {
  const { analyzer } = makeAnalyzer([apiError(401, 'invalid key sk-or-v1-secret000000000')]);
  await assert.rejects(analyzer.analyzeHeadline('headline'), (error) => {
    assert.equal(error.status, 401);
    assert.equal(error.retryable, false);
    assert.match(error.userMessage, /credentials/);
    assert.ok(!error.userMessage.includes('sk-or-'));
    return true;
  });
});

test('single: surfaces an empty completion body clearly', async () => {
  const { analyzer } = makeAnalyzer([completion('')]);
  await assert.rejects(analyzer.analyzeHeadline('headline'), /empty content/);
});

test('single: detects a 200-with-error-envelope response', async () => {
  const { analyzer } = makeAnalyzer([{ error: { message: 'no endpoints available', code: 502 } }]);
  await assert.rejects(analyzer.analyzeHeadline('headline'), (error) => {
    assert.equal(error.status, 502);
    assert.match(error.message, /error envelope/);
    return true;
  });
});

test('single: rejects an empty headline before calling the provider', async () => {
  const { analyzer, client } = makeAnalyzer([]);
  await assert.rejects(analyzer.analyzeHeadline('   '), /non-empty headline/);
  assert.equal(client.calls.length, 0);
});

test('bulk: pairs every result with its source headline', async () => {
  // Regression: results used to carry no headline, so the ranking rendered a
  // category and a score with no indication of which headline it described.
  const headlines = ['Fed cuts rates 50bp', 'Apple ships a new color', 'OPEC+ cuts output'];
  const payload = {
    results: [
      {
        index: 2,
        importance: 3,
        category: 'Consumer',
        why_it_matters: 'Minor.',
        bullish: [],
        bearish: [],
        suggested_symbols: ['AAPL'],
      },
      {
        index: 1,
        importance: 9.2,
        category: 'Central Bank',
        why_it_matters: 'Large surprise.',
        bullish: ['Gold'],
        bearish: ['USD'],
        suggested_symbols: ['DXY'],
      },
      {
        index: 3,
        importance: 7.1,
        category: 'Energy',
        why_it_matters: 'Supply tightens.',
        bullish: ['WTI'],
        bearish: [],
        suggested_symbols: ['WTI'],
      },
    ],
  };
  const { analyzer } = makeAnalyzer([completion(JSON.stringify(payload))]);

  const { results, warnings } = await analyzer.analyzeHeadlinesBulk(headlines);

  assert.equal(warnings.length, 0);
  assert.equal(results.length, 3);
  assert.deepEqual(
    results.map((r) => r.headline),
    ['Fed cuts rates 50bp', 'OPEC+ cuts output', 'Apple ships a new color']
  );
  assert.deepEqual(
    results.map((r) => r.importance),
    [9.2, 7.1, 3]
  );
});

test('bulk: accepts a bare top-level array', async () => {
  const payload = [
    {
      index: 1,
      importance: 5,
      category: 'FX',
      why_it_matters: 'Some reason.',
      suggested_symbols: [],
    },
  ];
  const { analyzer } = makeAnalyzer([completion(JSON.stringify(payload))]);
  const { results } = await analyzer.analyzeHeadlinesBulk(['Yen slides']);
  assert.equal(results[0].headline, 'Yen slides');
});

test('bulk: keeps good results when one entry is malformed', async () => {
  // Regression: a single bad item used to throw and discard the entire batch.
  const headlines = ['Good one', 'Bad one', 'Another good one'];
  const payload = {
    results: [
      {
        index: 1,
        importance: 8,
        category: 'Macro',
        why_it_matters: 'Reason one.',
        suggested_symbols: ['SPX'],
      },
      { index: 2, importance: 'not-a-number', category: 'Macro', why_it_matters: 'Reason two.' },
      {
        index: 3,
        importance: 6,
        category: 'Macro',
        why_it_matters: 'Reason three.',
        suggested_symbols: [],
      },
    ],
  };
  const { analyzer } = makeAnalyzer([completion(JSON.stringify(payload))]);

  const { results, warnings } = await analyzer.analyzeHeadlinesBulk(headlines);

  assert.equal(results.length, 2);
  assert.deepEqual(
    results.map((r) => r.headline),
    ['Good one', 'Another good one']
  );
  assert.ok(warnings.some((w) => w.includes('Bad one')));
});

test('bulk: accepts a fractional importance', async () => {
  // Regression: bulk previously required Number.isInteger and threw on 7.5,
  // destroying the whole batch, while single mode allowed decimals.
  const payload = {
    results: [
      {
        index: 1,
        importance: 7.5,
        category: 'Macro',
        why_it_matters: 'Reason.',
        suggested_symbols: [],
      },
    ],
  };
  const { analyzer } = makeAnalyzer([completion(JSON.stringify(payload))]);
  const { results } = await analyzer.analyzeHeadlinesBulk(['A headline']);
  assert.equal(results[0].importance, 7.5);
});

test('bulk: warns when the model returns fewer results than requested', async () => {
  const payload = {
    results: [
      {
        index: 1,
        importance: 8,
        category: 'Macro',
        why_it_matters: 'Reason.',
        suggested_symbols: [],
      },
    ],
  };
  const { analyzer } = makeAnalyzer([completion(JSON.stringify(payload))]);

  const { results, warnings } = await analyzer.analyzeHeadlinesBulk(['One', 'Two', 'Three']);

  assert.equal(results.length, 1);
  assert.ok(warnings.some((w) => /2 of 3 headline/.test(w)));
});

test('bulk: falls back to array position when the model omits index', async () => {
  const payload = {
    results: [
      { importance: 4, category: 'Macro', why_it_matters: 'First.', suggested_symbols: [] },
      { importance: 9, category: 'Macro', why_it_matters: 'Second.', suggested_symbols: [] },
    ],
  };
  const { analyzer } = makeAnalyzer([completion(JSON.stringify(payload))]);

  const { results } = await analyzer.analyzeHeadlinesBulk(['First headline', 'Second headline']);

  assert.equal(results[0].headline, 'Second headline');
  assert.equal(results[1].headline, 'First headline');
});

test('bulk: sets a token budget and JSON mode', async () => {
  // Regression: bulk had no max_tokens, so long batches were truncated
  // mid-array and failed to parse entirely.
  const payload = { results: [{ index: 1, importance: 5, category: 'X', why_it_matters: 'Y' }] };
  const { analyzer, client } = makeAnalyzer([completion(JSON.stringify(payload))]);

  await analyzer.analyzeHeadlinesBulk(['One']);

  const { params } = client.calls[0];
  assert.ok(params.max_tokens > 0);
  assert.deepEqual(params.response_format, { type: 'json_object' });
});

test('bulk: numbers the headlines in the user prompt', async () => {
  const payload = { results: [{ index: 1, importance: 5, category: 'X', why_it_matters: 'Y' }] };
  const { analyzer, client } = makeAnalyzer([completion(JSON.stringify(payload))]);

  await analyzer.analyzeHeadlinesBulk(['Alpha', 'Beta']);

  const userMessage = client.calls[0].params.messages.at(-1).content;
  assert.equal(userMessage, '1. Alpha\n2. Beta');
});

test('bulk: throws when nothing usable comes back', async () => {
  const { analyzer } = makeAnalyzer([completion(JSON.stringify({ results: [] }))]);
  await assert.rejects(analyzer.analyzeHeadlinesBulk(['One']), (error) => {
    assert.ok(error instanceof AnalyzerError);
    assert.match(error.userMessage, /none of those headlines/);
    return true;
  });
});

test('bulk: reports a truncated response as a readable error after retrying', async () => {
  const truncated = completion('{"results": [{"index": 1, "importance": 8', 'length');
  const { analyzer, client } = makeAnalyzer([truncated, truncated]);

  await assert.rejects(
    analyzer.analyzeHeadlinesBulk(['One']),
    /could not read the bulk response after retrying/
  );
  // One initial attempt plus one enlarged retry.
  assert.equal(client.calls.length, 2);
});

test('bulk: retries with a larger budget and succeeds after a truncated first attempt', async () => {
  // Regression: a single finish_reason="length" used to discard the batch.
  // This is the exact failure seen in production with the reasoning model.
  const payload = {
    results: [{ index: 1, importance: 8, category: 'Macro', why_it_matters: 'Reason.' }],
  };
  const { analyzer, client } = makeAnalyzer([
    completion('{"results": [{"index": 1, "importance"', 'length'),
    completion(JSON.stringify(payload)),
  ]);

  const { results } = await analyzer.analyzeHeadlinesBulk(['One']);

  assert.equal(results.length, 1);
  assert.equal(client.calls.length, 2);
  assert.ok(
    client.calls[1].params.max_tokens > client.calls[0].params.max_tokens,
    'retry must request a larger budget'
  );
});

test('single: retries with a larger budget after a truncated first attempt', async () => {
  const { analyzer, client } = makeAnalyzer([
    completion('{"is_headline": true, "importance"', 'length'),
    completion(JSON.stringify(validSinglePayload())),
  ]);

  const result = await analyzer.analyzeHeadline('headline');

  assert.equal(result.importance, 8.4);
  assert.equal(client.calls.length, 2);
  assert.ok(client.calls[1].params.max_tokens > client.calls[0].params.max_tokens);
});

test('single: recovers when the model burns its whole budget on reasoning', async () => {
  // A reasoning model can emit zero visible content and finish with "length".
  const { analyzer, client } = makeAnalyzer([
    completion('', 'length'),
    completion(JSON.stringify(validSinglePayload())),
  ]);

  const result = await analyzer.analyzeHeadline('headline');

  assert.equal(result.importance, 8.4);
  assert.equal(client.calls.length, 2);
});

test('single: sets an explicit token budget', async () => {
  // Regression: single mode sent no max_tokens at all, so a runaway reasoning
  // loop had no ceiling.
  const { analyzer, client } = makeAnalyzer([completion(JSON.stringify(validSinglePayload()))]);
  await analyzer.analyzeHeadline('headline');
  assert.ok(client.calls[0].params.max_tokens > 0);
});

test('reasoning effort is sent when configured and omitted when "none"', async () => {
  const withEffort = makeAnalyzer([completion(JSON.stringify(validSinglePayload()))], {
    OPENROUTER_REASONING_EFFORT: 'low',
  });
  await withEffort.analyzer.analyzeHeadline('headline');
  assert.deepEqual(withEffort.client.calls[0].params.reasoning, { effort: 'low' });

  const without = makeAnalyzer([completion(JSON.stringify(validSinglePayload()))], {
    OPENROUTER_REASONING_EFFORT: 'none',
  });
  await without.analyzer.analyzeHeadline('headline');
  assert.equal(without.client.calls[0].params.reasoning, undefined);
});

test('bulk uses OPENROUTER_BULK_MODEL while single uses OPENROUTER_MODEL', async () => {
  const payload = {
    results: [{ index: 1, importance: 5, category: 'X', why_it_matters: 'Y' }],
  };
  const { analyzer, client } = makeAnalyzer(
    [completion(JSON.stringify(validSinglePayload())), completion(JSON.stringify(payload))],
    { OPENROUTER_MODEL: 'vendor/deep', OPENROUTER_BULK_MODEL: 'vendor/fast' }
  );

  await analyzer.analyzeHeadline('headline');
  await analyzer.analyzeHeadlinesBulk(['One']);

  assert.equal(client.calls[0].params.model, 'vendor/deep');
  assert.equal(client.calls[1].params.model, 'vendor/fast');
});

test('bulk splits a large request into sub-batches', async () => {
  const makePayload = (n) => ({
    results: Array.from({ length: n }, (_, i) => ({
      index: i + 1,
      importance: 5,
      category: 'Macro',
      why_it_matters: 'Reason.',
    })),
  });
  // 5 headlines with BULK_BATCH_SIZE=2 -> batches of 2, 2, 1.
  const { analyzer, client } = makeAnalyzer(
    [
      completion(JSON.stringify(makePayload(2))),
      completion(JSON.stringify(makePayload(2))),
      completion(JSON.stringify(makePayload(1))),
    ],
    { BULK_BATCH_SIZE: '2' }
  );

  const headlines = ['A', 'B', 'C', 'D', 'E'];
  const { results } = await analyzer.analyzeHeadlinesBulk(headlines);

  assert.equal(client.calls.length, 3);
  assert.equal(results.length, 5);
  // Every headline appears exactly once, correctly paired.
  assert.deepEqual(results.map((r) => r.headline).sort(), [...headlines].sort());
});

test('bulk keeps successful sub-batches when another sub-batch fails', async () => {
  const payload = {
    results: [
      { index: 1, importance: 8, category: 'Macro', why_it_matters: 'Reason.' },
      { index: 2, importance: 6, category: 'Macro', why_it_matters: 'Reason.' },
    ],
  };
  const { analyzer } = makeAnalyzer(
    [completion(JSON.stringify(payload)), apiError(500, 'server error'), apiError(500, 'again')],
    { BULK_BATCH_SIZE: '2' }
  );

  const { results, warnings } = await analyzer.analyzeHeadlinesBulk(['A', 'B', 'C', 'D']);

  assert.equal(results.length, 2);
  assert.deepEqual(results.map((r) => r.headline).sort(), ['A', 'B']);
  assert.ok(warnings.some((w) => /could not be analyzed/.test(w)));
});

test('bulk indexes stay correct across sub-batch boundaries', async () => {
  const { analyzer } = makeAnalyzer(
    [
      completion(
        JSON.stringify({
          results: [
            { index: 1, importance: 2, category: 'Low', why_it_matters: 'Minor.' },
            { index: 2, importance: 3, category: 'Low', why_it_matters: 'Minor.' },
          ],
        })
      ),
      completion(
        JSON.stringify({
          results: [
            { index: 1, importance: 9, category: 'High', why_it_matters: 'Major.' },
            { index: 2, importance: 8, category: 'High', why_it_matters: 'Major.' },
          ],
        })
      ),
    ],
    { BULK_BATCH_SIZE: '2' }
  );

  const { results } = await analyzer.analyzeHeadlinesBulk(['A', 'B', 'C', 'D']);

  // Highest importance came from the second sub-batch (headlines C and D).
  assert.equal(results[0].headline, 'C');
  assert.equal(results[0].importance, 9);
  assert.equal(results[3].headline, 'A');
});

test('bulk: rejects an empty input array before calling the provider', async () => {
  const { analyzer, client } = makeAnalyzer([]);
  await assert.rejects(analyzer.analyzeHeadlinesBulk([]), /non-empty array/);
  assert.equal(client.calls.length, 0);
});

test('bulk: carries the is_headline flag through', async () => {
  const payload = {
    results: [
      {
        index: 1,
        is_headline: false,
        importance: 0,
        category: 'Chat',
        why_it_matters: 'Not news.',
      },
      { index: 2, is_headline: true, importance: 7, category: 'Macro', why_it_matters: 'News.' },
    ],
  };
  const { analyzer } = makeAnalyzer([completion(JSON.stringify(payload))]);

  const { results } = await analyzer.analyzeHeadlinesBulk(['lunch?', 'Fed cuts']);

  assert.equal(results.find((r) => r.headline === 'lunch?').is_headline, false);
  assert.equal(results.find((r) => r.headline === 'Fed cuts').is_headline, true);
});
