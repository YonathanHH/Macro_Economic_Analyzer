#!/usr/bin/env node
'use strict';

/**
 * Opt-in live smoke test against the real OpenRouter API.
 *
 * This replaces test_analyzer.js, test_bulk.js, simple_test.js, fed_test.js and
 * low_importance_test.js, which were near-duplicates that all required real
 * credentials and cost money to run. The offline suite (`npm test`) covers the
 * logic; this script only verifies that the live provider and model work.
 *
 *   npm run test:live
 *   npm run test:live -- --bulk
 *   npm run test:live -- "Custom headline to analyze"
 */

const dotenv = require('dotenv');

dotenv.config({ quiet: true });

const { loadConfig, ConfigError } = require('../src/config');
const Analyzer = require('../src/analyzer');
const { Logger, addSecret } = require('../src/util/logger');
const { buildSingleAnalysisMessage, buildBulkAnalysisMessage } = require('../src/slack/format');

/** Headlines chosen to span the importance range. */
const SAMPLE_HEADLINES = [
  'Fed unexpectedly cuts rates by 50bp',
  'US CPI rises 3.4% YoY versus 3.1% expected',
  'OPEC+ announces surprise production cut',
  'SK Hynix announces a major long-term semiconductor investment',
  'Apple launches a new iPhone color',
];

/** @param {string[]} argv */
function parseArgs(argv) {
  const args = argv.slice(2);
  const bulk = args.includes('--bulk');
  const headlines = args.filter((arg) => !arg.startsWith('--'));
  return { bulk, headlines };
}

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`\n${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }

  addSecret(config.openRouter.apiKey);
  const logger = new Logger({ level: config.logLevel === 'silent' ? 'warn' : config.logLevel });
  const analyzer = new Analyzer({ config, logger });

  const { bulk, headlines } = parseArgs(process.argv);
  console.log(`Model: ${config.openRouter.model}`);
  console.log(`Base URL: ${config.openRouter.baseURL}\n`);

  let failures = 0;

  if (bulk) {
    const batch = headlines.length > 0 ? headlines : SAMPLE_HEADLINES;
    console.log(`--- Bulk mode: ${batch.length} headlines ---\n`);
    try {
      const started = Date.now();
      const { results, warnings } = await analyzer.analyzeHeadlinesBulk(batch);
      console.log(`Completed in ${Date.now() - started}ms\n`);

      for (const result of results) {
        console.log(`  ${result.importance}/10  [${result.category}]  ${result.headline}`);
        console.log(`         ${result.why_it_matters}`);
        if (result.suggested_symbols.length > 0) {
          console.log(`         symbols: ${result.suggested_symbols.join(', ')}`);
        }
      }
      if (warnings.length > 0) console.log(`\n  warnings: ${warnings.join('; ')}`);

      // Verify the Slack payload builds and respects Slack's limits.
      const message = buildBulkAnalysisMessage(results, {
        lowPriorityThreshold: config.analysis.lowPriorityThreshold,
        warnings,
      });
      console.log(`\n  Slack blocks: ${message.blocks.length} (limit 50)`);
    } catch (error) {
      failures += 1;
      console.error(`  FAILED: ${error.message} (status=${error.status ?? 'n/a'})`);
    }
  } else {
    const batch = headlines.length > 0 ? headlines : SAMPLE_HEADLINES;
    for (const headline of batch) {
      console.log(`--- "${headline}" ---`);
      try {
        const started = Date.now();
        const analysis = await analyzer.analyzeHeadline(headline);
        const elapsed = Date.now() - started;

        if (!analysis.is_headline) {
          console.log(`  not a headline (${elapsed}ms)\n`);
          continue;
        }

        const paragraphs = analysis.analyst_detail
          .split('\n\n')
          .filter((p) => p.trim().length > 0).length;

        console.log(`  importance: ${analysis.importance}  category: ${analysis.category}`);
        console.log(
          `  detail: ${paragraphs} paragraph(s), ${analysis.analyst_detail.length} chars`
        );
        console.log(
          `  bullish: ${analysis.potential_market_movement.bullish.join(', ') || 'none'}`
        );
        console.log(
          `  bearish: ${analysis.potential_market_movement.bearish.join(', ') || 'none'}`
        );
        console.log(`  symbols: ${analysis.suggested_symbols.join(', ') || 'none'}`);

        const message = buildSingleAnalysisMessage(analysis);
        console.log(`  slack blocks: ${message.blocks.length} (${elapsed}ms)\n`);
      } catch (error) {
        failures += 1;
        console.error(`  FAILED: ${error.message} (status=${error.status ?? 'n/a'})\n`);
      }
    }
  }

  if (failures > 0) {
    console.error(`${failures} live check(s) failed.`);
    process.exit(1);
  }
  console.log('All live checks passed.');
}

main().catch((error) => {
  console.error('Live smoke test crashed:', error);
  process.exit(1);
});
