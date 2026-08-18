'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createWebServer, deriveRequestTimeout } = require('../src/web/server');
const { httpStatusFor, MAX_BODY_BYTES } = require('../src/web/routes');
const { InputErrorCode } = require('../src/core/analyze');
const { AnalyzerError } = require('../src/util/errors');
const { stubClient, completion, apiError, validSinglePayload } = require('./helpers');

/** Web-only environment: deliberately no Slack variables at all. */
const WEB_ENV = {
  OPENROUTER_API_KEY: 'sk-or-v1-test-key-value',
  LOG_LEVEL: 'silent',
  OPENROUTER_REASONING_EFFORT: 'none',
};

/**
 * Boot the real HTTP stack on an ephemeral port with a stubbed provider client,
 * run a test body against it, then always close the server.
 *
 * @param {object} options
 * @param {Array<object | Error>} [options.responses]
 * @param {Record<string, string>} [options.env]
 * @param {typeof fetch} [options.fetchImpl] Stub for the model catalog.
 * @param {(ctx: {url: string, client: any, server: any}) => Promise<void>} body
 */
async function withServer({ responses = [], env = {}, fetchImpl }, body) {
  const client = stubClient(responses);
  const { server } = createWebServer({
    env: { ...WEB_ENV, ...env },
    client,
    // Never reach the real OpenRouter catalogue from a unit test.
    fetchImpl:
      fetchImpl ??
      (async () => ({
        ok: true,
        json: async () => ({
          data: [
            {
              id: 'vendor/free-model',
              name: 'Vendor Free Model',
              pricing: { prompt: '0', completion: '0' },
              context_length: 128000,
              supported_parameters: ['response_format'],
              architecture: { output_modalities: ['text'] },
            },
            {
              id: 'vendor/paid-model',
              name: 'Vendor Paid Model',
              pricing: { prompt: '0.000001', completion: '0.000003' },
              context_length: 200000,
              supported_parameters: ['response_format'],
              architecture: { output_modalities: ['text'] },
            },
          ],
        }),
      })),
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;

  try {
    await body({ url, client, server });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/**
 * @param {string} url
 * @param {unknown} payload
 * @param {object} [init]
 */
function postAnalyze(url, payload, init = {}) {
  return fetch(`${url}/api/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
    ...init,
  });
}

test('the server boots and serves with no Slack configuration present', async () => {
  // The headline requirement: a user with no Slack app can run the web app.
  await withServer({}, async ({ url }) => {
    const response = await fetch(`${url}/api/health`);
    assert.equal(response.status, 200);

    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.model, 'nvidia/nemotron-3-super-120b-a12b:free');
    assert.equal(body.maxHeadlines, 25);
  });
});

test('health never exposes a secret', async () => {
  await withServer(
    { env: { OPENROUTER_API_KEY: 'sk-or-v1-super-secret-key' } },
    async ({ url }) => {
      const raw = await (await fetch(`${url}/api/health`)).text();

      // The value itself must be absent, and no field may carry a raw key.
      assert.ok(!raw.includes('sk-or-v1-super-secret-key'));
      assert.ok(!raw.includes('sk-or-'));

      // `requireUserApiKey` is a legitimate boolean flag, so assert on values
      // rather than on field names that merely contain "apiKey".
      const body = JSON.parse(raw);
      assert.equal(body.apiKey, undefined);
      assert.equal(body.serverKeyAvailable, true);
      for (const value of Object.values(body)) {
        if (typeof value === 'string') assert.ok(!value.startsWith('sk-'));
      }
    }
  );
});

test('POST /api/analyze runs a single headline through the real engine', async () => {
  const responses = [completion(JSON.stringify(validSinglePayload()))];

  await withServer({ responses }, async ({ url, client }) => {
    const response = await postAnalyze(url, { text: 'US CPI rises 3.4% YoY vs 3.1% expected' });
    assert.equal(response.status, 200);

    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.mode, 'single');
    assert.equal(body.analysis.importance, 8.4);
    assert.equal(body.analysis.category, 'Inflation');
    assert.deepEqual(body.analysis.suggested_symbols, ['DXY', 'US10Y', 'SPX']);
    assert.equal(body.meta.model, 'nvidia/nemotron-3-super-120b-a12b:free');
    assert.equal(typeof body.meta.durationMs, 'number');

    // Proof the shared engine was used: one JSON-mode completion was requested.
    assert.equal(client.calls.length, 1);
    assert.deepEqual(client.calls[0].params.response_format, { type: 'json_object' });
  });
});

test('POST /api/analyze routes multiple lines to bulk ranking', async () => {
  const bulk = {
    results: [
      {
        index: 1,
        is_headline: true,
        importance: 9,
        category: 'Central Bank',
        why_it_matters: 'Big.',
        bullish: ['Gold'],
        bearish: ['USD'],
        suggested_symbols: ['DXY'],
      },
      {
        index: 2,
        is_headline: true,
        importance: 6,
        category: 'Energy',
        why_it_matters: 'Moderate.',
        bullish: [],
        bearish: [],
        suggested_symbols: ['WTI'],
      },
    ],
  };

  await withServer({ responses: [completion(JSON.stringify(bulk))] }, async ({ url }) => {
    const response = await postAnalyze(url, { text: 'Fed cuts rates\nOPEC+ cuts output' });
    assert.equal(response.status, 200);

    const body = await response.json();
    assert.equal(body.mode, 'bulk');
    assert.equal(body.results.length, 2);
    assert.equal(body.results[0].headline, 'Fed cuts rates');
    assert.equal(body.results[0].importance, 9);
    assert.equal(body.meta.lowPriorityThreshold, 3);
  });
});

test('a non-headline verdict reaches the browser instead of silence', async () => {
  const responses = [completion(JSON.stringify({ is_headline: false }))];

  await withServer({ responses }, async ({ url }) => {
    const body = await (await postAnalyze(url, { text: 'hey how are you' })).json();
    assert.equal(body.ok, true);
    assert.equal(body.analysis.is_headline, false);
  });
});

test('empty text is a 400 and never reaches the provider', async () => {
  await withServer({}, async ({ url, client }) => {
    const response = await postAnalyze(url, { text: '   \n\n  ' });
    assert.equal(response.status, 400);

    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, InputErrorCode.EMPTY);
    assert.equal(body.error.message, 'there was no headline text to analyze');
    assert.equal(client.calls.length, 0);
  });
});

test('too many headlines is a 400 and never reaches the provider', async () => {
  await withServer({ env: { MAX_HEADLINES_PER_MESSAGE: '2' } }, async ({ url, client }) => {
    const response = await postAnalyze(url, { text: 'a\nb\nc' });
    assert.equal(response.status, 400);

    const body = await response.json();
    assert.equal(body.error.code, InputErrorCode.TOO_MANY_HEADLINES);
    assert.match(body.error.message, /at most 2/);
    assert.equal(client.calls.length, 0);
  });
});

test('a missing or non-string text field is a 400', async () => {
  await withServer({}, async ({ url }) => {
    for (const payload of [{}, { text: 42 }, { text: null }, { text: ['a'] }]) {
      const response = await postAnalyze(url, payload);
      assert.equal(response.status, 400);
      const body = await response.json();
      assert.equal(body.error.message, 'the request body needs a "text" string');
    }
  });
});

test('a non-object JSON body is a 400', async () => {
  await withServer({}, async ({ url }) => {
    for (const raw of ['[1,2,3]', '"hello"', 'null', '7']) {
      const response = await postAnalyze(url, raw);
      assert.equal(response.status, 400);
      const body = await response.json();
      assert.equal(body.error.message, 'the request body must be a JSON object');
    }
  });
});

test('malformed JSON is a 400 that does not echo the payload', async () => {
  await withServer({}, async ({ url }) => {
    const response = await postAnalyze(url, '{"text": "unterminated');
    assert.equal(response.status, 400);

    const raw = await response.text();
    assert.match(raw, /not valid JSON/);
    assert.ok(!raw.includes('unterminated'));
  });
});

test('an empty body is a 400', async () => {
  await withServer({}, async ({ url }) => {
    const response = await postAnalyze(url, '');
    assert.equal(response.status, 400);
    assert.match((await response.json()).error.message, /body was empty/);
  });
});

test('a non-JSON content type is a 415', async () => {
  await withServer({}, async ({ url }) => {
    const response = await fetch(`${url}/api/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'Fed cuts rates',
    });
    assert.equal(response.status, 415);
    assert.match((await response.json()).error.message, /application\/json/);
  });
});

