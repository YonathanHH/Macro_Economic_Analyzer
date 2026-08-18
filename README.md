# Macro Headline Analyst

Reads financial and news headlines and returns a global-macro assessment: an
importance score, an analyst write-up, likely market direction, and symbols to
watch.

Two interfaces, one analysis engine:

- **Web** — paste a headline in the browser. No Slack app required.
- **Slack** — the bot watches a channel and replies in-thread.

## Features

- **Web interface**: `npm install && npm run dev`, then open the browser
- **Bring your own key**: paste an OpenRouter key in Settings; nothing is stored
  server-side
- **Model picker**: live OpenRouter catalogue, filtered to JSON-capable models,
  split into free and paid
- **Any model, not just the listed ones**: paste a slug or a model page URL
  straight from openrouter.ai to use something the list leaves out
- **Slack interface**: watches one or more channels via Socket Mode (no public
  webhook needed)
- **Single mode**: one headline gets a full analyst note
- **Bulk mode**: several lines get a compact importance ranking
- Both interfaces call the same analyzer, so results never diverge
- Fails fast on bad configuration instead of going quietly deaf
- Bounded concurrency and real request timeouts to survive rate limits
- Cancelling in the browser aborts the upstream request, so it stops costing
  credits immediately

## Architecture

The analyzer is the single source of truth. Each interface only handles
transport and presentation.

```
                      ┌──────────────────────────┐
                      │      src/analyzer.js     │
                      │  OpenRouter calls, JSON  │
                      │ validation, normalization │
                      └────────────┬─────────────┘
                                   │
                      ┌────────────┴─────────────┐
                      │   src/core/analyze.js    │
                      │ split, cap, single/bulk, │
                      │   concurrency limiter    │
                      └────────────┬─────────────┘
                                   │
                 ┌─────────────────┴─────────────────┐
                 ▼                                   ▼
      src/slack/handler.js                   src/web/routes.js
      screening + Block Kit                  JSON over HTTP
                 │                                   │
                 │                          src/web/analyzers.js
                 │                          per-request key + model
                 ▼                                   ▼
      src/index.js                           src/web/server.js
      Bolt, Socket Mode                      node:http, loopback
                 ▼                                   ▼
      Threaded Slack reply                   Browser (src/web/public)
```

The Slack bot builds one analyzer at boot from `.env`. The web interface builds
one **per request**, because each visitor supplies their own key and model. Both
paths end up in the same `src/analyzer.js`; there is no second pipeline.

## Setup

### Prerequisites

- Node.js 20.11 or newer
- An OpenRouter API key
- A Slack app with Socket Mode enabled — **only if** you want the Slack bot

### Web interface (quickest start)

```bash
pnpm install                 # or: npm install
pnpm run dev                 # or: npm run dev
```

