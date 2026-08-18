'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createAnalyzerResolver,
  normalizeOverrides,
  normalizeApiKey,
  normalizeModel,
  normalizeReasoningEffort,
  deriveConfig,
  MAX_CACHED_ANALYZERS,
} = require('../src/web/analyzers');
const { normalizeModels, isUsable, createModelCatalog } = require('../src/web/models');
const { loadConfig } = require('../src/config');
const { testConfig, silentLogger } = require('./helpers');

/** Stands in for the real Analyzer so no provider client is constructed. */
class FakeAnalyzer {
  constructor({ config }) {
    this.apiKey = config.openRouter.apiKey;
    this.model = config.openRouter.model;
    this.bulkModel = config.openRouter.bulkModel;
    this.reasoningEffort = config.openRouter.reasoningEffort;
  }
}

/**
 * @param {Record<string, string>} [env]
 */
function makeResolver(env = {}) {
  return createAnalyzerResolver({
    config: testConfig(env),
    logger: silentLogger(),
    AnalyzerClass: FakeAnalyzer,
  });
}

// ------------------------------------------------------------- validation

test('an API key is accepted, trimmed, or rejected on shape alone', () => {
  assert.equal(normalizeApiKey('  sk-or-v1-abcdefghijklmnop  '), 'sk-or-v1-abcdefghijklmnop');
  assert.equal(normalizeApiKey(''), undefined);
  assert.equal(normalizeApiKey('   '), undefined);
  assert.equal(normalizeApiKey(undefined), undefined);

  // Too short, whitespace inside, and header-injection attempts.
  for (const bad of [
    'short',
    'has space inside here',
    'sk-or\r\nX-Evil: 1',
    'sk-or-v1-\u0000abc',
  ]) {
    assert.throws(() => normalizeApiKey(bad), { code: 'INVALID_API_KEY' });
  }
});

test('an API key is never quoted back in its error message', () => {
  const secret = 'sk-or-v1-do-not-echo-this-value-!!!';
  try {
    normalizeApiKey(secret);
    assert.fail('expected a rejection');
  } catch (error) {
    assert.equal(error.code, 'INVALID_API_KEY');
    assert.ok(!error.message.includes(secret));
    assert.ok(!error.userMessage.includes(secret));
  }
});

test('model slugs are validated against a safe character set', () => {
  assert.equal(
    normalizeModel('  nvidia/nemotron-3-super-120b-a12b:free  '),
    'nvidia/nemotron-3-super-120b-a12b:free'
  );
  assert.equal(normalizeModel(''), undefined);
  assert.equal(normalizeModel('   '), undefined);
  assert.equal(normalizeModel(undefined), undefined);

  // Header/prompt injection and control characters must not pass through.
  for (const bad of ['vendor/model\r\nX-Evil: 1', 'vendor model', 'a'.repeat(200), 42]) {
    assert.throws(() => normalizeModel(bad), { code: 'INVALID_MODEL' });
  }
});

test('a model page URL is accepted the way the settings panel accepts it', () => {
  // The panel lets a model ID be pasted so the JSON-mode filter is not a
  // ceiling, and people paste the address bar. Both ends share the parser, so
  // the API accepts the same input rather than 400ing on it.
  assert.equal(normalizeModel('https://openrouter.ai/openai/gpt-4o'), 'openai/gpt-4o');
  assert.equal(
    normalizeModel('https://openrouter.ai/models/openai/gpt-oss-20b?variant=free'),
    'openai/gpt-oss-20b:free'
  );
  assert.equal(normalizeModel('"vendor/quoted-model"'), 'vendor/quoted-model');

  // A URL that names no model is refused rather than forwarded: it is built
  // entirely from characters a slug may contain, so the shape check alone would
  // have accepted it and sent it upstream as a model name.
  for (const bad of ['https://openrouter.ai/models', 'https://openrouter.ai/', 'openrouter.ai']) {
    assert.throws(() => normalizeModel(bad), { code: 'INVALID_MODEL' }, bad);
  }
});

test('reasoning effort must be one of the known values', () => {
  assert.equal(normalizeReasoningEffort('HIGH'), 'high');
  assert.equal(normalizeReasoningEffort(''), undefined);
  assert.throws(() => normalizeReasoningEffort('extreme'), { code: 'INVALID_REASONING_EFFORT' });
});

test('options must be an object', () => {
  assert.throws(() => normalizeOverrides([]), { code: 'INVALID_OPTIONS' });
  assert.throws(() => normalizeOverrides(null), { code: 'INVALID_OPTIONS' });
  assert.deepEqual(normalizeOverrides(), {
    apiKey: undefined,
    model: undefined,
    bulkModel: undefined,
    reasoningEffort: undefined,
  });
});