test('an oversized body is rejected with a 413 before it is buffered', async () => {
  await withServer({}, async ({ url, client }) => {
    const huge = 'x'.repeat(MAX_BODY_BYTES + 1024);
    let status;
    try {
      status = (await postAnalyze(url, { text: huge })).status;
    } catch {
      // Destroying the socket mid-upload can surface as a fetch error, which is
      // itself an acceptable rejection; what matters is no analysis happened.
      status = 413;
    }
    assert.equal(status, 413);
    assert.equal(client.calls.length, 0);
  });
});

test('wrong methods are 405 and unknown paths are 404', async () => {
  await withServer({}, async ({ url }) => {
    assert.equal((await fetch(`${url}/api/analyze`)).status, 405);
    assert.equal((await fetch(`${url}/api/health`, { method: 'POST' })).status, 405);
    assert.equal((await fetch(`${url}/nope`)).status, 404);
    assert.equal((await fetch(`${url}/`, { method: 'DELETE' })).status, 405);
  });
});

test('provider failures map onto sensible statuses and leak nothing', async () => {
  const cases = [
    { error: apiError(429, 'rate limit exceeded for key sk-or-v1-leak'), status: 429 },
    { error: apiError(401, 'invalid api key sk-or-v1-leak'), status: 502 },
    { error: apiError(402, 'insufficient credits'), status: 502 },
    { error: apiError(503, 'upstream down'), status: 502 },
  ];

  for (const { error, status } of cases) {
    await withServer({ responses: [error] }, async ({ url }) => {
      const response = await postAnalyze(url, { text: 'Fed cuts rates' });
      assert.equal(response.status, status);

      const raw = await response.text();
      assert.ok(!raw.includes('sk-or-v1-leak'), 'response leaked a key fragment');
      assert.ok(!raw.includes('rate limit exceeded'), 'response leaked provider text');
      assert.ok(!raw.includes('invalid api key'), 'response leaked provider text');

      const body = JSON.parse(raw);
      assert.equal(body.ok, false);
      assert.ok(body.error.message.length > 0);
      assert.match(body.error.errorId, /^[0-9a-f]{8}$/);
    });
  }
});

