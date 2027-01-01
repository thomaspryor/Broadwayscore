#!/usr/bin/env node
/**
 * deep-research-commercial.js
 *
 * Uses an OpenAI reasoning model with web search (default gpt-6.2-sol) to
 * research Broadway show commercial/financial data. Outputs to
 * commercial-pending-review.json for auto-apply or human review.
 *
 * Lifecycle triggers: pre-opening, 6-month re-research, closing.
 * Max 3 research attempts per show within 30 days (unless --force); older attempts stop counting.
 *
 * Usage:
 *   node scripts/deep-research-commercial.js [options]
 *
 * Options:
 *   --shows=SLUG,SLUG    Specific shows to research
 *   --all-tbd            Research all TBD + uncovered open Broadway shows
 *   --max-shows=N        Max shows per run (default 10)
 *   --budget=N           Max spend in dollars (default 15)
 *   --model=MODEL        gpt-6.2-sol (default), gpt-5.6-sol, or gpt-5.4-mini (cheaper; weaker in the BRO-9171 bake-off)
 *   --gaps               open/upcoming shows missing capitalization or weekly cost (daily schedule)
 *   --dry-run            Preview without writing files
 *   --queue              Also consume data/commercial-research-queue.json
 *   --force              Reset attempt counter and re-research
 *   --time-budget-min=N  Wall-clock budget in minutes (0 = unlimited). The
 *                        per-show progress checkpoint means an early exit
 *                        loses nothing; unfinished targets re-enter next run.
 */

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
require('./lib/llm-usage-install'); // LLM spend meter: before any client is built (BRO-5043)
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const path = require('path');
const { normalizeSources } = require('./lib/commercial-sources');
const { producerPageStep } = require('./lib/producer-page-research-step');
const { createRunBudget } = require('./lib/run-budget');
const { monthToDateSpend, monthlyRunsLeft, readCostLog } = require('./money-research-budget');
const { MONTHLY_RESEARCH_CAP_USD } = require('./lib/research-cost');
const { isCommercialScope, DESIGNATION_CRITERIA } = require('./lib/commercial-scope');
const { missingFigureTargets, GAP_RECHECK_DAYS, researchAttemptsExhausted, nextResearchAttempts, skipCompletedThisBatch, markCompletedThisBatch } = require('./lib/commercial-gap-targets');
const nowIso = () => new Date().toISOString();
const { liveRests, completedRest, resting, parseSweepProgress, writeSweepJson } = require('./lib/commercial-sweep-rest');
const { researchGapGemini, mergeSecondResearcher, needsSecondResearcher } = require('./lib/commercial-gemini-gap-research');
const { filterUncoveredClosedShows, COMMERCIAL_RESEARCH_FLOOR, staleClosuresNeedingResearch } = require('./lib/commercial-queue');
const { holdForBackfill, carryHumanReviewHold, withoutRecoupmentClaim, markSelfReferenced } = require('./lib/commercial-apply-gate');
const { rejectedClaimSource: rejectedClaimSourceIn, rejectedClaimEvidence, designationOnlyClaim } = require('./lib/commercial-claim-triage');
const { refuseClearedField } = require('./lib/cleared-field-guard');
const { loadCommercial, saveCommercial } = require('./lib/commercial-write-guard');
const { buildShowKeyIndex, resolveCommercialSlug } = require('./lib/commercial-slug-key');
const { pushWithRetry } = require('./lib/push-with-retry.js');
const { isLifecycleTrigger, completeLifecycle } = require('./lib/commercial-lifecycle');
const { researchLifecycle, lifecyclePendingRow } = require('./lib/commercial-lifecycle-research');

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------
const DATA_DIR = path.join(__dirname, '..', 'data');
const SHOWS_PATH = path.join(DATA_DIR, 'shows.json');
const COMMERCIAL_PATH = path.join(DATA_DIR, 'commercial.json');
const GROSSES_PATH = path.join(DATA_DIR, 'grosses.json');
const PENDING_PATH = path.join(DATA_DIR, 'commercial-pending-review.json');
const ARCHIVE_PATH = path.join(DATA_DIR, 'commercial-pending-archive.json');
let rejectionArchive = null;
// Claims a person already rejected (sweep --reject) must not be re-filed by
// the next --all-tbd pass from the same source.
function rejectedClaimSource(slug, recoupedSource) {
  if (rejectionArchive === null) {
    try { rejectionArchive = JSON.parse(fs.readFileSync(ARCHIVE_PATH, 'utf8')); } catch { rejectionArchive = { shows: {} }; }
  }
  return rejectedClaimSourceIn(rejectionArchive, slug, recoupedSource);
}
function rejectedEvidence(slug, entry) {
  rejectedClaimSource(slug, null); // loads the archive once
  return rejectedClaimEvidence(rejectionArchive, slug, entry);
}
const COST_LOG_PATH = path.join(DATA_DIR, 'deep-research-cost-log.json');
const PROGRESS_PATH = path.join(DATA_DIR, 'deep-research-progress.json');
const GAP_TRIES_PATH = path.join(DATA_DIR, 'commercial-gap-tries.json'); // --gaps try times (BRO-9171)
const SPEND_PATH = path.join(DATA_DIR, 'commercial-research-spend.json');
const QUEUE_PATH = path.join(DATA_DIR, 'commercial-research-queue.json');

// ---------------------------------------------------------------------------
// CLI Arguments
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);
const flags = {};
for (const arg of args) {
  if (arg.startsWith('--')) {
    const [key, val] = arg.slice(2).split('=');
    flags[key] = val || true;
  }
}

// --out=FILE (BRO-4990): sandbox run. Calls the API exactly like a live run
// but writes every result (with its cost) to FILE only; pending review,
// commercial.json, progress, spend and cost logs are left untouched. Used
// for blind accuracy tests against shows whose outcome is already known.
const OUT_PATH = typeof flags['out'] === 'string' ? path.resolve(flags['out']) : null;
const DRY_RUN = flags['dry-run'] === true || !!OUT_PATH;
const SHOW_LIST = flags['shows'] ? flags['shows'].split(',') : null;
const ALL_TBD = flags['all-tbd'] === true;
// --gaps (BRO-9171): running/upcoming shows missing capitalization or weekly cost (lib/commercial-gap-targets.js).
const GAPS = flags['gaps'] === true;
const MAX_SHOWS = parseInt(flags['max-shows']) || 10;
const BUDGET = parseFloat(flags['budget']) || 15;
const FORCE = flags['force'] === true;
const USE_QUEUE = flags['queue'] === true;
// --hold-for-review (BRO-4990): treat every target like a backfill row, held
// in pending review with commercial.json untouched, even when the show
// already has a commercial.json record (e.g. a closed show stuck at TBD).
const HOLD_ALL = flags['hold-for-review'] === true;
const WEEKLY_SPEND_CAP = 50; // dollars (upgraded for deep research models)
const MAX_RESEARCH_ATTEMPTS = 3;
const TIME_BUDGET_MIN = parseFloat(flags['time-budget-min']) > 0 ? parseFloat(flags['time-budget-min']) : 0;
const timeBudget = createRunBudget(TIME_BUDGET_MIN);
// A deep-research background job typically polls 5-10 min; don't start a show
// we can't reasonably finish inside the budget.
const MIN_REMAINING_MS_TO_START = 10 * 60_000;

// Model mapping: CLI shorthand -> actual API model name
// BRO-7339: the o3 / o4-mini / *-deep-research aliases are gone (all shut down or
// shutting down 2026-12-11); any other --model value passes through unchanged.
const { DEEP_RESEARCH_OPENAI_PRO } = require('./lib/models');
const MODEL_MAP = {
  'pro': DEEP_RESEARCH_OPENAI_PRO,
};
// The ONE default model: workflows omit --model so a model retirement is a
// one-line change here (BRO-4990). o4-mini-deep and o3-deep were shut down
// 2026-07-23, o4-mini 2026-10-23, o3 goes 2026-12-11 (see MODEL_SHUTDOWNS).
// BRO-9171 bake-off (Dec 2026, 5 shows scored against source pages): gpt-5.6-sol found 24 verified new
// facts with 0 errors at ~$1.2/show; the monthly cap (money-research-budget.js) bounds the spend.
// BRO-10487 (2027-01-01, 11 shows): gpt-6.2-sol matched it on every capitalization and recoupment answer at
// about a third of the cost, and with the weekly-cost search step below it found every weekly cost gpt-5.6-sol did.
const DEFAULT_MODEL = 'gpt-6.2-sol';
const MODEL_INPUT = flags['model'] || DEFAULT_MODEL;
const MODEL = MODEL_MAP[MODEL_INPUT] || MODEL_INPUT;
const IS_DEEP_RESEARCH = MODEL.includes('deep-research');

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------
const OPENAI_KEY = process.env.OPENAI_API_KEY;

