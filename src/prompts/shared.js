'use strict';

/**
 * Shared prompt fragments.
 *
 * Keeping the scoring framework in one place prevents the single-headline and
 * bulk prompts from drifting apart, which they previously had.
 */

const IMPORTANCE_FRAMEWORK = `Importance scoring framework (0-10, decimals allowed):
0-2: Irrelevant or negligible market impact.
3-4: Minor company-specific, sector-specific, or low-impact news.
5-6: Meaningful regional, company, commodity, economic, or political news, but unlikely to materially move broad markets.
7.0-7.9: Important market-relevant development with clear implications for one or more asset classes.
8.0-8.9: Major market-moving development with significant implications across multiple assets, regions, sectors, or macro expectations.
9.0-10: Exceptional market-moving event with broad and immediate implications for financial markets.

Reserve 8+ for events such as major central-bank surprises, major inflation or
labor-market surprises, unexpected fiscal announcements, major geopolitical
escalation, financial-system stress, large shifts in monetary-policy
expectations, or major commodity supply disruptions.

Do NOT give a high score simply because a company or event is famous.
Judge expected market impact over the next 24-48 hours only.`;

const SYMBOL_GUIDANCE = `Symbol guidance:
Suggest symbols a macro desk would actually put on a terminal to watch the
reaction. Only symbols genuinely connected to the headline. Never return the
same default basket for every headline. Prefer 2-6, ranked most to least
relevant. Do not invent obscure tickers. Prefer the broad market instrument
over a single company ticker unless the company itself is the story.
Common examples: DXY, EURUSD, USDJPY, GBPUSD, AUDUSD, USDCNH, US2Y, US5Y,
US10Y, US30Y, WTI, BRENT, XAUUSD, XAGUSD, SPX, NDX, VIX, SOXX, SMH, HG, BTCUSD.`;

const HONESTY_GUIDANCE = `Accuracy rules:
Do not invent facts, numbers, expectations, quotes, or market reactions that
the headline does not support. When the direction or magnitude is genuinely
uncertain, say so explicitly instead of fabricating confidence.`;

module.exports = { IMPORTANCE_FRAMEWORK, SYMBOL_GUIDANCE, HONESTY_GUIDANCE };
