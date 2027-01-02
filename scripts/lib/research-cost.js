'use strict';
/**
 * OpenAI Responses API cost for one research call, computed from the
 * response's own usage fields (BRO-4990).
 *
 * The old estimate in deep-research-commercial.js billed input + output
 * tokens only. It left out the web search tool fee ($10 per 1k calls for
 * reasoning models, both web_search and web_search_preview) and billed
 * cached input at the full rate, so the weekly spend cap undercounted.
 *
 * Rates: USD per 1M tokens, standard tier, from
 * https://developers.openai.com/api/docs/pricing (checked 2027-01-01, BRO-10487).
 * Search content tokens for reasoning models are already inside
 * usage.input_tokens and billed at model rates there.
 */

const RATES = {
  'o4-mini': { input: 1.10, cached: 0.275, output: 4.40 },
  'o3': { input: 2.00, cached: 0.50, output: 8.00 },
  'gpt-5-mini': { input: 0.25, cached: 0.025, output: 2.00 },
  'gpt-5.4-mini': { input: 0.75, cached: 0.075, output: 4.50 },
  'gpt-5.4': { input: 2.50, cached: 0.25, output: 15.00 },
  // GPT-5.6 family, checked 2026-11-11 (BRO-7339). Replacements OpenAI names for
  // the 2026-12-11 shutdowns: gpt-5-mini->terra, o3/gpt-5/gpt-5-pro->sol, gpt-5-nano->luna.
  // `write`: from GPT-5.6 on, input OpenAI stores for reuse bills at 1.25x. It was missing here, and
  // sol still had its old 4/20 price, so the ledger read low all December (BRO-10487).
  'gpt-5.6-luna': { input: 0.20, cached: 0.02, output: 1.20, write: 0.25 },
  'gpt-5.6-terra': { input: 2.00, cached: 0.20, output: 12.00, write: 2.50 },
  'gpt-5.6-sol': { input: 5.00, cached: 0.50, output: 30.00, write: 6.25 },
  'gpt-6-luna': { input: 0.10, cached: 0.01, output: 0.50, write: 0.125 },
  'gpt-6.1-terra': { input: 1.00, cached: 0.05, output: 5.00, write: 1.25 },
  'gpt-6-sol': { input: 2.00, cached: 0.20, output: 10.00, write: 2.50 },
  'gpt-6.1-sol': { input: 2.00, cached: 0.10, output: 10.00, write: 2.50 },
  'gpt-6.2-sol': { input: 2.00, cached: 0.10, output: 10.00, write: 2.50 },
  'gpt-6-astra': { input: 10.00, cached: 1.00, output: 50.00, write: 12.50 },
  'gpt-6.2-astra': { input: 8.00, cached: 0.40, output: 40.00, write: 10.00 },
  'gpt-6.3-astra': { input: 8.00, cached: 0.40, output: 40.00, write: 10.00 },
  'gpt-5.5': { input: 5.00, cached: 0.50, output: 30.00 },
  // Shut down by OpenAI 2026-07-23; kept so old cost-log rows still price.
  'o4-mini-deep-research': { input: 2.00, cached: 0.50, output: 8.00 },
  'o3-deep-research': { input: 10.00, cached: 2.50, output: 40.00 },
};

// Per web search call, reasoning models (o-series, gpt-5.x).
const WEB_SEARCH_CALL_USD = 0.01;

// Unknown models price at the most expensive known rate so a typo'd or new
// model can never make the spend cap look roomier than it is.
const FALLBACK_RATES = { input: 10.00, cached: 2.50, output: 50.00, write: 12.50 };

function ratesFor(model) {
  if (RATES[model]) return RATES[model];
  // Dated snapshots (gpt-5.4-mini-2026-03-17) price like their alias.
  const alias = String(model || '').replace(/-\d{4}-\d{2}-\d{2}$|-\d{8}$/, '');
  return RATES[alias] || FALLBACK_RATES;
}

/**
 * Request fields that stop OpenAI storing the prompt for reuse, for calls whose prompt is never sent
 * twice: {} for models that do not charge for storing. Checked live on gpt-5.6-sol (2024 stored
 * tokens -> 0). Leave it off where one prompt repeats, or a web-search run re-reads its own context.
 */
