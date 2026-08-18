# Changelog

## 2.3.0

The model picker filters the catalogue to models that advertise JSON mode, which
is the right default and was also a ceiling: anything the filter excluded, or
that OpenRouter had not yet published when the list was cached, could not be
selected at all. The panel now takes a model ID directly.

### Added

- **Paste a model from OpenRouter.** A **Model ID** field is now the source of
  truth for which model a request uses. The list writes into it, and typing or
  pasting over it reaches any model the account can call, including one the
  JSON-mode filter leaves out. The list is a shortlist again, not the limit.
- **A model page URL works as well as a slug**, because pasting the address bar
  is what people actually do. `https://openrouter.ai/openai/gpt-oss-20b`,
  `.../models/openai/gpt-oss-20b` and `.../api/v1/models/openai/gpt-oss-20b` all
  resolve to `openai/gpt-oss-20b`. Page tabs (`/providers`, `/apps`), tracking
  parameters, wrapping quotes and trailing punctuation are stripped, and a URL's
  `?variant=free` becomes the `:free` suffix the API expects — pasting a model's
  free page must not quietly select its paid twin.
- `src/web/public/model-id.js`, loaded twice deliberately: served to the browser
  and `require`d by `src/web/analyzers.js`. The panel and `POST /api/analyze`
  therefore accept exactly the same input, and cannot drift apart. `options.model`
  now accepts a pasted URL for API callers too.
- **The field explains itself.** The note under it reports what a pasted URL
  resolved to and whether the catalogue recognizes the result. An unrecognized
  model is a warning, not a refusal: it is sent as written, and the warning says
  it will fail without JSON-mode support. An invalid entry is refused locally
  rather than spending a round trip on a 400.
- 13 tests, including the parser's URL handling and a check that a model the
  catalogue never listed still reaches the provider.

### Fixed

- **A URL could have been forwarded as a model name.** Model IDs were validated
  by character set, and `https://openrouter.ai/models` is built entirely from
  characters a slug may contain, so it would have passed validation and been sent
  upstream. A URL that names no model is now rejected. This closed a gap that the
  paste field would otherwise have opened wide.

### Changed

- Saving now stores the parsed model ID, and rewrites the field to match, so what
  was saved is never a mystery.
- `normalizeModel` treats a whitespace-only model as absent, consistent with
  `normalizeApiKey`, instead of raising `INVALID_MODEL`. Its rejection message
  now names the expected form.

## 2.2.0

Adds a web interface as a second front end onto the existing analysis engine.
The Slack bot is unchanged: `src/analyzer.js`, `src/slack/*`, `src/index.js` and
`src/prompts/*` were not modified, and all 116 pre-existing tests still pass.

### Added

- **Web interface.** `npm run dev` starts an HTTP server, and the browser can
  paste a headline and get the same analysis Slack produces. Built on
  `node:http` with **no new dependencies**.
- **Shared analysis service** (`src/core/analyze.js`) owning the orchestration
  that is not interface-specific: line splitting, the per-request headline cap,
  single-vs-bulk routing, and the concurrency limiter. Both front ends end at
  the same `src/analyzer.js`; there is no second analysis pipeline.
- **Bring-your-own API key.** The settings panel accepts an OpenRouter key,
  stored in the browser's `localStorage` and sent as an `X-OpenRouter-Key`
  header. It is never written to disk, never logged, and never echoed back.
  Analyzers are resolved per request and cached under a SHA-256 fingerprint of
  the key, never the key itself, in a bounded LRU.
- **Model picker.** `GET /api/models` proxies OpenRouter's catalogue, tags each
  model free or paid from actual pricing rather than the `:free` suffix, and
  filters to models that support `response_format: json_object` — the analyzer
  always requests JSON mode, and roughly one model in seven would otherwise fail
  every request. Cached for 10 minutes, with stale-on-error and an offline
  fallback list.
- **Reasoning-effort selector**, exposing the existing
  `OPENROUTER_REASONING_EFFORT` control per request.