// --------------------------------------------------------- config derivation

test('a derived config overrides only the openRouter section', () => {
  const base = testConfig();
  const derived = deriveConfig(base, {
    apiKey: 'sk-or-v1-user-supplied-key-value',
    model: 'vendor/chosen',
    reasoningEffort: 'high',
  });

  assert.equal(derived.openRouter.apiKey, 'sk-or-v1-user-supplied-key-value');
  assert.equal(derived.openRouter.model, 'vendor/chosen');
  // One model choice drives both modes, as OPENROUTER_MODEL already does.
  assert.equal(derived.openRouter.bulkModel, 'vendor/chosen');
  assert.equal(derived.openRouter.reasoningEffort, 'high');

  // Nothing a client sends may touch these.
  assert.equal(derived.analysis, base.analysis);
  assert.equal(derived.web, base.web);
  assert.equal(derived.slack, base.slack);
  assert.equal(base.openRouter.apiKey, 'sk-or-v1-test-key-value', 'base config was mutated');
  assert.ok(Object.isFrozen(derived.openRouter));
});

test('unspecified overrides fall back to the server defaults', () => {
  const base = testConfig({ OPENROUTER_MODEL: 'vendor/default' });
  const derived = deriveConfig(base, { apiKey: 'sk-or-v1-abcdefghijklmnop' });

  assert.equal(derived.openRouter.model, 'vendor/default');
  assert.equal(derived.openRouter.reasoningEffort, base.openRouter.reasoningEffort);
});

// ------------------------------------------------------------- resolution

test('a user key takes precedence over the server key', () => {
  const resolver = makeResolver();
  const { analyzer, usingServerKey } = resolver.resolve({ apiKey: 'sk-or-v1-user-key-abcdefgh' });

  assert.equal(analyzer.apiKey, 'sk-or-v1-user-key-abcdefgh');
  assert.equal(usingServerKey, false);
});

test('the server key is used when the request brings none', () => {
  const resolver = makeResolver();
  const { analyzer, usingServerKey } = resolver.resolve({});

  assert.equal(analyzer.apiKey, 'sk-or-v1-test-key-value');
  assert.equal(usingServerKey, true);
  assert.equal(resolver.serverKeyUsable, true);
});

test('REQUIRE_USER_API_KEY stops the server key from serving a request', () => {
  // The guard for a publicly reachable deployment.
  const resolver = makeResolver({ REQUIRE_USER_API_KEY: 'true' });
  assert.equal(resolver.serverKeyUsable, false);

  assert.throws(() => resolver.resolve({}), { code: 'API_KEY_REQUIRED' });

  // A visitor with their own key still works.
  const { analyzer } = resolver.resolve({ apiKey: 'sk-or-v1-visitor-key-abcdefg' });
  assert.equal(analyzer.apiKey, 'sk-or-v1-visitor-key-abcdefg');
});

test('with no key anywhere the failure is actionable', () => {
  // A fresh clone with no .env at all: the web profile allows this precisely so
  // the browser can ask for a key.
  const resolver = createAnalyzerResolver({
    config: loadConfig({ LOG_LEVEL: 'silent' }, { profile: 'web' }),
    logger: silentLogger(),
    AnalyzerClass: FakeAnalyzer,
  });

  assert.equal(resolver.serverKeyUsable, false);
  assert.throws(
    () => resolver.resolve({}),
    (error) => {
      assert.equal(error.code, 'API_KEY_REQUIRED');
      assert.match(error.userMessage, /open Settings and add your own key/);
      return true;
    }
  );
});

test('analyzers are reused per key and model combination', () => {
  const resolver = makeResolver();
  const key = 'sk-or-v1-stable-key-abcdefgh';

  const first = resolver.resolve({ apiKey: key, model: 'vendor/a' }).analyzer;
  const again = resolver.resolve({ apiKey: key, model: 'vendor/a' }).analyzer;
  assert.equal(first, again, 'same key and model should reuse the instance');

  const otherModel = resolver.resolve({ apiKey: key, model: 'vendor/b' }).analyzer;
  assert.notEqual(first, otherModel);

  const otherKey = resolver.resolve({
    apiKey: 'sk-or-v1-different-key-abcd',
    model: 'vendor/a',
  }).analyzer;
  assert.notEqual(first, otherKey);
});

