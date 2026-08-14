# Macro Headline Analyst

A Slack bot that reads financial and news headlines from a channel and replies
in-thread with a global-macro assessment: an importance score, an analyst
write-up, likely market direction, and symbols to watch.

## Features

- Watches one or more Slack channels via Socket Mode (no public webhook needed)
- **Single mode**: one headline gets a full analyst note
- **Bulk mode**: a multi-line message gets a compact importance ranking
- Structured Block Kit output posted as a threaded reply
- Ignores its own messages, edits, joins, thread replies, and duplicate events
- Fails fast on bad configuration instead of going quietly deaf
- Bounded concurrency and real request timeouts to survive rate limits

## Architecture

```
Slack channel
      |
      v
Socket Mode (WebSocket, no inbound port)
      |
      v
Bolt app  ->  screening (subtype / channel / thread / bot / duplicate)
      |
      v
Concurrency limiter
      |
      v
OpenRouter chat completion (JSON mode)
      |
      v
Validation + normalization
      |
      v
Block Kit reply in thread
```

## Setup

### Prerequisites

- Node.js 20.11 or newer
- A Slack app with Socket Mode enabled
- An OpenRouter API key

### Slack app configuration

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

### Installation

```bash
npm install
cp .env.example .env   # then fill in the four required values
npm start
```

## Configuration

All configuration is validated at startup. Any missing or malformed value
aborts the boot with a list of every problem found.

### Required

| Variable             | Description                                          |
| -------------------- | ---------------------------------------------------- |
| `SLACK_BOT_TOKEN`    | Bot User OAuth Token, starts with `xoxb-`            |
| `SLACK_APP_TOKEN`    | App-Level Token, starts with `xapp-`                 |
| `OPENROUTER_API_KEY` | OpenRouter API key                                   |
| `SLACK_CHANNEL_ID`   | Channel ID, or a comma-separated list of channel IDs |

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
| `MAX_HEADLINES_PER_MESSAGE`   | `25`                                     | Longer messages are rejected, not analyzed        |
| `BULK_BATCH_SIZE`             | `8`                                      | Headlines per bulk request; smaller is safer      |
| `LOW_PRIORITY_THRESHOLD`      | `3`                                      | Bulk results at or below this are grouped         |
| `ANALYZE_BOT_MESSAGES`        | `false`                                  | Analyze headlines posted by other bots            |
| `ALLOWED_BOT_IDS`             | unset                                    | Bot IDs to analyze even when the above is `false` |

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

Post in a watched channel:

- **One line** produces a full analysis: importance score, category, analyst
  detail whose length scales with importance, bullish/bearish/neutral
  breakdown, transmission-mechanism paragraph, and suggested symbols.
- **Several lines** produce a ranking: each headline scored, sorted by
  importance, with low-importance items collapsed into a "Low priority" group.

The bot stays silent when the model decides the input is not a headline, so
ordinary channel chatter is not answered.

## What the bot ignores

Deliberately silent for: message edits and deletions, channel joins and leaves,
replies inside an existing thread, its own messages, other bots (unless
enabled), duplicate event deliveries, and empty messages.

## Development

```bash
npm run dev          # restart on change (node --watch, no extra dependency)
npm test             # offline suite, no API key or network needed
npm run test:watch
npm run lint
npm run format
```

### Live smoke test

The offline suite covers all logic with a stubbed model client. To verify the
real provider and model end to end:

```bash
npm run test:live               # a spread of sample headlines, single mode
npm run test:live -- --bulk     # bulk ranking mode
npm run test:live -- "Fed unexpectedly cuts rates by 50bp"
```

This consumes real API credits and requires a populated `.env`.

## Project structure

```
src/
  index.js              Boot, wiring, graceful shutdown
  config.js             Environment validation (fail fast)
  analyzer.js           OpenRouter calls, validation, normalization
  prompts/
    shared.js           Scoring framework shared by both modes
    single.js           Deep single-headline prompt
    bulk.js             Ranking prompt, user prompt, token budget
  slack/
    handler.js          Message screening and orchestration
    format.js           Block Kit builders
  util/
    logger.js           Leveled logging with secret redaction
    errors.js           AnalyzerError, provider error classification
    json.js             Tolerant JSON extraction
    limiter.js          Bounded concurrency
    dedupe.js           TTL cache for duplicate events
    text.js             Slack markup cleanup, headline splitting
test/                   Offline test suite (node:test)
scripts/live-smoke.js   Opt-in live provider check
```

## Troubleshooting

| Symptom                        | Check                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------ |
| Process exits immediately      | Read the printed config errors; a required variable is missing or malformed                |
| Bot connects but never replies | Is it invited to the channel? Does `SLACK_CHANNEL_ID` match? Set `LOG_LEVEL=debug`         |
| "rate limited" replies         | Lower `MAX_CONCURRENT_ANALYSES` and `BULK_BATCH_SIZE`                                      |
| "out of credits" replies       | Top up the OpenRouter account                                                              |
| "rejected our credentials"     | Regenerate `OPENROUTER_API_KEY`                                                            |
| "incomplete response" replies  | The model is truncating: lower `BULK_BATCH_SIZE` or set `OPENROUTER_REASONING_EFFORT=none` |
| Analyses take 60s or more      | The model is over-thinking: lower reasoning effort, or switch model                        |

`LOG_LEVEL=debug` logs a reason for every ignored message. Every error reply
carries a `ref:` id that matches an `errorId` in the logs.

## Security notes

- `.env` is git-ignored; never commit real tokens
- Secrets are redacted from all log output
- Slack replies never contain raw provider error text, only vetted messages
- User and model content is escaped before rendering, so a headline cannot
  inject Slack markup such as `<!channel>`

## License

ISC