- **Config profiles.** `loadConfig(env, { profile })` selects which variables
  are required. `web` needs nothing at all, so a fresh clone runs with no `.env`;
  `slack` is unchanged and still requires all four values. Values supplied under
  either profile are always format-checked, so a typo is still reported.
- `REQUIRE_USER_API_KEY`, `PORT` and `HOST`. The server warns loudly at boot if
  it is bound off-loopback while still willing to spend the operator's own key.
- `npm run dev:slack` and `npm run start:web`. `npm start` still runs the Slack
  bot, so no existing deployment changes behaviour.
- 88 new tests, including the full HTTP stack driven on an ephemeral port with a
  stubbed provider client, and static checks on the browser assets.

### Fixed

- **The `hidden` attribute was silently ignored on the settings panel and the
  status box.** Both are laid out with `display: flex`, and any author-level
  `display` declaration beats the UA stylesheet's `[hidden] { display: none }` on
  cascade origin, so they stayed on screen no matter what the script did. A
  `[hidden] { display: none !important }` rule restores the attribute's meaning,
  and `test/web-assets.test.js` now fails if that rule is removed.
- **`options: []` bypassed validation.** The request's `options` object was
  spread before being validated, so a non-object silently became `{}` instead of
  being rejected. It is now validated as received, with the credential applied
  separately.

### Changed

- `npm run dev` now starts the **web** interface. The previous behaviour is
  `npm run dev:slack`.
- `splitHeadlines` is now `splitLines(cleanSlackText(text))`. The neutral
  `splitLines` core is shared with the web interface so browser input is not
  subjected to Slack mention-stripping and HTML-entity decoding.
- `pnpm-lock.yaml` and `yarn.lock` are git-ignored. `package-lock.json` stays
  the single committed lockfile, so the two cannot drift; either package manager
  works locally.

## 2.1.0

Model change and token-budget fix, prompted by bulk requests failing in
production with `finish_reason: "length"`.

### Fixed

- **Bulk requests were truncated and lost entirely.** `estimateBulkMaxTokens`
  budgeted ~260 tokens per headline for _visible_ JSON, which ignores that a
  reasoning model's chain-of-thought is billed inside `completion_tokens` and
  consumes `max_tokens` first. A 3-headline request received 1292 tokens, spent
  all of it thinking, and returned incomplete JSON. The budget now uses a
  higher per-headline rate plus a flat 4000-token reasoning headroom.
- **Truncation was fatal.** A `length` finish now triggers one automatic retry
  with a doubled budget, in both single and bulk mode.
- **Empty content with `finish_reason: "length"`** (the model used its whole
  budget before emitting anything) is detected and retried rather than reported
  as a generic empty response.
- **Single mode had no `max_tokens` at all**, so a runaway reasoning loop had no
  ceiling. It now sets an explicit budget.
- **Request timeouts caused repeated full generations.** The 30s default was
  shorter than the model's typical 60-90s response time, and because SDK
  timeouts are per-attempt and retryable, one headline could cost three
  complete generations and ~86s of wall time. Default is now 120s with 1 retry.

### Changed

- **Default model is now `nvidia/nemotron-3-super-120b-a12b:free`**, replacing
  `nvidia/nemotron-3-ultra-550b-a55b:free`. Selected by benchmarking every free
  OpenRouter model against these prompts: the new default emits 0 reasoning
  tokens here, returns ~133 output tokens per headline in bulk, and produced
  valid JSON on every attempt. The old model was both the slowest and the only
  one that failed outright.
- Bulk requests are split into sub-batches (`BULK_BATCH_SIZE`, default 8) and
  run sequentially. One failed or truncated sub-batch no longer discards the
  results from the others; it degrades to a warning.

### Added

- `OPENROUTER_REASONING_EFFORT` (default `low`) mapping to OpenRouter's unified
  reasoning control; `none` omits the parameter for models without support
- `OPENROUTER_BULK_MODEL` to run bulk triage on a cheaper or faster model than
  the deep single-headline analysis
- `BULK_BATCH_SIZE` to tune sub-batch size
- Debug logging of `finish_reason`, output tokens, and reasoning tokens per call
- Model selection guidance and a benchmark table in the README