// ---------------------------------------------------------------------------
// Guardian module
// ---------------------------------------------------------------------------
let guardian;
try {
  guardian = require('./lib/deep-research-guardian');
} catch (e) {
  // Guardian not available — allow all changes
}

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------
function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Plausibility checks for commercial data.
 */
function checkPlausibility(data, grossesData) {
  const issues = [];
  if (data.capitalization != null) {
    if (data.capitalization < 500000 || data.capitalization > 100000000) {
      issues.push(`Capitalization $${(data.capitalization / 1e6).toFixed(1)}M outside plausible range ($0.5M-$100M)`);
    }
  }
  if (data.weeklyRunningCost != null) {
    if (data.weeklyRunningCost < 100000 || data.weeklyRunningCost > 5000000) {
      issues.push(`Weekly running cost $${(data.weeklyRunningCost / 1000).toFixed(0)}K outside plausible range ($100K-$5M)`);
    }
  }
  if (data.recouped && data.capitalization && grossesData) {
    const allTimeGross = grossesData.allTime?.gross || 0;
    if (allTimeGross > 0 && data.capitalization > allTimeGross * 0.6) {
      issues.push(`Capitalization > 60% of all-time gross for recouped show`);
    }
  }
  return issues.length > 0
    ? { plausible: false, reason: issues.join('; ') }
    : { plausible: true };
}

// ---------------------------------------------------------------------------
// Initialize metadata for existing commercial entries (idempotent)
// ---------------------------------------------------------------------------
function initializeMetadata(skipSlugs = new Set()) {
  let commercial;
  try {
    commercial = loadCommercial();
  } catch (e) {
    return; // No commercial.json yet
  }
  const shows = commercial.shows || {};
  let changed = false;
  for (const [slug, entry] of Object.entries(shows)) {
    if (skipSlugs.has(slug)) continue;
    if (entry.researchAttempts === undefined) {
      entry.researchAttempts = 0;
      changed = true;
    }
    if (entry.lastResearchedAt === undefined) {
      entry.lastResearchedAt = null;
      changed = true;
    }
    if (entry.researchTrigger === undefined) {
      entry.researchTrigger = null;
      changed = true;
    }
  }
  if (changed && !DRY_RUN) {
    saveCommercial(commercial);
    console.log('Initialized research metadata for existing commercial entries');
  }
}

// ---------------------------------------------------------------------------
// OpenAI Responses API with web search + Deep Research background polling
// ---------------------------------------------------------------------------

// Cost from the response's usage fields + web search call fees (BRO-4990).
const { researchCallCost, countSearchCalls, modelShutdownStatus } = require('./lib/research-cost');
const { isSelfUrl, findSelfReferences } = require('./lib/commercial-self-cite');

/**
 * Poll a background response until completed or timeout.
 * Returns the completed response object.
 */
async function pollForCompletion(responseId, maxWaitMs = 1800000) {
  const pollInterval = 15000; // 15 seconds
  const startTime = Date.now();

  while (Date.now() - startTime < maxWaitMs) {
    await sleep(pollInterval);

    const resp = await fetch(`https://api.openai.com/v1/responses/${responseId}`, {
      headers: { 'Authorization': `Bearer ${OPENAI_KEY}` },
      signal: AbortSignal.timeout(30000),
    });

    if (!resp.ok) {
      const err = await resp.text();
      throw new Error(`OpenAI poll ${resp.status}: ${err.slice(0, 300)}`);
    }

    const result = await resp.json();
    const elapsed = Math.round((Date.now() - startTime) / 1000);

    if (result.status === 'completed') {
      console.log(`    Completed after ${elapsed}s`);
      return result;
    } else if (result.status === 'failed' || result.status === 'cancelled') {
      throw new Error(`Deep research ${result.status} after ${elapsed}s`);
    }
    // Still in_progress or queued — keep polling
    process.stdout.write(`    Polling... ${elapsed}s\r`);
  }

  // Timeout — return null (don't throw, don't count as attempt)
  const elapsed = Math.round((Date.now() - startTime) / 1000);
  console.log(`    Poll timeout after ${elapsed}s — will NOT count as research attempt`);
  return null;
}