test('an unreadable provider response is reported without exposing it', async () => {
  await withServer({ responses: [completion('I am not JSON at all')] }, async ({ url }) => {
    const response = await postAnalyze(url, { text: 'Fed cuts rates' });
    assert.ok(response.status >= 500);

    const raw = await response.text();
    assert.ok(!raw.includes('I am not JSON at all'));
  });
});

test('the browser receives the index page with hardening headers', async () => {
  await withServer({}, async ({ url }) => {
    const response = await fetch(`${url}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/html/);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.match(response.headers.get('content-security-policy'), /default-src 'self'/);

    const html = await response.text();
    assert.match(html, /<textarea/);
    assert.match(html, /app\.js/);
  });
});

test('the static whitelist serves the app assets and nothing else', async () => {
  await withServer({}, async ({ url }) => {
    assert.match((await fetch(`${url}/app.js`)).headers.get('content-type'), /javascript/);
    assert.match((await fetch(`${url}/model-id.js`)).headers.get('content-type'), /javascript/);
    assert.match((await fetch(`${url}/styles.css`)).headers.get('content-type'), /text\/css/);

    // Traversal is structurally impossible: paths are keys in a map, never
    // resolved against the filesystem.
    for (const attempt of [
      '/../.env',
      '/..%2f.env',
      '/%2e%2e%2f.env',
      '/public/../../.env',
      '/../package.json',
      '/.env',
    ]) {
      const response = await fetch(`${url}${attempt}`);
      assert.ok(
        response.status === 404 || response.status === 400,
        `${attempt} -> ${response.status}`
      );
      const raw = await response.text();
      assert.ok(!raw.includes('OPENROUTER_API_KEY'), `${attempt} leaked env contents`);
    }
  });
});

test('concurrent requests are capped by MAX_CONCURRENT_ANALYSES', async () => {
  const payload = JSON.stringify(validSinglePayload());
  const responses = Array.from({ length: 4 }, () => completion(payload));

  await withServer({ responses, env: { MAX_CONCURRENT_ANALYSES: '1' } }, async ({ url }) => {
    const results = await Promise.all(
      Array.from({ length: 4 }, () => postAnalyze(url, { text: 'Fed cuts rates' }))
    );
    for (const response of results) assert.equal(response.status, 200);
  });
});

test('httpStatusFor maps every error class deliberately', () => {
  const build = (options) => new AnalyzerError('internal detail', options);

  assert.equal(httpStatusFor(build({ code: InputErrorCode.EMPTY })), 400);
  assert.equal(httpStatusFor(build({ code: InputErrorCode.TOO_MANY_HEADLINES })), 400);
  assert.equal(httpStatusFor(build({ code: 'INVALID_MODEL' })), 400);
  assert.equal(httpStatusFor(build({ code: 'INVALID_API_KEY' })), 400);
  // 401 means we had no key to send; 502 means the key we sent was refused.
  assert.equal(httpStatusFor(build({ code: 'API_KEY_REQUIRED' })), 401);
  assert.equal(httpStatusFor(build({ status: 429, retryable: true })), 429);
  assert.equal(httpStatusFor(build({ status: 401 })), 502);
  assert.equal(httpStatusFor(build({ status: 402 })), 502);
  assert.equal(httpStatusFor(build({ status: 500, retryable: true })), 502);
  // Timeout and network failures carry no status but are retryable.
  assert.equal(httpStatusFor(build({ retryable: true })), 504);
  assert.equal(httpStatusFor(build({})), 500);
});

// ------------------------------------------------------- settings surface

test('GET /api/models lists free and paid models with prices', async () => {
  await withServer({}, async ({ url }) => {
    const response = await fetch(`${url}/api/models`);
    assert.equal(response.status, 200);

    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.stale, false);
    assert.equal(body.defaultModel, 'nvidia/nemotron-3-super-120b-a12b:free');
    assert.deepEqual(body.reasoningEfforts, ['none', 'minimal', 'low', 'medium', 'high']);

    // Free first, so the cheapest choice is the obvious one.
    assert.deepEqual(
      body.models.map((m) => m.id),
      ['vendor/free-model', 'vendor/paid-model']
    );
    assert.equal(body.models[0].free, true);
    assert.equal(body.models[1].free, false);
    assert.equal(body.models[1].promptPrice, 0.000001);
  });
});

test('GET /api/models never fails the page when OpenRouter is down', async () => {
  await withServer(
    {
      fetchImpl: async () => {
        throw new Error('network down');
      },
    },
    async ({ url }) => {
      const body = await (await fetch(`${url}/api/models`)).json();
      assert.equal(body.ok, true);
      assert.equal(body.stale, true);
      assert.ok(body.models.length > 0);
    }
  );
});

test('health reports whether a server key can serve requests', async () => {
  await withServer({}, async ({ url }) => {
    const body = await (await fetch(`${url}/api/health`)).json();
    assert.equal(body.serverKeyAvailable, true);
    assert.equal(body.requireUserApiKey, false);
    assert.equal(body.reasoningEffort, 'none');
  });

  await withServer({ env: { REQUIRE_USER_API_KEY: 'true' } }, async ({ url }) => {
    const body = await (await fetch(`${url}/api/health`)).json();
    assert.equal(body.serverKeyAvailable, false);
    assert.equal(body.requireUserApiKey, true);
  });
});

test('a client-supplied key and model reach the provider call', async () => {
  const responses = [completion(JSON.stringify(validSinglePayload()))];

  await withServer({ responses }, async ({ url, client }) => {
    const response = await fetch(`${url}/api/analyze`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-OpenRouter-Key': 'sk-or-v1-visitor-supplied-key',
      },
      body: JSON.stringify({
        text: 'Fed cuts rates',
        options: { model: 'vendor/chosen-model', reasoningEffort: 'medium' },
      }),
    });

    assert.equal(response.status, 200);
    const body = await response.json();

    // The chosen model is what was actually requested upstream.
    assert.equal(client.calls[0].params.model, 'vendor/chosen-model');
    assert.deepEqual(client.calls[0].params.reasoning, { effort: 'medium' });

    assert.equal(body.meta.model, 'vendor/chosen-model');
    assert.equal(body.meta.reasoningEffort, 'medium');
    assert.equal(body.meta.usingServerKey, false);
  });
});

test('a model the catalogue never listed is still usable', async () => {
  // The point of the paste-an-ID field: the catalogue is filtered to models that
  // advertise JSON mode, and that filter must not become a ceiling.
  const responses = [completion(JSON.stringify(validSinglePayload()))];

  await withServer({ responses }, async ({ url, client }) => {
    const response = await postAnalyze(url, {
      text: 'Fed cuts rates',
      options: { model: 'vendor/not-in-the-catalogue:free' },
    });

    assert.equal(response.status, 200);
    assert.equal(client.calls[0].params.model, 'vendor/not-in-the-catalogue:free');
    assert.equal((await response.json()).meta.model, 'vendor/not-in-the-catalogue:free');
  });
});

test('a model page URL is accepted and reduced to a slug', async () => {
  // Pasting the address bar is what people actually do, in the browser and in a
  // curl command alike.
  const responses = [completion(JSON.stringify(validSinglePayload()))];

  await withServer({ responses }, async ({ url, client }) => {
    const response = await postAnalyze(url, {
      text: 'Fed cuts rates',
      options: { model: 'https://openrouter.ai/vendor/pasted-model?variant=free' },
    });

    assert.equal(response.status, 200);
    assert.equal(client.calls[0].params.model, 'vendor/pasted-model:free');
    assert.equal((await response.json()).meta.model, 'vendor/pasted-model:free');
  });
});

test('the response never echoes the submitted API key', async () => {
  const secret = 'sk-or-v1-must-never-come-back-abc';
  const responses = [completion(JSON.stringify(validSinglePayload()))];

  await withServer({ responses }, async ({ url }) => {
    const response = await fetch(`${url}/api/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-OpenRouter-Key': secret },
      body: JSON.stringify({ text: 'Fed cuts rates' }),
    });

    const raw = await response.text();
    assert.ok(!raw.includes(secret), 'response echoed the API key');
    assert.ok(!raw.toLowerCase().includes('apikey'));
  });
});