## 2.0.0

Reliability, correctness, and structure overhaul. Replaces the ad-hoc
`CHANGES_SUMMARY.md` note that previously lived in the project root.

### Fixed

- **Stray replies on every message edit.** All message subtypes reached the
  handler. A `message_changed` event carries no top-level `text`, so the bot
  posted "Please provide a valid headline to analyze" into the channel with an
  undefined `thread_ts`. Subtypes are now screened, and empty input is silent.
- **Thread replies were re-analyzed.** Any comment inside an analysis thread
  triggered a fresh analysis. Replies whose `thread_ts` differs from their `ts`
  are now ignored.
- **Bulk results were not linked to their headlines.** Results carried no
  headline or index and were re-sorted by importance, so the ranking showed a
  category and a score with no way to tell which headline it described. The
  model now echoes an `index`, which is mapped back to the source headline.
- **One malformed bulk entry discarded the whole batch.** Validation threw on
  the first bad item. Bad entries are now skipped and surfaced as warnings.
- **Bulk rejected fractional importance.** `Number.isInteger` was required in
  bulk but not in single mode, so a `7.5` destroyed the entire response. Both
  modes now accept decimals and clamp to 0-10.
- **HTTP status codes were always lost.** Errors were rewrapped in a bare
  `Error`, dropping `.status`, so the status logging could never work. A new
  `AnalyzerError` preserves status, code, and cause.
- **Timeouts did not cancel anything.** `Promise.race` left the losing request
  running and billable. The SDK's own `timeout` and `maxRetries` are used now.
- **Bulk had no token budget and no JSON mode.** Long batches were truncated
  mid-array and failed to parse, losing every result. `max_tokens` is now sized
  from the batch, and truncation is reported distinctly.
- **Greedy JSON extraction.** `/\{[\s\S]*\}/` swallowed trailing prose. Parsing
  now scans for a balanced value and respects string literals and escapes.
- **Null model content crashed the analyzer.** Empty choices, empty content,
  and OpenRouter's HTTP-200-with-error-envelope responses are all handled.
- **Long output could break Slack rendering.** Block Kit limits (50 blocks,
  3000 characters per section) are enforced with word-safe chunking.
- **Missing `SLACK_CHANNEL_ID` silently disabled the bot.** Configuration is
  validated at startup and every problem is reported at once.
- **Raw provider errors were posted to Slack**, including text that could embed
  credentials. Replies now use vetted messages plus a correlation id.
- **Importing the entry point started the bot** as a side effect. Boot is now
  guarded by `require.main === module`.
- Duplicate Slack event deliveries produced duplicate analyses and duplicate
  spend; a TTL cache now de-duplicates by channel and timestamp.
- Message bursts fired unbounded parallel model calls; concurrency is capped.
- Corrupted emoji byte sequences in source and docs were removed.

### Added

- Block Kit output with importance-scaled emoji, two-column direction fields,
  and a low-priority group in bulk mode
- Leveled logging with automatic secret redaction
- Graceful shutdown on SIGINT/SIGTERM, plus `unhandledRejection` and
  `uncaughtException` handlers
- Slack markup stripping before analysis, and escaping on output so a headline
  cannot inject `<!channel>`
- Support for multiple watched channels
- `ANALYZE_BOT_MESSAGES` and `ALLOWED_BOT_IDS` for feed integrations
- `OPENROUTER_MODEL` and other tunables; the model is no longer hardcoded
- OpenRouter `HTTP-Referer` / `X-Title` attribution headers
- 105 offline tests using `node:test` with a stubbed model client
- ESLint, Prettier, EditorConfig, `.nvmrc`, and a GitHub Actions CI matrix

### Changed

- Restructured from two files into `config`, `analyzer`, `prompts`, `slack`,
  and `util` modules
- Prompts extracted from source, dedented, and de-duplicated via a shared
  scoring framework
- `npm run dev` uses `node --watch` instead of a globally installed nodemon
- The five near-duplicate root test scripts are consolidated into
  `scripts/live-smoke.js`, run via `npm run test:live`
- Requires Node.js 20.11 or newer