async function researchShowWithOpenAI(show, model, maxPollMs = 1800000) {
  if (!OPENAI_KEY) {
    throw new Error('OPENAI_API_KEY required');
  }

  const title = show.title;
  const venue = show.venue || '';
  const openingDate = show.openingDate || '';
  const status = show.status || '';
  const type = show.type || 'musical';

  const prompt = `Find financial data for the Broadway ${type} "${title}"${venue ? ` at ${venue}` : ''}${openingDate ? ` (opened ${openingDate})` : ''}${show.closingDate ? ` (closed ${show.closingDate})` : ''}. Status: ${status}.

## IMPORTANT: Be efficient. Stop searching once you have what you need. Use at most 40 web searches total. If you haven't found data after 30 searches, conclude with what you have — the data probably isn't public.

## Target data (look for all three: having one does not mean stop)
1. **Capitalization / production budget** (most important)
2. **Weekly running cost / weekly nut / weekly break-even**
3. **Recoupment status** (did it recoup? when?)

## Where to search
Try these in order. Move to the next source only if the previous didn't have what you need:

1. **NYC tax credits** — check https://www.investmentbroadway.com/post/so-who-received-the-new-york-city-musical-and-theatrical-production-tax-credit for the show or its production company. The 25% credit ÷ 0.25 = production costs.
2. **Reddit** — search site:reddit.com/r/Broadway "${title}" capitalization OR budget OR "weekly nut"
3. **BroadwayWorld forums** — search site:forum.broadwayworld.com "${title}" capitalization OR budget
4. **SEC EDGAR** — search site:sec.gov "${title}" for Form D filings. A Form D usually names a company, not the show (an LLC such as "Make Way Broadway LLC" for Wanted): find the producing company from an Equity audition notice, a producer announcement, or the legal pages of the show's official website (terms of use, privacy or cookie notice, contest rules, the copyright line in the footer), search EDGAR full-text search (efts.sec.gov) and Form D listing sites such as equityfiling.com for that name and for the lead producers' and general manager's names (cite the sec.gov filing itself as the figure's source: a listing site only helps find it), and list that page in sources too (the filing only counts once a cited page names the company with the show). Code names are common: Celebrity Autobiography filed as "Can't Make This Stuff Up LLC", It's a Wonderful Life as "Million Dollar Hot Dog LLC", The Heart as "Mend The Living LLC"
5. **Trade press** — "${title}" broadway capitalization OR budget OR recouped
6. **Trade press, weekly cost** — "${title}" broadway "per week to run" OR "a week to run" OR "weekly running costs" OR "weekly nut" OR "break even" OR "breakeven". Columnists (New York Post, Broadway Journal, Variety, The New York Times) often report what a show costs a week even when the producers never say. Then search site:reddit.com/r/Broadway "grosses analysis" "${title}" "weekly operating cost": those weekly posts print an estimated weekly operating cost for each show. Do not conclude that there is no weekly cost before you have run both searches. A figure a news outlet or a filing reports beats one of these estimates, even an older one; between two reported figures, give the most recent.
7. ${producerPageStep(title)}

## Rules
- Only report verified data. Null for anything you can't confirm.
- A weekly cost a trade outlet reports on insiders' or budget-savvy sources' word ("costs at least $1 million per week to run, insiders say") counts: report it with costMethodology "industry-estimate", and put the outlet, its date and the exact sentence in the source. Say "at least" or "about" when the outlet does.
- ${venue && /samuel j\. friedman|helen hayes|todd haimes|vivian beaumont/i.test(venue) ? 'This venue is a nonprofit theater — use "Nonprofit" designation.' : ''}
- If this is a revival, only report data about THIS production, not prior ones.
- Never use or cite broadwayscorecard.com: it publishes this same dataset, so citing it is circular.
- Capitalization in dollars (15000000 not 15). Weekly costs in dollars (650000 not 650).

## ${DESIGNATION_CRITERIA}

## Output format
Write a BRIEF summary (3-5 sentences max) of what you found, then a JSON block:

\`\`\`json
{
  "capitalization": <number in dollars or null>,
  "capitalizationSource": "<Outlet (Mon D, YYYY): short quote of the figure. URL. Put the publication date of the article the figure comes from first; the monthly money email only counts a figure as new by that date>",
  "weeklyRunningCost": <number in dollars or null>,
  "weeklyRunningCostSource": "<Outlet (Mon D, YYYY): the exact sentence with the figure. URL. Or null>",
  "costMethodology": "<sec-filing|trade-reported|industry-estimate|null>",
  "recouped": <true|false|null>,
  "recoupedDate": "<YYYY-MM or null>",
  "recoupedSource": "<source description or null>",
  "estimatedRecoupmentPct": <[low, high] or null>,
  "designation": "<designation>",
  "notes": "<brief summary>",
  "confidence": "<high|medium|low>",
  "sources": [{"type": "<sec|trade|reddit|manual>", "url": "<url>", "date": "<YYYY-MM-DD or null>"}]
}
\`\`\``;

  const isDeep = model.includes('deep-research');

  const body = {
    model,
    input: prompt,
    // Includes reasoning tokens. At 16k, gpt-5.4-mini at high effort ran out
    // mid-answer (status "incomplete", no JSON) after spending ~$0.32 on
    // searches (BRO-4990 blind test); the extra headroom costs at most ~$0.07.
    max_output_tokens: 32000,
  };

  if (isDeep) {
    // Deep Research models use web_search tool and background mode
    body.tools = [{ type: 'web_search' }];
    body.background = true;
  } else {
    // Standard models use web_search_preview
    body.tools = [{ type: 'web_search_preview', search_context_size: 'low' }];
    body.reasoning = { effort: 'high' };
  }

  const resp = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${OPENAI_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(isDeep ? 60000 : 300000), // 60s for deep research initial, 5min for standard
  });

  if (!resp.ok) {
    const err = await resp.text();
    throw new Error(`OpenAI API ${resp.status}: ${err.slice(0, 300)}`);
  }

  let result = await resp.json();

  // For background/deep research, poll until completion
  if (isDeep && result.status !== 'completed') {
    console.log(`    Background research started (ID: ${result.id})`);
    result = await pollForCompletion(result.id, maxPollMs);
    if (!result) {
      // Timeout — return special status so caller knows not to count this attempt
      return { analysis: null, usage: {}, cost: 0, searchCount: 0, status: 'timeout' };
    }
  }

  const usage = result.usage || {};

  // Extract text output
  let outputText = '';
  for (const item of result.output || []) {
    if (item.type === 'message') {
      for (const c of item.content || []) {
        if (c.type === 'output_text') {
          outputText += c.text;
        }
      }
    }
  }

  // Count web searches performed; each one is billed on top of tokens.
  const searchCount = countSearchCalls(result.output);
  const cost = researchCallCost(usage, model, searchCount).total;

  // Parse JSON from output — try direct parse first, then extract from markdown
  let analysis = null;
  try {
    const trimmed = outputText.trim();
    // Strip markdown fences if present
    const stripped = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    analysis = JSON.parse(stripped);
  } catch (e) {
    // Fallback: find balanced JSON object using brace counting
    try {
      const start = outputText.indexOf('{');
      if (start >= 0) {
        let depth = 0;
        let end = -1;
        for (let i = start; i < outputText.length; i++) {
          if (outputText[i] === '{') depth++;
          else if (outputText[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
        }
        if (end > start) {
          analysis = JSON.parse(outputText.slice(start, end + 1));
        }
      }
    } catch (e2) {
      console.warn(`    Failed to parse JSON output: ${e2.message}`);
    }
  }

  return { analysis, usage, cost, searchCount, status: result.status, selfRefs: findSelfReferences(result.output) };
}

/**
 * --out mode: checkpoint one show's result into OUT_PATH (no-op otherwise).
 * Rewritten after every show so a crash loses at most the call in flight.
 */
function writeOutResult(slug, record) {
  if (!OUT_PATH) return;
  let out = { model: MODEL, startedAt: new Date().toISOString(), shows: {} };
  try { out = JSON.parse(fs.readFileSync(OUT_PATH, 'utf8')); } catch (e) { /* first write */ }
  out.shows[slug] = { ...record, researchedAt: new Date().toISOString() };
  out.updatedAt = new Date().toISOString();
  fs.writeFileSync(OUT_PATH, JSON.stringify(out, null, 2) + '\n');
}

// ---------------------------------------------------------------------------
// Spend tracking
// ---------------------------------------------------------------------------
function getWeeklySpend() {
  try {
    const data = JSON.parse(fs.readFileSync(SPEND_PATH, 'utf8'));
    const weekStart = getWeekStart();
    if (data.weekStart === weekStart) {
      return data.totalSpend || 0;
    }
  } catch (e) {
    // No spend file
  }
  return 0;
}

function recordSpend(amount) {
  const weekStart = getWeekStart();
  let data;
  try {
    data = JSON.parse(fs.readFileSync(SPEND_PATH, 'utf8'));
    if (data.weekStart !== weekStart) {
      data = { weekStart, totalSpend: 0, queries: 0 };
    }
  } catch (e) {
    data = { weekStart, totalSpend: 0, queries: 0 };
  }
  data.totalSpend += amount;
  data.queries += 1;
  data.lastUpdated = new Date().toISOString();
  if (!DRY_RUN) {
    fs.writeFileSync(SPEND_PATH, JSON.stringify(data, null, 2) + '\n');
  }
  return data.totalSpend;
}

function getWeekStart() {
  const now = new Date();
  const day = now.getDay(); // 0=Sunday
  const start = new Date(now);
  start.setDate(now.getDate() - day);
  return start.toISOString().split('T')[0];
}

// ---------------------------------------------------------------------------
// 6-month re-research eligibility
// ---------------------------------------------------------------------------
function isSixMonthEligible(entry) {
  if (!entry || !entry.lastResearchedAt) return false;
  if (researchAttemptsExhausted(entry, nowIso(), MAX_RESEARCH_ATTEMPTS)) return false;
  if (entry.designation && entry.designation !== 'TBD') return false;

  const lastResearched = new Date(entry.lastResearchedAt);
  const sixMonthsAgo = new Date();
  sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);
  return lastResearched < sixMonthsAgo;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  console.log(`\n=== Deep Research Commercial ===`);
  console.log(`Model: ${MODEL} (${IS_DEEP_RESEARCH ? 'deep research' : 'standard'})`);
  console.log(`Budget: $${BUDGET} (weekly cap: $${WEEKLY_SPEND_CAP})`);
  console.log(`Max shows: ${MAX_SHOWS}`);
  console.log(`Mode: ${DRY_RUN ? 'DRY RUN' : 'LIVE'}${FORCE ? ' [FORCE]' : ''}\n`);

  if (!OPENAI_KEY) {
    console.error('ERROR: OPENAI_API_KEY is required');
    process.exit(1);
  }

  // BRO-4990: fail loudly on a retired model instead of logging 0 results.
  const shutdown = modelShutdownStatus(MODEL, new Date().toISOString().slice(0, 10));
  if (shutdown.status === 'dead') {
    console.error(`ERROR: OpenAI shut down ${MODEL} on ${shutdown.shutdown}. Pick a live --model (see scripts/lib/research-cost.js MODEL_SHUTDOWNS).`);
    process.exit(1);
  }
  if (shutdown.status === 'warn') {
    const msg = `${MODEL} shuts down ${shutdown.shutdown} (${shutdown.daysLeft} days). Switch the research model before then.`;
    console.warn(`::warning::${msg}`);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n> ⚠️ ${msg}\n`);
  }

  // Step 1: Initialize metadata for existing entries (idempotent)
  let initialQueue = {};
  try { initialQueue = JSON.parse(fs.readFileSync(QUEUE_PATH, 'utf8')); } catch { /* no queue */ }
  initializeMetadata(new Set(Object.entries(initialQueue.triggers || {}).filter(([, t]) => isLifecycleTrigger(t)).map(([slug]) => slug)));

  // Load data fresh
  const showsData = JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8'));
  const allShows = showsData.shows || [];
  let grossesShows = {};
  try {
    const grossesRaw = JSON.parse(fs.readFileSync(GROSSES_PATH, 'utf8'));
    grossesShows = grossesRaw.shows || {};
  } catch (e) {
    console.warn('Could not load grosses.json — plausibility cross-checks will be skipped');
  }

  // Build show lookup (by both slug and id)
  const showBySlug = {};
  for (const s of allShows) {
    if (s && typeof s === 'object') {
      if (s.slug) showBySlug[s.slug] = s;
      if (s.id && s.id !== s.slug) showBySlug[s.id] = s;
    }
  }

  // Check weekly spend cap
  const currentWeeklySpend = getWeeklySpend();
  if (currentWeeklySpend >= WEEKLY_SPEND_CAP) {
    console.log(`Weekly spend cap reached ($${currentWeeklySpend.toFixed(2)} >= $${WEEKLY_SPEND_CAP}). Exiting.`);
    process.exit(0);
  }
  // BRO-9171: owner-approved monthly money-research cap (research-cost.js MONTHLY_RESEARCH_CAP_USD), read from the
  // cost log so it holds across the weekly, Friday and on-demand callers.
  const monthCostLog = readCostLog(COST_LOG_PATH);
  const monthStartSpend = monthToDateSpend(monthCostLog, new Date().toISOString());
  if (monthlyRunsLeft(monthCostLog, new Date().toISOString(), 0, MODEL) === 0) {
    console.log(`Monthly money-research cap reached ($${monthStartSpend.toFixed(2)} of $${MONTHLY_RESEARCH_CAP_USD}). Exiting.`);
    process.exit(0);
  }

  // Load commercial data for attempt tracking
  let commercial;
  try {
    commercial = loadCommercial();
  } catch (e) {
    commercial = { shows: {} };
  }
  const commShows = commercial.shows || {};
  // The 48h batch and a 30-day rest have separate clocks. Only a finished
  // last attempt can leave a rest, never an invoice or pending row alone.
  let progress;
  try {
    progress = parseSweepProgress(fs.readFileSync(PROGRESS_PATH, 'utf8'));
  } catch (e) {
    // A missing checkpoint means a fresh run. Refuse a damaged checkpoint
    // before clearing the queue or paying for work it may already record.
    // --out is independent of the shared batch and never updates its state.
    if (!OUT_PATH && e.code !== 'ENOENT') throw e;
    progress = { completed: [], startedAt: new Date().toISOString() };
  }
  const rests = liveRests(progress, nowIso());
  // Keep the validated 30-day receipts even when the 48-hour batch resets.
  progress.backlogRests = rests;

  // Determine which shows to research
  let targetSlugs = [];
  let queuedSlugs = [];
  let sixMonthSlugs = [];
  // BRO-4623: every target is canonicalized to the show SLUG before it
  // becomes a pending key, analysis.slug or a commercial.json key. The queue
  // holds show IDs (sweep-pending-commercial.js re-queues pending keys, e.g.
  // paranormal-activity-2026), and this script used to copy them verbatim
  // into analysis.slug and commercial.shows[<id>] = {designation:'TBD'},
  // which the apply steps then published as ID-keyed duplicates.
  const showKeyIndex = buildShowKeyIndex(allShows);
  const toSlug = (t) => resolveCommercialSlug(t, null, showKeyIndex).slug;
  const queuedTriggers = {};
  // BRO-4990 backfill: closed shows (opened since the 2020 floor, any run
  // length) with no commercial.json record. However they get targeted (weekly
  // sweep, --shows dispatch), their research goes to pending review ONLY,
  // flagged requiresHumanReview: no TBD stub in commercial.json and no bulk
  // auto-apply (owner plan 2026-10-10: no commercial.json writes alongside
  // BRO-4989, launch freeze on /biz). Attempts are counted on the pending row.
  const backfillSlugSet = new Set(
    filterUncoveredClosedShows(allShows, commercial, new Date().toISOString().slice(0, 10)).map(toSlug)
  );
  let pendingAtStart = {};
  try { pendingAtStart = JSON.parse(fs.readFileSync(PENDING_PATH, 'utf8')).shows || {}; } catch { /* none yet */ }

  // Consume queue file if requested (highest priority)
  if (USE_QUEUE) {
    try {
      const queue = JSON.parse(fs.readFileSync(QUEUE_PATH, 'utf8'));
      // Capture triggers now: the queue file is cleared below, so the old
      // per-target re-read always fell back to 'queued'.
      for (const [k, v] of Object.entries(queue.triggers || {})) queuedTriggers[toSlug(k)] = v;
      queuedSlugs = [...new Set((queue.shows || []).map(toSlug))].filter(slug => {
        const entry = commShows[slug];
        if (!isLifecycleTrigger(queuedTriggers[slug]) && !FORCE && entry && researchAttemptsExhausted(entry, nowIso(), MAX_RESEARCH_ATTEMPTS)) {
          console.log(`  Skipping queued ${slug} — max attempts (${entry.researchAttempts}) reached`);
          return false;
        }
        return true;
      });
      if (queuedSlugs.length > 0) {
        console.log(`Queue: ${queuedSlugs.length} shows`);
      }
      // Clear queue
      if (!DRY_RUN) {
        fs.writeFileSync(QUEUE_PATH, JSON.stringify({ ...queue, shows: (queue.shows || []).filter(s => isLifecycleTrigger(queue.triggers?.[s])), updatedAt: new Date().toISOString() }, null, 2) + '\n');
      }
    } catch (e) {
      // No queue file
    }
  }

  // Gap targets are re-researched every GAP_RECHECK_DAYS while a figure is still missing, so the 3-attempt
  // give-up cap does not apply to them (it had stopped 11 of 11 running shows after cheaper-model tries,
  // run 49307914677). With --shows, --gaps lifts the cap only for named shows that are gap targets.
  let gapTries = {};
  try { gapTries = JSON.parse(fs.readFileSync(GAP_TRIES_PATH, 'utf8')).tries || {}; } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const gapSlugSet = new Set(GAPS ? missingFigureTargets(allShows, commShows, pendingAtStart, new Date().toISOString(), GAP_RECHECK_DAYS, gapTries).map(g => g.slug) : []);
  // Shows named in --shows skip the attempt cap below (a deliberate ask, never a sweep).
  const namedSlugSet = new Set(SHOW_LIST ? SHOW_LIST.map(s => toSlug(s.trim())) : []);
  if (SHOW_LIST) {
    targetSlugs = [...new Set(SHOW_LIST.map(s => toSlug(s.trim())))];
  } else if (GAPS) {
    console.log(`Missing figures (open/upcoming, no capitalization or weekly cost, not researched in 14 days): ${gapSlugSet.size} shows`);
    targetSlugs = [...new Set([...queuedSlugs, ...gapSlugSet])];
  } else if (ALL_TBD) {
    // Shows with TBD designation (Broadway only, not maxed out)
    const tbdSlugs = Object.entries(commShows)
      .filter(([slug, v]) => {
        if (!v || v.designation !== 'TBD') return false;
        if (!FORCE && researchAttemptsExhausted(v, nowIso(), MAX_RESEARCH_ATTEMPTS)) return false;
        return isCommercialScope(showBySlug[slug]);
      })
      .map(([k]) => k);

    // Open Broadway shows without any commercial data
    const uncoveredOpenSlugs = allShows
      .filter(s => s && s.status && ['open', 'previews'].includes(s.status)
        && isCommercialScope(s)
        && !commShows[s.slug])
      .map(s => s.slug);
    // BRO-4990 self-healing sweep: closed shows that no event trigger ever
    // queued. One research pass each; a show already in pending review waits
    // for a human instead of being re-researched every Saturday.
    const uncoveredClosedSlugs = [...backfillSlugSet].filter(slug => !pendingAtStart[slug]);
    if (uncoveredClosedSlugs.length > 0) {
      console.log(`Uncovered closed shows (since ${COMMERCIAL_RESEARCH_FLOOR}, all runs): ${uncoveredClosedSlugs.length}`);
    }
    const uncoveredSlugs = [...new Set([...uncoveredOpenSlugs, ...uncoveredClosedSlugs])];

    // 6-month eligible shows (TBD, Broadway only, researched 6+ months ago, still open)
    sixMonthSlugs = Object.entries(commShows)
      .filter(([slug, entry]) => {
        const show = showBySlug[slug];
        if (!show || show.status !== 'open') return false;
        if (!isCommercialScope(show)) return false;
        return isSixMonthEligible(entry);
      })
      .map(([k]) => k);

    if (sixMonthSlugs.length > 0) {
      console.log(`6-month re-research eligible: ${sixMonthSlugs.length} shows`);
    }

    // Tier 3 boost — recoupment window. Shows that opened 56-182 days ago
    // (the 8-26 week recoupment window for most plays/musicals) get
    // prioritized ahead of the shuffled tail. Hamilton + Giant both recouped
    // at week 10 — well inside this window. Closes the gap where deep-research
    // never gets to the shows whose recoupment news is most newsletter-worthy.
    // Skips shows already covered by queue / six-month tiers.
    const now = Date.now();
    const daysSinceOpened = (show) => {
      const dateStr = show?.openingDate || show?.previewsStartDate;
      if (!dateStr) return null;
      const t = new Date(dateStr).getTime();
      if (Number.isNaN(t)) return null;
      return (now - t) / 86_400_000;
    };
    const recoupWindowSlugs = tbdSlugs.filter(slug => {
      const show = showBySlug[slug];
      if (!show) return false;
      const d = daysSinceOpened(show);
      if (d === null) return false;
      return d >= 56 && d <= 182;
    });
    if (recoupWindowSlugs.length > 0) {
      console.log(`Recoupment-window boost: ${recoupWindowSlugs.length} shows (opened 8-26 weeks ago)`);
    }

    // BRO-3490: closed shows the stale-closure classifier is stuck on until
    // deep research has tried them once.
    // Limited to tbdSlugs (attempt cap, scope) and to shows not already
    // waiting in pending review, same rule as the backfill tier.
    const neverResearchedSlugs = staleClosuresNeedingResearch(allShows, commShows)
      .filter(slug => tbdSlugs.includes(slug) && !pendingAtStart[slug]);
    if (neverResearchedSlugs.length > 0) {
      console.log(`Closed, never researched (stale-closure backlog): ${neverResearchedSlugs.length} shows`);
    }

    // Priority order: queued > closed never-researched > 6-month re-research >
    // recoupment-window boost > remaining TBDs (shuffled). Skip rules respect
    // explicit --shows.
    const remaining = [...new Set([...tbdSlugs, ...uncoveredSlugs])];
    targetSlugs = [
      ...queuedSlugs,
      ...neverResearchedSlugs.filter(s => !queuedSlugs.includes(s)),
      ...sixMonthSlugs.filter(s => !queuedSlugs.includes(s)),
      ...recoupWindowSlugs.filter(s => !queuedSlugs.includes(s) && !sixMonthSlugs.includes(s)),
      ...shuffle(remaining.filter(s =>
        !queuedSlugs.includes(s) &&
        !sixMonthSlugs.includes(s) &&
        !recoupWindowSlugs.includes(s)
      )),
    ];
    // Deduplicate
    targetSlugs = [...new Set(targetSlugs)];
  } else if (queuedSlugs.length > 0) {
    // Queue-only mode (no --all-tbd, no --shows)
    targetSlugs = queuedSlugs;
  }

  // Every tier (queue, --shows, TBD keys, uncovered, 6-month) ends up keyed
  // by slug, whatever form its source used (BRO-4623).
  targetSlugs = [...new Set(targetSlugs.map(toSlug))];

  // Canonical scope gate — covers ALL selection tiers including the queue
  // file and --shows. The queue writers filtered on `market` for months
  // ('broadway' = NYC city, so every Off-Broadway show passed) and 25+ OB
  // shows leaked into commercial.json (2026-07-14). --shows + --force
  // deliberately bypasses for one-off manual research.
  targetSlugs = targetSlugs.filter(slug => {
    if (isLifecycleTrigger(queuedTriggers[slug]) && !process.env.GEMINI_API_KEY) {
      console.warn(`  ${slug}: lifecycle research deferred; GEMINI_API_KEY is required (queue retained)`);
      return false;
    }
    const show = showBySlug[slug];
    if (isCommercialScope(show)) return true;
    const why = show ? show.category : 'not in shows.json';
    if (FORCE && SHOW_LIST && SHOW_LIST.map(toSlug).includes(slug)) {
      console.log(`  ⚠ ${slug} out of commercial scope (${why}) — researching anyway (--shows + --force)`);
      return true;
    }
    console.log(`  Skipping ${slug} — out of commercial scope (${why})`);
    return false;
  });

  // Do not spend a slot on a completed third try whose private push failed.
  // Never use this fallback for a named, manual, lifecycle or gap request.
  const backlog = slug => process.env.GITHUB_EVENT_NAME === 'schedule'
    && ALL_TBD && !GAPS && !SHOW_LIST && !FORCE && !HOLD_ALL && !OUT_PATH
    && !queuedSlugs.includes(slug) && !sixMonthSlugs.includes(slug) && !backfillSlugSet.has(slug);
  if (rests.length) {
    targetSlugs = targetSlugs.filter(slug => !backlog(slug)
      || !resting(showBySlug[slug], commShows[slug], rests, monthCostLog, nowIso()));
  }

  // Limit to max shows. Queued shows cut by the limit go back on the queue (it was cleared above), so a small
  // daily run (--gaps --queue --max-shows=1) does not drop the rest of a queue burst.
  // Shows finished earlier in this 48h batch are skipped in the loop below; drop them first in --gaps mode so
  // they do not take the run's only slot (same expiry rule as the progress load below).
  if (GAPS && !OUT_PATH) {
    const anchor = progress.startedAt || progress.lastRunAt;
    if (anchor && Date.now() - new Date(anchor).getTime() <= 48 * 3_600_000 && Array.isArray(progress.completed)) {
      targetSlugs = targetSlugs.filter(s => isLifecycleTrigger(queuedTriggers[s]) || !skipCompletedThisBatch(s, progress, { named: namedSlugSet.has(s), force: FORCE }));
    }
  }
  const cutQueued = targetSlugs.slice(MAX_SHOWS).filter(s => queuedSlugs.includes(s));
  targetSlugs = targetSlugs.slice(0, MAX_SHOWS);
  if (cutQueued.length && !DRY_RUN) {
    try {
      const q = JSON.parse(fs.readFileSync(QUEUE_PATH, 'utf8'));
      q.shows = [...new Set([...(q.shows || []), ...cutQueued])];
      q.triggers = { ...(q.triggers || {}), ...Object.fromEntries(cutQueued.filter(s => queuedTriggers[s]).map(s => [s, queuedTriggers[s]])) };
      fs.writeFileSync(QUEUE_PATH, JSON.stringify(q, null, 2) + '\n');
      console.log(`Re-queued ${cutQueued.length} show(s) past --max-shows: ${cutQueued.join(', ')}`);
    } catch (e) {
      console.warn(`Could not re-queue ${cutQueued.join(', ')}: ${e.message}`);
    }
  }

  if (targetSlugs.length === 0) {
    console.log('No shows to research. Exiting.');
    process.exit(0);
  }

  console.log(`Researching ${targetSlugs.length} shows: ${targetSlugs.join(', ')}\n`);

  // Load or create pending results (merge, not overwrite)
  let pending;
  try {
    pending = JSON.parse(fs.readFileSync(PENDING_PATH, 'utf8'));
    if (!pending.shows) pending.shows = {};
  } catch (e) {
    pending = { generatedAt: new Date().toISOString(), shows: {} };
  }

  const costLog = [];
  // BRO-9171 review: rows are written after every show, not once at the end, so a run that is killed or
  // times out still leaves its spend on the log the monthly cap reads.
  let costLogFlushed = 0;
  const flushCostLog = () => {
    if (DRY_RUN || costLog.length <= costLogFlushed) return;
    const existingLog = readCostLog(COST_LOG_PATH);
    writeSweepJson(COST_LOG_PATH, [...existingLog, ...costLog.slice(costLogFlushed)]);
    costLogFlushed = costLog.length;
  };
  let totalCost = 0;
  let runBudgetRemaining = BUDGET;
  let weeklySpend = currentWeeklySpend;
  let researchedCount = 0;

  // progress.completed is a within-batch resume checkpoint, not a permanent
  // done-list. A "batch" = one Saturday run plus any timed-out retries in the
  // following 48h. Without this expiry the list accumulates forever (89 slugs
  // by 2026-06-11) and silently blocks the 6-month re-research tier, because
  // the loop below skips anything in completed.
  //
  // Anchor expiry on startedAt (the batch's ORIGINAL start), never lastRunAt:
  // lastRunAt is rewritten on every partial run, so anchoring on it lets a
  // batch that resumes across multiple days slide its own expiry forward and
  // never reset. startedAt is set once when a fresh batch begins and preserved
  // across writes below. Legacy files predating startedAt fall back to
  // lastRunAt for this one decision, then get a startedAt going forward.
  const batchAnchor = progress.startedAt || progress.lastRunAt;
  if (batchAnchor && Date.now() - new Date(batchAnchor).getTime() > 48 * 3_600_000) {
    console.log(`Resetting batch progress (batch started ${batchAnchor}, >48h old, ${(progress.completed || []).length} completed slugs cleared)`);
    progress = { completed: [], startedAt: new Date().toISOString(), backlogRests: rests };
  }
  if (!Array.isArray(progress.completed)) progress.completed = [];
  if (!progress.startedAt) progress.startedAt = new Date().toISOString();

  for (const slug of targetSlugs) {
    flushCostLog(); // also catches the previous show's rows when it left the loop body early with `continue`
    // Skip if already completed in this batch. A show named with --shows is researched anyway (BRO-9171: The Heart
    // was skipped on a deliberate re-run), unless it finished in the last two hours: re-dispatching the same list
    // after a timeout does not pay again for the shows that already finished (skipCompletedThisBatch; --force overrides).
    if (!isLifecycleTrigger(queuedTriggers[slug]) && !OUT_PATH && skipCompletedThisBatch(slug, progress, { named: namedSlugSet.has(slug), force: FORCE })) {
      console.log(`  ${slug} — already completed this batch`);
      continue;
    }

    // Budget checks
    if (runBudgetRemaining <= 0) {
      console.log(`\nRun budget exhausted ($${BUDGET}). Stopping.`);
      break;
    }
    if (weeklySpend >= WEEKLY_SPEND_CAP) {
      console.log(`\nWeekly spend cap reached ($${weeklySpend.toFixed(2)}). Stopping.`);
      break;
    }
    if (monthlyRunsLeft(monthCostLog, new Date().toISOString(), totalCost, MODEL) === 0) {
      console.log(`\nMonthly money-research cap reached ($${(monthStartSpend + totalCost).toFixed(2)} of $${MONTHLY_RESEARCH_CAP_USD}). Stopping.`);
      break;
    }
    if (timeBudget.enabled && timeBudget.remainingMs() < MIN_REMAINING_MS_TO_START) {
      const unprocessed = targetSlugs.filter(s => !progress.completed.includes(s)).length;
      console.log(`\n⏱ Time budget (${TIME_BUDGET_MIN} min) reached after ${timeBudget.elapsedMin()} min — stopping cleanly. ${unprocessed} targets deferred to next run. If this recurs every week while the TBD backlog grows, throughput is degrading; investigate before raising the budget.`);
      break;
    }

    const show = showBySlug[slug];
    if (!show) {
      console.log(`  ${slug} — not found in shows.json`);
      continue;
    }

    // Lifecycle research has its own completion marker and only writes held
    // pending rows. It never enters the commercial.json metadata/apply path.
    if (isLifecycleTrigger(queuedTriggers[slug])) {
      if (!process.env.GEMINI_API_KEY) {
        console.warn(`  ${slug}: lifecycle research deferred; GEMINI_API_KEY is required (queue retained)`);
        continue;
      }
      try {
        const result = await researchLifecycle(show);
        totalCost += result.cost;
        runBudgetRemaining -= result.cost;
        weeklySpend = recordSpend(result.cost);
        researchedCount++;
        costLog.push({ slug, model: result.model, cost: result.cost, searches: result.searchCount, status: result.status, timestamp: new Date().toISOString() });
        const row = lifecyclePendingRow(result.analysis, show, queuedTriggers[slug], pending.shows[slug], new Date().toISOString());
        if (OUT_PATH) { writeOutResult(slug, row); continue; }
        pending.shows[slug] = carryHumanReviewHold(pending.shows[slug], row);
        pending.generatedAt = row.researchedAt;
        if (!DRY_RUN) {
          writeSweepJson(PENDING_PATH, pending);
          // Complete only after the pending write succeeds. Deferred/failed
          // requests remain queued even when the legacy queue is consumed.
          const queue = JSON.parse(fs.readFileSync(QUEUE_PATH, 'utf8'));
          fs.writeFileSync(QUEUE_PATH, JSON.stringify(completeLifecycle(queue, slug, queuedTriggers[slug], row.researchedAt), null, 2) + '\n');
        }
        console.log(`  ${slug}: Gemini lifecycle research held pending (${result.searchCount} searches, $${result.cost.toFixed(4)})`);
      } catch (error) {
        if (Number.isFinite(error.cost)) {
          totalCost += error.cost;
          runBudgetRemaining -= error.cost;
          weeklySpend = recordSpend(error.cost);
          costLog.push({ slug, cost: error.cost, status: 'invalid', timestamp: new Date().toISOString() });
        }
        console.warn(`  ${slug}: lifecycle research failed; queue retained (${error.message})`);
      }
      continue;
    }

    // Check attempt limit (unless --force). A show named in --shows is exempt: the cap stops the automatic
    // all-tbd/queue sweeps from retrying the same show forever, and a named show is a deliberate ask (an opening,
    // or a season re-research after a pipeline fix), so skipping it researched nothing (run 49391025885). --budget still caps spend.
    const existingEntry = commShows[slug];
    if (!FORCE && !OUT_PATH && !gapSlugSet.has(slug) && !namedSlugSet.has(slug) && existingEntry && researchAttemptsExhausted(existingEntry, nowIso(), MAX_RESEARCH_ATTEMPTS)) {
      console.log(`  ${slug} — max research attempts (${existingEntry.researchAttempts}) reached, skipping`);
      continue;
    }

    // A gap target has no attempt cap, so stamp the try before the call: a timeout, an unparseable answer or an
    // error then moves it behind the other gap shows for GAP_RECHECK_DAYS instead of being retried every day.
    // Its own file, never commercial.json: no placeholder record, and lastResearchedAt keeps meaning "finished".
    if (!DRY_RUN && !OUT_PATH && gapSlugSet.has(slug)) {
      gapTries[slug] = new Date().toISOString();
      fs.writeFileSync(GAP_TRIES_PATH, JSON.stringify({ tries: gapTries }, null, 2) + '\n');
    }

    const isBackfill = HOLD_ALL || backfillSlugSet.has(slug);
    const priorPending = pendingAtStart[slug];
    if (isBackfill && !FORCE && !OUT_PATH && !namedSlugSet.has(slug) && priorPending && researchAttemptsExhausted(priorPending, nowIso(), MAX_RESEARCH_ATTEMPTS)) {
      console.log(`  ${slug} — max backfill research attempts (${priorPending.researchAttempts}) reached, skipping`);
      continue;
    }

    // Determine trigger reason
    let trigger = 'manual';
    if (queuedSlugs.includes(slug)) {
      trigger = queuedTriggers[slug] || 'queued';
    } else if (sixMonthSlugs.includes(slug)) {
      trigger = '6-month';
    } else if (ALL_TBD) {
      trigger = 'backlog';
    }

    console.log(`${show.title} (${slug}) [${trigger}]`);

    try {
      // Cap polling at the remaining time budget (floor of 5 min so a nearly-
      // spent budget still gives an in-flight job a chance to land).
      const maxPollMs = timeBudget.enabled
        ? Math.min(1800000, Math.max(300000, timeBudget.remainingMs()))
        : 1800000;
      let { analysis, usage, cost, searchCount, status, selfRefs = [] } = await researchShowWithOpenAI(show, MODEL, maxPollMs);

      // Handle timeout — don't count as attempt, don't record cost
      if (status === 'timeout') {
        console.log(`    Timeout — not counted as research attempt`);
        costLog.push({ slug, status: 'timeout', timestamp: new Date().toISOString() });
        continue;
      }

      totalCost += cost;
      runBudgetRemaining -= cost;
      weeklySpend = recordSpend(cost);
      researchedCount++;

      const primaryCharge = {
        slug,
        model: MODEL,
        cost,
        inputTokens: usage.input_tokens || 0,
        outputTokens: usage.output_tokens || 0,
        searches: searchCount,
        status,
        timestamp: new Date().toISOString(),
      };
      costLog.push(primaryCharge);

      console.log(`    ${searchCount} web searches, $${cost.toFixed(4)}, status: ${status}`);

      // Second researcher on gap shows (owner 2026-12-14: as many sources as possible; wrong figures are caught by
      // the page check in the verified-only apply). Gemini fills only figures the first pass left empty.
      // Same limits the first pass is held to: run budget, weekly cap, and time (a Gemini call can take 3 min).
      const secondPassRoom = runBudgetRemaining > 0.25 && weeklySpend < WEEKLY_SPEND_CAP
        && (!timeBudget.enabled || timeBudget.remainingMs() > 240000);
      if (gapSlugSet.has(slug) && process.env.GEMINI_API_KEY && needsSecondResearcher(analysis) && !secondPassRoom) {
        console.log('    Gemini second pass skipped: run budget, weekly cap or time budget used up');
      }
      if (gapSlugSet.has(slug) && process.env.GEMINI_API_KEY && needsSecondResearcher(analysis) && secondPassRoom) {
        try {
          const second = await researchGapGemini(show);
          totalCost += second.cost;
          runBudgetRemaining -= second.cost;
          weeklySpend = recordSpend(second.cost);
          costLog.push({ slug, model: second.model, cost: second.cost, searches: second.searchCount, status: 'completed', role: 'second-researcher', timestamp: new Date().toISOString() });
          const merged = mergeSecondResearcher(analysis, second.figures, second.model);
          analysis = merged.analysis;
          console.log(`    Gemini second pass: ${second.searchCount} searches, $${second.cost.toFixed(4)}, filled ${merged.filled.join(', ') || 'nothing new'}`);
        } catch (e) {
          if (Number.isFinite(e.cost)) {
            totalCost += e.cost;
            runBudgetRemaining -= e.cost;
            weeklySpend = recordSpend(e.cost);
            costLog.push({ slug, model: 'gemini', cost: e.cost, status: 'invalid', role: 'second-researcher', timestamp: new Date().toISOString() });
          }
          console.warn(`    Gemini second pass failed (first pass kept): ${e.message}`);
        }
      }
      const costRecord = {
        usd: cost,
        searches: searchCount,
        inputTokens: usage.input_tokens || 0,
        cachedTokens: (usage.input_tokens_details && usage.input_tokens_details.cached_tokens) || 0,
        outputTokens: usage.output_tokens || 0,
      };

      if (!analysis) {
        console.log(`    No structured data returned`);
        writeOutResult(slug, { _noData: true, _cost: costRecord, model: MODEL });
        // BRO-4990: record a backfill no-data pass on the pending row so the
        // Saturday sweep (which skips shows already in pending) does not pay
        // to re-research it every week. noData rows are never appliable
        // (gate.isReviewHold); delete the row to allow another pass.
        if (isBackfill && !OUT_PATH) {
          pending.shows[slug] = holdForBackfill({
            title: show.title,
            slug,
            openingDate: show.openingDate || null,
            noData: true,
            confidence: 'low',
            model: MODEL,
            researchedAt: new Date().toISOString(),
            notes: 'Backfill research found no usable commercial data. Delete this row to allow another research pass.',
          }, priorPending, { reset: FORCE });
          pending.generatedAt = new Date().toISOString();
          if (!DRY_RUN) writeSweepJson(PENDING_PATH, pending);
          console.log(`    Backfill: no data, recorded on the pending row (attempt ${pending.shows[slug].researchAttempts}) so the weekly sweep skips it`);
        }
        continue;
      }

      // Normalize capitalization if AI returned in millions
      if (analysis.capitalization != null && analysis.capitalization > 0 && analysis.capitalization < 5000) {
        console.log(`    Normalizing capitalization: ${analysis.capitalization} -> ${analysis.capitalization * 1e6}`);
        analysis.capitalization = analysis.capitalization * 1e6;
      }
      if (analysis.weeklyRunningCost != null && analysis.weeklyRunningCost > 0 && analysis.weeklyRunningCost < 10000) {
        analysis.weeklyRunningCost = analysis.weeklyRunningCost * 1000;
      }

      // Normalize sources — LLMs routinely emit `type: "other"` and malformed dates
      // even when the prompt specifies allowed values. Normalize before storing in
      // pending so downstream apply steps receive valid data.
      if (Array.isArray(analysis.sources)) {
        // Our own site republishes this dataset: a source pointing at it is
        // circular, never evidence.
        const selfCited = analysis.sources.filter(s => isSelfUrl(s && s.url));
        if (selfCited.length > 0) {
          console.log(`    Dropped ${selfCited.length} self-cited broadwayscorecard.com source(s)`);
          analysis._selfCitedDropped = selfCited.length;
        }
        analysis.sources = normalizeSources(analysis.sources.filter(s => !selfCited.includes(s)));
      }
      // An answer that read or cited our own site may have copied our figures
      // even where it lists other sources, so a blind test counts it as contaminated.
      if (selfRefs.length > 0 || analysis._selfCitedDropped) {
        console.log(`    Self-reference: answer touched broadwayscorecard.com (${selfRefs.length} url(s)); confidence -> low, figures need a page that is not ours`);
        markSelfReferenced(analysis, selfRefs);
      }

      // SAFETY: Never auto-set recouped:true — always flag for review
      if (analysis.recouped === true) {
        analysis._recoupedClaim = true;
        analysis._recoupedNote = 'AI claimed recouped — requires human verification with citation before applying';
      }

      // Plausibility check
      const plausibility = checkPlausibility(analysis, grossesShows[slug]);
      if (!plausibility.plausible) {
        console.log(`    Plausibility: ${plausibility.reason}`);
        analysis.notes = `[PLAUSIBILITY WARNING: ${plausibility.reason}] ${analysis.notes || ''}`;
        if (analysis.confidence === 'high') analysis.confidence = 'medium';
      }

      // Guardian check — respect protected data. Re-read via loadCommercial()
      // (not a bare fs.readFileSync) so the file-lock/merge guard is the one
      // canonical source of "what's on disk right now" — a stray raw read
      // here would silently diverge from the `commercial` object this loop
      // is about to save back.
      if (guardian && !OUT_PATH) { // sandbox: keep raw answers so a blind test scores the model, not the guardian
        const freshCommercial = loadCommercial();
        const existingShow = (freshCommercial.shows || {})[slug];
        if (existingShow) {
          const fieldsToCheck = ['capitalization', 'weeklyRunningCost', 'recouped', 'designation'];
          for (const field of fieldsToCheck) {
            // BRO-6191: a figure a person cleared stays cleared unless the answer cites it.
            if (refuseClearedField(existingShow, analysis, field)) {
              // Held, not deleted: a cited figure may refill it, and only the apply gate
              // has figureEvidence to decide (commercial-apply-gate.js).
              console.log(`    Guardian: ${field} is cleared on record (BRO-6191); answer's figure held, applies only with verified evidence`);
              analysis._clearedFieldProposed = [...(analysis._clearedFieldProposed || []), field];
              continue;
            }
            if (analysis[field] != null && existingShow[field] != null) {
              const conflict = guardian.detectConflict(
                { slug, field, newValue: analysis[field], oldValue: existingShow[field], source: 'deep-research-openai' },
                existingShow
              );
              if (conflict && guardian.shouldBlockChange(conflict)) {
                console.log(`    Guardian blocked ${field}: ${guardian.calculateDiscrepancy?.(field, conflict.verifiedValue, analysis[field]) || 'conflict'}`);
                delete analysis[field];
              }
            }
          }
        }
      }

      // Add metadata
      analysis.title = show.title;
      analysis.slug = slug;
      analysis.openingDate = show.openingDate;
      analysis.status = show.status;
      analysis.researchedAt = new Date().toISOString();
      analysis.model = MODEL;
      analysis.researchTrigger = trigger;

      console.log(`    ${analysis.designation || 'TBD'} | cap: ${analysis.capitalization ? '$' + (analysis.capitalization / 1e6).toFixed(1) + 'M' : '?'} | confidence: ${analysis.confidence}`);

      if (OUT_PATH) {
        writeOutResult(slug, { ...analysis, _cost: costRecord });
        markCompletedThisBatch(progress, slug);
        continue;
      }

      if (isBackfill) {
        holdForBackfill(analysis, priorPending, { reset: FORCE });
        console.log(`    Backfill: pending review only (attempt ${analysis.researchAttempts}), held for the verified pass (apply-commercial-pending releases a few a run); commercial.json untouched`);
      }

      let row = analysis;
      // BRO-7496: a designation-only "Recouped" (no recouped:true) citing only
      // rejected sources is the same rejected claim and must not be re-filed.
      const designationOnly = designationOnlyClaim(analysis);
      const rejectedUrl = analysis._recoupedClaim ? rejectedClaimSource(slug, analysis.recoupedSource)
        : designationOnly ? rejectedEvidence(slug, analysis) : null;
      if (rejectedUrl) {
        console.log(`    Recouped claim dropped: ${rejectedUrl} was already rejected for ${slug}`);
        row = { ...withoutRecoupmentClaim(analysis), ...(designationOnly ? { designation: 'TBD' } : {}), claimStripped: { at: analysis.researchedAt, reason: `source previously rejected: ${rejectedUrl}` } };
      }

      // Merge into pending (don't overwrite existing entries from other research runs)
      pending.shows[slug] = carryHumanReviewHold(pending.shows[slug], row);
      pending.generatedAt = new Date().toISOString();

      // Update research tracking in commercial.json AFTER successful write
      // Only increment after confirmed file write (per plan: increment after success AND confirmed write)
      if (!DRY_RUN) {
        writeSweepJson(PENDING_PATH, pending);
      }
      const before = existingEntry && { designation: existingEntry.designation,
        researchAttempts: existingEntry.researchAttempts, lastResearchedAt: existingEntry.lastResearchedAt };
      if (!DRY_RUN && !isBackfill) {
        // Now increment attempt counter in commercial.json — mutate the SAME
        // `commercial` object loaded via loadCommercial() above (not a fresh
        // re-read into a new object) so saveCommercial()'s per-call snapshot
        // diff keeps working across repeated saves in this loop.
        if (!commercial.shows[slug]) {
          commercial.shows[slug] = { designation: 'TBD' };
        }
        const entry = commercial.shows[slug];
        if (FORCE) {
          entry.researchAttempts = 1; // Reset on force
        } else {
          entry.researchAttempts = nextResearchAttempts(entry, nowIso());
        }
        entry.lastResearchedAt = new Date().toISOString();
        entry.researchTrigger = trigger;
        saveCommercial(commercial);
      }

      // Checkpoint progress
      markCompletedThisBatch(progress, slug);
      if (!DRY_RUN) {
        const rest = backlog(slug) && !isBackfill && completedRest(show, before, commercial.shows[slug],
          pending.shows[slug], primaryCharge, progress.completedAt[slug]);
        if (rest) progress.backlogRests = [...progress.backlogRests.filter(r => r.slug !== slug), rest];
        writeSweepJson(PROGRESS_PATH, progress);
        if (rest) primaryCharge.backlogSavedAt = rest.at;
      }

    } catch (e) {
      console.error(`    Error: ${e.message}`);
      costLog.push({ slug, error: e.message, timestamp: new Date().toISOString() });
      writeOutResult(slug, { _error: e.message.slice(0, 300), model: MODEL });
    }

    flushCostLog();
    // Rate limit between shows (longer for deep research)
    if (targetSlugs.indexOf(slug) < targetSlugs.length - 1) {
      await sleep(IS_DEEP_RESEARCH ? 5000 : 2000);
    }
  }

  // Append any rows not yet written (preserve history from previous runs)
  flushCostLog();

  // Preserve which shows were researched this run (don't wipe progress).
  // startedAt MUST be carried through — it anchors the 48h batch-expiry above.
  // Dropping it (the prior bug) made expiry fall back to lastRunAt, which this
  // very write refreshes every run, so the batch never expired.
  if (!DRY_RUN && researchedCount > 0) {
    writeSweepJson(PROGRESS_PATH, {
      completed: progress.completed,
      completedAt: progress.completedAt || {},
      backlogRests: progress.backlogRests,
      startedAt: progress.startedAt,
      lastRunAt: new Date().toISOString(),
      lastRunShows: researchedCount,
    });
  }

  // Summary
  console.log(`\n=== Summary ===`);
  console.log(`Shows researched: ${researchedCount}`);
  console.log(`Total cost: $${totalCost.toFixed(4)}`);
  console.log(`Weekly spend: $${weeklySpend.toFixed(2)} / $${WEEKLY_SPEND_CAP}`);
  if (TIME_BUDGET_MIN) {
    const unprocessed = targetSlugs.filter(s => !progress.completed.includes(s)).length;
    console.log(`Time budget: ${timeBudget.elapsedMin()}/${TIME_BUDGET_MIN} min used, ${unprocessed} targets unprocessed`);
  }
  if (!DRY_RUN) {
    console.log(`Pending results: ${Object.keys(pending.shows).length} shows in ${PENDING_PATH}`);
  }

  // Auto-commit results so they aren't lost
  if (!DRY_RUN && researchedCount > 0) {
    console.log('\nAuto-committing results...');
    try {
      const { execSync } = require('child_process');
      const cwd = path.join(__dirname, '..');
      const gitOpts = { cwd, stdio: 'pipe', timeout: 30000 };

      // Set git identity for unattended runs
      try { execSync('git config user.name', gitOpts); } catch {
        execSync('git config user.name "Deep Research Bot"', gitOpts);
        execSync('git config user.email "noreply@broadwayscorecard.com"', gitOpts);
      }

      // Stage data files only
      execSync('git add data/commercial-research-queue.json data/commercial-pending-review.json data/deep-research-progress.json data/deep-research-cost-log.json data/commercial-research-spend.json', gitOpts);
      // Gap try stamps: without them the next run re-researches the same gap shows (BRO-9171).
      if (fs.existsSync(GAP_TRIES_PATH)) execSync(`git add ${JSON.stringify(path.relative(cwd, GAP_TRIES_PATH))}`, gitOpts);

      const msg = `data: Deep research batch — ${researchedCount} shows, $${totalCost.toFixed(2)} spent`;
      require('./lib/git-commit-safe').gitCommit(msg, { ...gitOpts, allowEmpty: true });

      // Push through the shared helper (task #420). The bare
      // `git pull --rebase origin main` + `git push` here carried no depth
      // bound; both commercial-weekly.yml and deep-research-commercial.yml
      // check out at the default fetch-depth: 1, where that pull makes
      // upload-pack send the whole ~2.1 GB repo (#466). The helper also
      // per-slug-merges data/commercial-pending-review.json on conflict
      // instead of letting one side win wholesale.
      // PUSH_RECONCILE_MERGED_JSON=1: this script writes commercial-pending-
      // review.json, which has a dedicated per-slug UNION merger. The helper's
      // `rebase -X theirs` resolves conflicting hunks in favour of our commits
      // WITHOUT raising a conflict, so resolve_conflicts() — the only place
      // that merger normally runs — never fires and a concurrent writer's
      // nearby slug is silently dropped (measured on a fixture, 2026-07-26).
      // The flag turns on the post-rebase reconciliation pass that re-unions
      // it against the remote tip. Opt-in so the ~114 other callers keep
      // today's exact semantics.
      const { ok, stderr } = pushWithRetry({ cwd, branch: 'HEAD:main', retries: 5, reconcileMergedJson: true });
      if (ok) {
        console.log('    Committed and pushed.');
      } else {
        console.warn(`    Push failed: ${stderr.split('\n').slice(-2).join(' ')}`);
      }
    } catch (e) {
      console.warn(`    Auto-commit failed: ${e.message?.slice(0, 200) || 'unknown error'}`);
      console.warn('    Results are still saved locally in pending-review.json');
    }
  }
}

main().catch(e => {
  console.error(`Fatal: ${e.message}`);
  process.exit(1);
});