function oneShotCacheOptions(model) {
  const r = RATES[model] || RATES[String(model || '').replace(/-\d{4}-\d{2}-\d{2}$|-\d{8}$/, '')];
  return r && r.write ? { prompt_cache_options: { mode: 'explicit' } } : {};
}

/**
 * Per-token USD plus the per-search fee, from the one RATES table, for scripts
 * that meter their own spend (dual-model-client, audit-review-crossmodel,
 * fact-check-historical-sample, aeo-visibility). A model swap is then one line
 * in models.js; unknown ids price at FALLBACK_RATES (never under-count).
 * @param {string} model
 * @returns {{in:number, out:number, search:number}}
 */
function perTokenUsd(model) {
  const r = ratesFor(model);
  return { in: r.input / 1e6, out: r.output / 1e6, search: WEB_SEARCH_CALL_USD };
}

/**
 * Count billable web search calls in a Responses API output array. Every
 * web_search_call item is counted (an upper bound: open_page/find actions
 * inside a call may not bill separately).
 * @param {object[]} output
 * @returns {number}
 */
function countSearchCalls(output) {
  return (output || []).filter(i => i && (i.type === 'web_search_call' || i.type === 'web_search')).length;
}

/**
 * @param {object} usage - response.usage ({input_tokens, output_tokens, input_tokens_details.cached_tokens, .cache_write_tokens})
 * @param {string} model
 * @param {number} [searchCalls=0]
 * @returns {{total:number, tokens:number, search:number}}
 */
function researchCallCost(usage, model, searchCalls = 0) {
  const r = ratesFor(model);
  const u = usage || {};
  const input = u.input_tokens || 0;
  const cached = Math.min(input, (u.input_tokens_details && u.input_tokens_details.cached_tokens) || 0);
  const written = Math.min(input - cached, (u.input_tokens_details && u.input_tokens_details.cache_write_tokens) || 0);
  const output = u.output_tokens || 0;
  const tokens = ((input - cached - written) * r.input + written * (r.write || r.input) + cached * r.cached + output * r.output) / 1e6;
  const search = (searchCalls || 0) * WEB_SEARCH_CALL_USD;
  return { total: tokens + search, tokens, search };
}

// OpenAI retirement dates (developers.openai.com/api/docs/deprecations,
// checked 2026-10-10). The research cron silently produced nothing after the
// deep-research models died on 2026-07-23 (BRO-123); a known date lets the
// script warn weeks ahead and refuse after the date instead.
const MODEL_SHUTDOWNS = {
  'o4-mini': '2026-10-23',
  'o3-mini': '2026-10-23',
  'o4-mini-deep-research': '2026-07-23',
  'o3-deep-research': '2026-07-23',
  // 2026-06-11 notice (checked 2026-11-11, BRO-7339). The owner email of 2026-11
  // read "5.5 / 5.4 mini / 5.4 nano / 5.5 pro", but the docs table lists these ids.
  'gpt-5': '2026-12-11',
  'gpt-5-mini': '2026-12-11',
  'gpt-5-nano': '2026-12-11',
  'gpt-5-pro': '2026-12-11',
  'o3': '2026-12-11',
  'o3-pro': '2026-12-11',
  // 2026-10-01 notice.
  'gpt-5.4-nano': '2027-04-01',
  'gpt-5.1': '2027-04-01',
  'gpt-5.3-codex': '2027-04-01',
  // No scoring use (city-hub-audit.js moved to AUDIT_OPENAI), so the any-announced-shutdown guard
  // fails any script that still names them.
  'gpt-4.1': '2027-01-14',
  'gpt-4.1-mini': '2027-01-14',
  // BRO-7341: every pin moved to gpt-5.6-luna (SCORING_OPENAI and COMPARATIVE_OPENAI
  // after rule-13 A/Bs), so the any-announced-shutdown guard now fails any script or
  // workflow that still names them.
  'gpt-4o': '2027-01-14',
  'gpt-4o-mini': '2027-01-14',
  // BRO-8052: video-proto/tts.js moved to gpt-realtime-2.1-mini; the guard now fails any caller still naming these.
  'gpt-4o-mini-tts': '2027-01-06',
  // BRO-7385: every Gemini 2.5 pin moved (SCORING_GEMINI BRO-7511, GEMINI_FLASH/GEMINI_PRO,
  // COMPARATIVE_GEMINI after its own rule-13 A/B), so these left ACCEPTED_SHUTDOWNS and
  // the guard now fails any script or workflow that still names them.
  // https://ai.google.dev/gemini-api/docs/deprecations (checked 2026-11-16).
  'gemini-2.5-flash': '2026-12-01',
  'gemini-2.5-pro': '2026-12-01',
};