test('a malformed key or model is a 400 and never reaches the provider', async () => {
  await withServer({}, async ({ url, client }) => {
    const badKey = await fetch(`${url}/api/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-OpenRouter-Key': 'nope' },
      body: JSON.stringify({ text: 'Fed cuts rates' }),
    });
    assert.equal(badKey.status, 400);
    assert.equal((await badKey.json()).error.code, 'INVALID_API_KEY');

    const badModel = await postAnalyze(url, {
      text: 'Fed cuts rates',
      options: { model: 'bad model name' },
    });
    assert.equal(badModel.status, 400);
    assert.equal((await badModel.json()).error.code, 'INVALID_MODEL');

    // A URL that names no model must not be forwarded as one: it is built only
    // from characters a slug is allowed to contain, so the character check alone
    // would have let it through.
    const listingUrl = await postAnalyze(url, {
      text: 'Fed cuts rates',
      options: { model: 'https://openrouter.ai/models' },
    });
    assert.equal(listingUrl.status, 400);
    assert.equal((await listingUrl.json()).error.code, 'INVALID_MODEL');

    const badEffort = await postAnalyze(url, {
      text: 'Fed cuts rates',
      options: { reasoningEffort: 'extreme' },
    });
    assert.equal(badEffort.status, 400);
    assert.equal((await badEffort.json()).error.code, 'INVALID_REASONING_EFFORT');

    const badOptions = await postAnalyze(url, { text: 'Fed cuts rates', options: [] });
    assert.equal(badOptions.status, 400);
    assert.equal((await badOptions.json()).error.code, 'INVALID_OPTIONS');

    assert.equal(client.calls.length, 0);
  });
});

test('the request timeout is derived from the provider budget, not the Node default', () => {
  // Regression guard: Node's 300s default is shorter than a legitimate
  // worst-case bulk analysis, so it would abort real work.
  const config = {
    openRouter: { timeoutMs: 120_000, maxRetries: 1 },
    analysis: { maxHeadlinesPerMessage: 25, bulkBatchSize: 8 },
  };
  const timeout = deriveRequestTimeout(config);

  assert.ok(timeout > 300_000, 'must exceed the Node default');
  // 120000 * 2 attempts * 2 retries * 4 sub-batches + 60s headroom
  assert.equal(timeout, 1_980_000);

  const small = deriveRequestTimeout({
    openRouter: { timeoutMs: 5_000, maxRetries: 0 },
    analysis: { maxHeadlinesPerMessage: 1, bulkBatchSize: 8 },
  });
  assert.equal(small, 70_000);
});