test('the analyzer cache is bounded', () => {
  const resolver = makeResolver();
  for (let i = 0; i < MAX_CACHED_ANALYZERS + 10; i += 1) {
    resolver.resolve({ apiKey: `sk-or-v1-key-number-${i}-padding`, model: `vendor/m${i}` });
  }
  assert.ok(resolver.size <= MAX_CACHED_ANALYZERS, `cache grew to ${resolver.size}`);
});

// ------------------------------------------------------------ model catalog

test('only models that support JSON mode and emit text are usable', () => {
  const json = ['response_format'];
  const text = { output_modalities: ['text'] };

  assert.equal(isUsable({ supported_parameters: json, architecture: text }), true);
  // The analyzer always sends response_format, so this would always fail.
  assert.equal(isUsable({ supported_parameters: ['max_tokens'], architecture: text }), false);
  assert.equal(
    isUsable({ supported_parameters: json, architecture: { output_modalities: ['image'] } }),
    false
  );
  assert.equal(isUsable({}), false);
  assert.equal(isUsable(null), false);
});

test('free is decided by price, not by the ":free" suffix', () => {
  const models = normalizeModels([
    {
      id: 'vendor/paid',
      name: 'Vendor Paid',
      pricing: { prompt: '0.0000005', completion: '0.000002' },
      context_length: 128000,
      supported_parameters: ['response_format'],
      architecture: { output_modalities: ['text'] },
    },
    {
      id: 'vendor/zero-cost',
      name: 'Vendor Zero Cost',
      pricing: { prompt: '0', completion: '0' },
      context_length: 64000,
      supported_parameters: ['response_format'],
      architecture: { output_modalities: ['text'] },
    },
    {
      id: 'vendor/unusable:free',
      name: 'Vendor Unusable',
      pricing: { prompt: '0', completion: '0' },
      supported_parameters: [],
      architecture: { output_modalities: ['text'] },
    },
  ]);

  // Unusable model dropped; free sorted first.
  assert.deepEqual(
    models.map((m) => m.id),
    ['vendor/zero-cost', 'vendor/paid']
  );
  assert.equal(models[0].free, true);
  assert.equal(models[1].free, false);
  assert.equal(models[1].promptPrice, 0.0000005);
  assert.equal(models[0].contextLength, 64000);
});

test('the catalog caches and collapses concurrent refreshes', async () => {
  let calls = 0;
  const payload = {
    data: [
      {
        id: 'vendor/model',
        name: 'Vendor Model',
        pricing: { prompt: '0', completion: '0' },
        supported_parameters: ['response_format'],
        architecture: { output_modalities: ['text'] },
      },
    ],
  };

  const catalog = createModelCatalog({
    config: testConfig(),
    logger: silentLogger(),
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, json: async () => payload };
    },
  });

  const [a, b] = await Promise.all([catalog.list(), catalog.list()]);
  assert.equal(calls, 1, 'concurrent calls should share one request');
  assert.equal(a.models.length, 1);
  assert.equal(b.stale, false);

  await catalog.list();
  assert.equal(calls, 1, 'a cached list should not refetch');
});

test('the catalog falls back rather than breaking the settings panel', async () => {
  const catalog = createModelCatalog({
    config: testConfig(),
    logger: silentLogger(),
    fetchImpl: async () => {
      throw new Error('network down');
    },
  });

  const result = await catalog.list();
  assert.ok(result.models.length > 0, 'fallback list must not be empty');
  assert.equal(result.stale, true);
  // The documented default must be offerable offline.
  assert.ok(result.models.some((m) => m.id === 'nvidia/nemotron-3-super-120b-a12b:free'));
});

test('the catalog serves a stale list when a later refresh fails', async () => {
  let calls = 0;
  const catalog = createModelCatalog({
    config: testConfig(),
    logger: silentLogger(),
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: true,
          json: async () => ({
            data: [
              {
                id: 'vendor/cached',
                name: 'Cached',
                pricing: { prompt: '0', completion: '0' },
                supported_parameters: ['response_format'],
                architecture: { output_modalities: ['text'] },
              },
            ],
          }),
        };
      }
      throw new Error('network down');
    },
  });

  await catalog.list();
  const stale = await catalog.list({ force: true });

  assert.equal(stale.models[0].id, 'vendor/cached');
  assert.equal(stale.stale, true);
});

test('the catalog targets the configured base URL', () => {
  const catalog = createModelCatalog({
    config: testConfig({ OPENROUTER_BASE_URL: 'https://proxy.example.com/api/v1/' }),
    logger: silentLogger(),
    fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }),
  });
  assert.equal(catalog.endpoint, 'https://proxy.example.com/api/v1/models');
});