// Models the repo knowingly still uses with an announced shutdown, each waiting on a
// migration that needs its own A/B. Kept apart from MODEL_SHUTDOWNS
// because that table feeds the any-announced-shutdown guard in research-cost.test.mjs;
// The OpenAI and provider retirement audits read both, so the countdown is still tracked.
// An entry may not ride through its date: tests/unit/research-cost.test.mjs fails once one
// is within ACCEPTED_SHUTDOWN_MIN_DAYS of shutdown (BRO-7385: gemini-2.5-flash sat here
// two days before its cutoff with a production caller still pinned).
const ACCEPTED_SHUTDOWN_MIN_DAYS = 14;
const ACCEPTED_SHUTDOWNS = {
};

/**
 * @param {string} model
 * @param {string} todayStr - YYYY-MM-DD
 * @param {number} [warnDays=30]
 * @returns {{status:'ok'|'warn'|'dead', shutdown:string|null, daysLeft:number|null}}
 */
function modelShutdownStatus(model, todayStr, warnDays = 30) {
  const alias = String(model || '').replace(/-\d{4}-\d{2}-\d{2}$|-\d{8}$/, '');
  const shutdown = MODEL_SHUTDOWNS[model] || MODEL_SHUTDOWNS[alias] || null;
  if (!shutdown) return { status: 'ok', shutdown: null, daysLeft: null };
  const daysLeft = Math.round((Date.parse(shutdown) - Date.parse(todayStr)) / 86400000);
  return { status: daysLeft <= 0 ? 'dead' : daysLeft <= warnDays ? 'warn' : 'ok', shutdown, daysLeft };
}

// BRO-9171: owner-approved money-research budget (about $45-75 a month, bake-off cost about $1.2 a show).
// 2027-01-01 (BRO-10487): gpt-6.2-sol runs cost $0.20 to $0.45 a show at real prices; the estimate sits above that.
const MONTHLY_RESEARCH_CAP_USD = 75;
const API_RUN_ESTIMATE_USD = 0.6;

/** Dollars to reserve for one show on a model: the largest runs seen (130K in, 6K out, 20 searches) plus 15%. */
function runEstimateUsd(model) {
  return +(researchCallCost({ input_tokens: 130000, output_tokens: 6000 }, model, 20).total * 1.15).toFixed(2);
}

/**
 * How many OpenAI API research runs fit in what is left of this month's cap. `spentThisMonth` is dollars already
 * spent on money research this calendar month; a run needs its estimate to fit under the cap, so the cap is never
 * crossed by an estimate-sized run.
 */
function apiRunsAllowed(spentThisMonth, { cap = MONTHLY_RESEARCH_CAP_USD, perRun = API_RUN_ESTIMATE_USD } = {}) {
  const left = cap - (Number(spentThisMonth) || 0);
  return left < perRun ? 0 : Math.floor(left / perRun);
}

module.exports = { MONTHLY_RESEARCH_CAP_USD, API_RUN_ESTIMATE_USD, runEstimateUsd, apiRunsAllowed, RATES, WEB_SEARCH_CALL_USD, oneShotCacheOptions, MODEL_SHUTDOWNS, ACCEPTED_SHUTDOWNS, ACCEPTED_SHUTDOWN_MIN_DAYS, ratesFor, perTokenUsd, countSearchCalls, researchCallCost, modelShutdownStatus };