Open <http://127.0.0.1:3000>, click **Settings**, paste your
[OpenRouter API key](https://openrouter.ai/keys), pick a model — or paste one
from [openrouter.ai/models](https://openrouter.ai/models) — then paste a
headline and click **Analyze**.

No `.env` file is required. The key you enter is stored in your browser's local
storage and sent with each request; the server never writes it to disk.

If you would rather supply the key from the server instead, copy
`.env.example` to `.env` and set `OPENROUTER_API_KEY` — the browser will then
use it by default and the Settings key becomes optional.

> Either package manager works. The committed lockfile is `package-lock.json`;
> `pnpm-lock.yaml` is git-ignored so the two cannot drift.

### Settings panel

| Setting              | Notes                                                                      |
| -------------------- | -------------------------------------------------------------------------- |
| **API key**          | Stored in `localStorage`, sent as a request header, never logged           |
| **Model**            | Live list from OpenRouter, filterable by **Free / Paid / All** plus search |
| **Model ID**         | The model actually sent; accepts anything pasted from openrouter.ai        |
| **Reasoning effort** | `none`…`high`; higher costs far more tokens and time on free models        |

The model list is filtered to models that support JSON mode, because the
analyzer always requests `response_format: json_object`. Roughly one model in
seven does not support it and would fail every request, so those are not
offered. Free is determined from actual pricing rather than the `:free` suffix,
which misses some genuinely free models.

Prices are shown per million tokens so free options are obvious.

The panel stays collapsed and only opens when you ask for it, or automatically
when no API key is available at all. Saving closes it again; **Esc** or a click
outside also dismisses it. While it is shut, the footer reports which model,
reasoning effort, and key a request will actually use.

#### Using a model that is not in the list

The list is a shortlist, not the limit. **Model ID** is the field that decides
which model a request uses: picking from the list fills it in, and you can type
or paste over it to reach anything your OpenRouter account can call — a model
released after the list was cached, a preview, or one whose metadata omits
`response_format` even though it does support JSON mode.

Paste either the slug or the model page URL; both give the same result, so
copying the address bar is enough.

| Pasted                                                  | Sent as                   |
| ------------------------------------------------------- | ------------------------- |
| `openai/gpt-oss-20b:free`                               | `openai/gpt-oss-20b:free` |
| `https://openrouter.ai/openai/gpt-oss-20b`              | `openai/gpt-oss-20b`      |
| `https://openrouter.ai/models/openai/gpt-oss-20b`       | `openai/gpt-oss-20b`      |
| `https://openrouter.ai/openai/gpt-oss-20b?variant=free` | `openai/gpt-oss-20b:free` |
| `https://openrouter.ai/openai/gpt-oss-20b/providers`    | `openai/gpt-oss-20b`      |
| `"openai/gpt-oss-20b",`                                 | `openai/gpt-oss-20b`      |

Surrounding quotes, stray punctuation, page tabs (`/providers`, `/apps`) and
tracking parameters are stripped. A URL's `?variant=` becomes the slug suffix
the API expects, so pasting a model's free page does not quietly select its paid
twin. A URL that names no model at all — `openrouter.ai/models`, for instance —
is rejected rather than sent upstream as a model name.

The note under the field says what the entry resolved to and whether the
catalogue recognizes it. **Not in the list above** is a warning, not a refusal:
the request is sent exactly as written, and a model without JSON-mode support
will fail — which is the trade you are making by going off-list. Leave the field
empty, or press **Use default**, to fall back to the server's `OPENROUTER_MODEL`.

The same input is accepted by `POST /api/analyze`, because the browser and the
server validate model IDs with one shared file (`src/web/public/model-id.js`),
served to the page and required by the API.

### Slack interface

1. Create an app at https://api.slack.com/apps
2. Enable **Socket Mode** (Settings -> Socket Mode)
3. Add an App-Level Token with the `connections:write` scope
4. Under **OAuth & Permissions**, add the bot scopes `channels:history`,
   `chat:write`, and `groups:history` if you use private channels
5. Under **Event Subscriptions**, subscribe to `message.channels`
   (and `message.groups` for private channels)
6. Install the app to your workspace and invite it to the target channel
7. Collect the Bot User OAuth Token (`xoxb-`), the App-Level Token (`xapp-`),
   and the channel ID

```bash
npm install
cp .env.example .env   # then fill in all four required values
npm start
```

## Configuration

All configuration is validated at startup. Any missing or malformed value
aborts the boot with a list of every problem found.

Which variables are _required_ depends on the interface you start; both then
validate everything they are given, so a typo is always reported.

### Required

| Variable             | Web      | Slack | Description                                                                       |
| -------------------- | -------- | ----- | --------------------------------------------------------------------------------- |
| `OPENROUTER_API_KEY` | optional | yes   | OpenRouter API key. On the web it is only a fallback for visitors who supply none |
| `SLACK_BOT_TOKEN`    | no       | yes   | Bot User OAuth Token, starts with `xoxb-`                                         |
| `SLACK_APP_TOKEN`    | no       | yes   | App-Level Token, starts with `xapp-`                                              |
| `SLACK_CHANNEL_ID`   | no       | yes   | Channel ID, or a comma-separated list of channel IDs                              |

### Web server

| Variable               | Default     | Description                                                      |
| ---------------------- | ----------- | ---------------------------------------------------------------- |
| `PORT`                 | `3000`      | Port the web server listens on                                   |
| `HOST`                 | `127.0.0.1` | Bind address. Loopback by default: the API has no authentication |
| `REQUIRE_USER_API_KEY` | `false`     | Never spend `OPENROUTER_API_KEY` on a browser request            |

#### Deploying this publicly

The API has no authentication. If you expose it (`HOST=0.0.0.0`, a container, a
tunnel) **and** `OPENROUTER_API_KEY` is set, then anyone who can reach it spends
your credits. Set `REQUIRE_USER_API_KEY=true` so every visitor must bring their
own key. The server prints a warning at boot when it detects a non-loopback bind
with the server key still enabled.

### Optional

| Variable                      | Default                                  | Description                                       |
| ----------------------------- | ---------------------------------------- | ------------------------------------------------- |
| `OPENROUTER_MODEL`            | `nvidia/nemotron-3-super-120b-a12b:free` | Any OpenRouter model slug                         |
| `OPENROUTER_BULK_MODEL`       | same as `OPENROUTER_MODEL`               | Separate model for bulk ranking                   |
| `OPENROUTER_REASONING_EFFORT` | `low`                                    | `none`, `minimal`, `low`, `medium`, `high`        |
| `OPENROUTER_BASE_URL`         | `https://openrouter.ai/api/v1`           | Override for a proxy or a different gateway       |
| `OPENROUTER_TIMEOUT_MS`       | `120000`                                 | Per attempt; timeouts are retried                 |
| `OPENROUTER_MAX_RETRIES`      | `1`                                      | Automatic retries on 429/5xx/network errors       |
| `OPENROUTER_TEMPERATURE`      | `0.3`                                    | Sampling temperature                              |
| `OPENROUTER_SITE_URL`         | unset                                    | Sent as `HTTP-Referer` for OpenRouter attribution |
| `OPENROUTER_APP_TITLE`        | `Macro Headline Analyst`                 | Sent as `X-Title`                                 |
| `LOG_LEVEL`                   | `info`                                   | `silent`, `error`, `warn`, `info`, or `debug`     |
| `MAX_CONCURRENT_ANALYSES`     | `2`                                      | Parallel model calls; keep low on free tiers      |
| `MAX_HEADLINES_PER_MESSAGE`   | `25`                                     | Longer input is rejected, not analyzed            |
| `BULK_BATCH_SIZE`             | `8`                                      | Headlines per bulk request; smaller is safer      |
| `LOW_PRIORITY_THRESHOLD`      | `3`                                      | Bulk results at or below this are grouped         |
| `ANALYZE_BOT_MESSAGES`        | `false`                                  | Slack only: analyze headlines posted by bots      |
| `ALLOWED_BOT_IDS`             | unset                                    | Slack only: bots to analyze anyway                |

### Choosing a model

The default was picked by benchmarking every free model on OpenRouter against
these exact prompts.

**Avoid `nvidia/nemotron-3-ultra-550b-a55b:free`.** It is a reasoning model, and
its chain-of-thought tokens are billed inside `completion_tokens` — so they
consume `max_tokens` before any JSON is emitted. In practice it exhausted the
bulk budget while still thinking and returned truncated JSON. It was also slow
enough (60–90s) to trip the request timeout and burn several full generations
per headline.

Measured on the free tier (3-headline bulk request):

| Model                                    | Single | Bulk(3) | Reasoning tokens | Notes                         |
| ---------------------------------------- | ------ | ------- | ---------------- | ----------------------------- |
| `nvidia/nemotron-3-super-120b-a12b:free` | ~13s   | ~19s    | 0                | Default; stable, valid JSON   |
| `openai/gpt-oss-20b:free`                | ~20s   | ~11s    | 8–111            | Fastest, but rate limits hard |
| `google/gemma-4-26b-a4b-it:free`         | ~10s   | 429     | 0                | Frequently rate limited       |
| `nvidia/nemotron-nano-9b-v2:free`        | ~42s   | ~36s    | 651–778          | Wastes budget on reasoning    |

If you hit rate limits, lower `MAX_CONCURRENT_ANALYSES` and `BULK_BATCH_SIZE`
before changing model.

To let an RSS or news-feed integration drive the bot, either set
`ANALYZE_BOT_MESSAGES=true` or list that app's bot ID in `ALLOWED_BOT_IDS`.
The bot always ignores its own messages.

## Usage

Both interfaces accept the same input and route it the same way: **one line**
produces a full analysis (importance score, category, analyst detail whose
length scales with importance, bullish/bearish/neutral breakdown,
transmission-mechanism paragraph, and suggested symbols), and **several lines**
produce a ranking sorted by importance with low-importance items grouped.

### Web

Paste into the textarea and click **Analyze** (or press Ctrl+Enter). While a
request is running the button becomes **Cancel**; cancelling aborts the
upstream provider call rather than just hiding the result.

When the model decides the input is not a headline, the browser says so
explicitly.

### Slack

Post in a watched channel. The bot stays silent when the model decides the
input is not a headline, so ordinary channel chatter is not answered.

## HTTP API

The browser UI is a client of this API; nothing more is exposed.

| Route          | Method | Purpose                                                |
| -------------- | ------ | ------------------------------------------------------ |
| `/api/analyze` | POST   | `{"text": "one headline per line"}` -> analysis        |
| `/api/models`  | GET    | JSON-mode-capable models, tagged free/paid, cached 10m |
| `/api/health`  | GET    | Readiness plus non-secret settings the UI displays     |

`POST /api/analyze` accepts an optional `options` object and an optional
`X-OpenRouter-Key` header. The key travels as a header rather than in the body
so it never lands in a payload that might be logged or echoed.

`options.model` may be a slug or a model page URL copied from openrouter.ai; a
URL is reduced to its slug before use, exactly as the settings panel does it. Any
model your account can call is accepted — `/api/models` filters the _list_, not
what the API will run.

```bash
curl -s http://127.0.0.1:3000/api/analyze \
  -H 'Content-Type: application/json' \
  -H 'X-OpenRouter-Key: sk-or-v1-your-key' \
  -d '{"text":"US CPI rises 3.4% YoY versus 3.1% expected",
       "options":{"model":"nvidia/nemotron-3-super-120b-a12b:free",
                  "reasoningEffort":"low"}}'
```

A success returns `{"ok": true, "mode": "single" | "bulk", ...}`. A failure
returns `{"ok": false, "error": {"message", "code", "errorId", "retryable"}}`,
where `message` is a vetted string — raw provider text is never returned, and
the submitted key is never echoed.

| Status | Meaning                                                         |
| ------ | --------------------------------------------------------------- |
| 400    | Empty input, too many lines, a malformed body, or bad `options` |
| 401    | No API key available — supply one in Settings                   |
| 413    | Request body over 64 KB                                         |
| 415    | Body was not sent as `application/json`                         |
| 429    | The model provider is rate limiting                             |
| 502    | The provider refused the key we sent (auth, credits, or 5xx)    |
| 504    | The provider timed out or was unreachable                       |

401 and 502 are deliberately distinct: 401 means the server had no key to send,
502 means the key it sent was rejected.

## What the Slack bot ignores

Deliberately silent for: message edits and deletions, channel joins and leaves,
replies inside an existing thread, its own messages, other bots (unless
enabled), duplicate event deliveries, and empty messages.

## Development

```bash
npm run dev          # web interface, restarts on change (node --watch)
npm run dev:slack    # Slack bot, restarts on change
npm start            # Slack bot
npm run start:web    # web interface

npm test             # offline suite, no API key or network needed
npm run test:watch
npm run lint
npm run format
```

The offline suite covers the analyzer, the shared service, the Slack handler,
and the full HTTP stack. The web tests boot a real server on an ephemeral port
with a stubbed provider client, so they need no credentials and cost nothing.

### Live smoke test

To verify the real provider and model end to end:

```bash
npm run test:live               # a spread of sample headlines, single mode
npm run test:live -- --bulk     # bulk ranking mode
npm run test:live -- "Fed unexpectedly cuts rates by 50bp"
```

This consumes real API credits and requires a populated `.env`.

## Project structure

```
src/
  index.js              Slack boot, wiring, graceful shutdown
  config.js             Environment validation (fail fast, per-interface profiles)
  analyzer.js           OpenRouter calls, validation, normalization
  core/
    analyze.js          Shared service: split, cap, single/bulk, limiter
  prompts/
    shared.js           Scoring framework shared by both modes
    single.js           Deep single-headline prompt
    bulk.js             Ranking prompt, user prompt, token budget
  slack/
    handler.js          Message screening and orchestration
    format.js           Block Kit builders
  web/
    server.js           node:http boot, graceful shutdown
    routes.js           JSON API, static whitelist, error mapping
    analyzers.js        Per-request key/model resolution, bounded cache
    models.js           OpenRouter model catalog, free/paid tagging, caching
    public/             index.html, app.js, model-id.js, styles.css
  util/
    logger.js           Leveled logging with secret redaction
    errors.js           AnalyzerError, provider error classification
    json.js             Tolerant JSON extraction
    limiter.js          Bounded concurrency
    dedupe.js           TTL cache for duplicate events
    text.js             Line splitting, Slack markup cleanup
test/                   Offline test suite (node:test)
scripts/live-smoke.js   Opt-in live provider check
```

## Troubleshooting

| Symptom                          | Check                                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------ |
| Process exits immediately        | Read the printed config errors; a required variable is missing or malformed                |
| Web page will not load           | Is the port already taken? Set `PORT`. The server binds `127.0.0.1` by default             |
| Web says a key is required       | Open **Settings** and paste an OpenRouter key, or set `OPENROUTER_API_KEY` in `.env`       |
| Web analyze returns 401          | No key available: add one in Settings                                                      |
| Web analyze returns 502          | The key was refused: check it is valid and the account has credits                         |
| Web analyze returns 504          | The model timed out; raise `OPENROUTER_TIMEOUT_MS` or pick a faster model                  |
| A model is missing from the list | It does not advertise JSON mode. Paste its ID into **Model ID** to use it anyway           |
| "Not a model ID"                 | Paste the slug or the model page URL; `openrouter.ai/models` names no single model         |
| A pasted model returns 502       | It probably does not support `response_format`, which the analyzer always sends            |
| Model list looks out of date     | It is cached for 10 minutes; restart the server or wait                                    |
| Bot connects but never replies   | Is it invited to the channel? Does `SLACK_CHANNEL_ID` match? Set `LOG_LEVEL=debug`         |
| "rate limited" replies           | Lower `MAX_CONCURRENT_ANALYSES` and `BULK_BATCH_SIZE`                                      |
| "out of credits" replies         | Top up the OpenRouter account                                                              |
| "rejected our credentials"       | Regenerate `OPENROUTER_API_KEY`                                                            |
| "incomplete response" replies    | The model is truncating: lower `BULK_BATCH_SIZE` or set `OPENROUTER_REASONING_EFFORT=none` |
| Analyses take 60s or more        | The model is over-thinking: lower reasoning effort, or switch model                        |

`LOG_LEVEL=debug` logs a reason for every ignored message. Every error reply
carries a `ref:` id that matches an `errorId` in the logs.

## Security notes

- `.env` is git-ignored; never commit real tokens
- Secrets are redacted from all log output, including keys supplied by a browser
- A browser-supplied API key is held only for the duration of that request. It
  is never written to disk, never logged, and never echoed in a response
- Analyzer instances are cached under a SHA-256 fingerprint of the key, never
  the key itself, and the cache is bounded
- Slack replies and HTTP responses never contain raw provider error text, only
  vetted messages
- User and model content is escaped before rendering: Slack markup is escaped
  in Block Kit, and the browser renders exclusively via `textContent`, so a
  headline cannot inject markup or script
- Static assets are served from an explicit whitelist, so a request path is
  never resolved against the filesystem
- The web server binds loopback by default, because the API is unauthenticated
  and every request spends real credits. See
  [Deploying this publicly](#deploying-this-publicly) before exposing it

## License

ISC
