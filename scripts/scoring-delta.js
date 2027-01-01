#!/usr/bin/env node
// build-deps-file: ./lib/review-guards.js, ./lib/date-guard.js, ./lib/wrong-production-autoclear.js, ./lib/cross-market-guard.js, ./lib/prior-run-sibling.js, ./lib/content-verifier.js, ./lib/non-review-url-patterns.js, ./lib/rebuild-helpers.js, ./lib/duplicate-of-exclusion.js
/**
 * scoring-delta.js — mandatory local verification for scoring/exclusion logic changes.
 *
 * Two independent replay phases, either of which can surface a change:
 *
 *   Phase A (inclusion): replays the contentVerification → wrongProduction
 *   promotion chain with temporal override against every review-text file
 *   under BOTH HEAD's logic and the working-tree logic. Watchlist:
 *   review-guards.js, rebuild-all-reviews.js, scoring.ts, engine.ts, data-core.ts.
 *
 *   Phase B (score-source): replays getBestScore() on every review under both
 *   HEAD's and the working-tree's rebuild-helpers and surfaces reviews whose
 *   assignedScore or scoreSource would change. Watchlist: rebuild-helpers.js,
 *   score-extractors.js, score-parsers.js, review-normalization.js, score-routing.js,
 *   text-quality.js (LLM input text; flagged, not measurable by the replay).
 *   Added 2026-04-22 after the NY Post stars fix (f6cb1e3266) silently skipped
 *   this gate because the original watchlist was inclusion-only. See
 *   memory/feedback_outlet_star_authoritative_set.md for the underlying fix
 *   and memory/feedback_scoring_delta_required.md for the gate's purpose.
 *
 * Background: 2026-04-14 incident. A "fix" to applyTemporalOverrides would have
 * newly excluded 183 T1 reviews across 46 flagship shows (Hamilton, Giant, Hadestown,
 * Phantom, Lion King, Book of Mormon). Unit tests passed; the counterfactual was
 * only discovered post-merge. See memory/feedback_scoring_delta_required.md.
 *
 * Usage:
 *   node scripts/scoring-delta.js                # diff working-tree vs HEAD
 *   node scripts/scoring-delta.js --base=main    # diff against a different ref
 *   node scripts/scoring-delta.js --json         # machine-readable output
 *   node scripts/scoring-delta.js --limit=100    # sample first N shows (faster)
 *
 * Exit codes:
 *   0 — no T1 flips AND ≤5 total flips (safe to merge)
 *   2 — any T1 flip OR >5 total flips (session must post summary to user before merging)
 *   1 — script error
 */

'use strict';

const { humanClearsWrongProduction } = require('./lib/review-guards'); // BRO-8673
const { isReviewTextFile } = require('./lib/review-text-sidecars');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');
// Working-tree copy is fine here: earliestShowDate only builds the shared show
// map (both replay sides read the same map); per-side guard code is loaded by
// loadBaselineGuards/loadWorkingTreeGuards below.
const { earliestShowDate } = require('./lib/date-guard');
// Working-tree copies: pure classification/parsing helpers, not on the
// scoring-logic watchlist — same rationale as earliestShowDate above.
const { isLondonMarket, isUkOutletUrl } = require('./lib/venue-classification');
const { parseDate } = require('./lib/date-utils');
const { resolveGuardReviewDate } = require('./lib/backfill-publish-date');
// Working-tree copies: pure classification helpers behind
// shouldAutoClearWrongProductionUkDualMarket's ctx (task #1190) — same
// rationale as isLondonMarket/isUkOutletUrl above, the predicate itself
// (baseline vs working) is what's replayed per-side via __priorRunLib.
const { buildOutletRegionMap, outletRegionExplicitlyNotLondon } = require('./lib/cross-market-guard');
const { normalizeOutlet: normalizeOutletCanonical } = require('./lib/review-normalization');
const { isEvergreenListingUrl } = require('./lib/cross-production-guards');
const { urlYearNoteIsShowTitleYear } = require('./lib/show-title-years');
// Working-tree copy: pure classification helper (ingest-time gate), not on
// either watchlist — same rationale as isLondonMarket/isUkOutletUrl above.
// Only shouldAutoClearAnticipatoryGrace itself (sandboxed per-side via
// __priorRunLib) is the thing under test; this just feeds its ctx.
const { isAnticipatoryPreviewPost } = require('./lib/content-filters');
// Working-tree copy: pure classification helper reading only show.category/
// openingDate/id (all on the summary object) — same rationale as
// isLondonMarket above. Gates the dateless-revival/stale-date-guard/
// anticipatory-grace/priorRun/tourLeg replays below (BRO-3338), mirroring
// rebuild-all-reviews.js:1356-1359's `if (!showEarliest) continue; if
// (showLongRunWE.has(sid)) continue;` — that whole guard-auto-clear loop
// never runs for a show with no earliestDate or a pre-2015 West End long
// runner, so a stale flag on one of those shows' files must stay untouched
// here too (ship-check adversarial finding, BRO-3338: without this gate the
// replay could clear a flag rebuild would never even evaluate).
const { isLongRunningProduction } = require('./lib/long-runner-registry');

const { hasHelpFlag } = require('./lib/cli-help.js');
const { diffUrlDate, describeUrlDate } = require('./lib/url-date-replay');
const { listShowDirs } = require('./lib/list-show-dirs');
const dataInputs = require('./lib/scoring-delta-data-inputs');
const { loadDedupGuards, createBaselineShowSnapshot } = require('./lib/scoring-delta-dedup');

const USAGE = `scoring-delta.js — mandatory local verification for scoring/exclusion logic changes.

Usage:
  node scripts/scoring-delta.js [options]
  node scripts/scoring-delta.js --help, -h    print this usage and exit
`;
// hygiene-help-flag-ok: audit-help-flag-safety.js flags the fs.rmSync() inside a process.on('exit', ...) handler registered at module load — the handler only RUNS when the process exits (after --help has already printed and returned), and TMP_DIRS_TO_CLEAN is empty unless main() populated it, so it is a no-op on --help. Verified: node <this file> --help exits immediately with no fs side effects.
const ARGS = process.argv.slice(2);
const BASE_REF = (ARGS.find(a => a.startsWith('--base=')) || '--base=HEAD').split('=')[1];
const OUT_JSON = ARGS.includes('--json');
const SAMPLE_LIMIT = (() => {
  const a = ARGS.find(x => x.startsWith('--limit='));
  return a ? parseInt(a.split('=')[1], 10) : null;
})();

// Tolerance bands. Any T1 flip at all triggers a confirmation prompt — T1 outlets
// (NYT, Vulture, Variety, Guardian, etc.) carry outsized weight in the composite
// score, so even a single flip on a flagship show materially changes the site.
// Non-T1 flips are allowed up to TOTAL_FLIP_THRESHOLD before forcing review.
const T1_FLIP_THRESHOLD = 0;        // >0 T1 flips → significant (exit 2)
const TOTAL_FLIP_THRESHOLD = 5;     // >5 total flips → significant (exit 2)

const REPO_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(REPO_ROOT, 'data');
const REVIEW_TEXTS_DIR = path.join(DATA_DIR, 'review-texts');
const SHOWS_FILE = path.join(DATA_DIR, 'shows.json');

// Outlet registry — mirrors rebuild-all-reviews.js's outletRegionMap/DUAL_MARKET_OUTLETS
// setup so shouldAutoClearWrongProductionUkDualMarket's ctx (task #1190) is built the
// same way here as in the rebuild it's replaying.
const outletRegistry = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'outlet-registry.json'), 'utf8'));
const outletRegionMap = buildOutletRegionMap(outletRegistry);
const { canonicalOutletId: OUTLET_CANONICAL_ID_MAP, internationalTradeOutlets } = require('./lib/outlet-region-map').buildOutletMaps(outletRegistry);
const DUAL_MARKET_OUTLETS = new Set();
for (const [id, info] of Object.entries(outletRegistry.outlets || {})) {
  if (info.isDualMarket) {
    DUAL_MARKET_OUTLETS.add(id);
    if (info.aliases) {
      for (const alias of info.aliases) DUAL_MARKET_OUTLETS.add(alias.toLowerCase());
    }
  }
}

// T1 outlets (tier-1 weight in scoring.ts). Hard-coded here to avoid dragging in
// full outlet-tier map; list is small and stable.
const T1_OUTLETS = new Set([
  'nytimes', 'new-york-times',
  'vulture',
  'variety',
  'washingtonpost', 'washington-post',
  'wsj', 'wall-street-journal',
  'guardian', 'the-guardian',
  'times', 'the-times',
  'telegraph', 'the-telegraph',
  'ft', 'financial-times',
  'newyorker', 'new-yorker',
  'timeout', 'time-out',
  'hollywoodreporter', 'hollywood-reporter',
  'npr',
  'chicagotribune', 'chicago-tribune',
  'latimes', 'la-times',
  'observer',
  'independent', 'the-independent',
]);

function log(...args) {
  if (!OUT_JSON) console.error(...args);
}

// Track temp dirs we create so we can clean them up at exit.
const TMP_DIRS_TO_CLEAN = [];
process.on('exit', () => {
  for (const d of TMP_DIRS_TO_CLEAN) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

// ─── Watchlist definitions ───────────────────────────────────────────────────
// Defined in scripts/lib/scoring-watchlists.js (BRO-5270) so the Stop hook can
// load them without this script's data/ reads; re-exported below unchanged.
const { INCLUSION_FILES, LLM_INPUT_FILES, SCORE_VALUE_FILES, writeStamp } = require('./lib/scoring-watchlists');

// Inclusion-relevant flag fields in review-texts JSON files.
// A change to any of these can flip a review's inclusion decision even when
// guard CODE is unchanged (e.g. wrongProduction cleared by an audit sweep).
const FLAG_FIELDS = new Set([
  'wrongProduction', 'wrongShow', 'isRoundupArticle', 'suspectedMisattribution',
  'wrongAttribution', 'isNonReview', 'fabricatedEntry', 'contentTier',
  'rejectedAt', 'incompleteReason', 'duplicateOf', 'assignedScore',
  'wrongProductionManualClear', 'humanReviewedWrongProduction',
  'namedNonReviewUrlManualClear', 'allowNonReviewUrl', 'source', 'url',
  // skippedListingPage's hatches.
  'listingPageUrlManualClear',
  // BRO-4890: isUnverifiableWebSearchRow reads the whole source list and the human score overrides.
  'sources', 'humanReviewScore', 'adjudicatedScore',
  'wrongProductionOverride', 'allowCrossMarket', 'allowEarlyDate',
  // BRO-3338 (ship-check finding): load-bearing for the 6 new auto-clear
  // predicates' outer gates (DatelessRevival/StaleDateGuard match on
  // wrongProductionNote prefixes; AnticipatoryGrace/UrlYear match on
  // wrongProductionReason / wrongProductionNote content) — an audit sweep
  // that clears one WITHOUT touching wrongProduction itself would otherwise
  // escape Guard 1b's data-flag-change detection.
  'wrongProductionReason', 'wrongProductionNote',
  // BRO-3862 (Codex adversarial review): decideInclusion's new isNonReview
  // branch checks nonReviewFlag/nonReviewContent directly, and its demotion
  // carve-out (isNonReviewDemotedByFreshCV) reads contentVerification +
  // classifiedAt/textFetchedAt to judge freshness. Without these, a sweep
  // that flips ONLY one of them (isNonReview itself unchanged) would escape
  // detection the same way wrongProductionReason/-Note did above.
  // BRO-4806: the opening-night lane's trust-model stamp decides whether the corpus guards stand down for a review.
  'openingNightLane', 'productionVerified',
  'nonReviewFlag', 'nonReviewContent', 'contentVerification',
  'classifiedAt', 'textFetchedAt', 'isNonReviewReason',
  // BRO-3135: bodyless-aggregator-score gate reads the score fields, their
  // source labels, the provenance stamp and the corroboration override.
  'scoreProvenance', 'productionCorroborated', 'aggregatorStars', 'originalScore',
  'originalScoreNormalized', 'originalScoreSource', 'aggregatorStarsSource',
  'scoreSource', 'humanReviewScore', 'firstSeenAt', 'outletHeadline', 'outletStandfirst',
  // BRO-5238: decideInclusion's rejectionReason / rejectedBy branches.
  'rejectionReason', 'rejectedBy',
  // BRO-6193: rejected manual tiers and cleared markup stars affect body-stub inclusion.
  'manualContentTier', 'originalScoreCleared',
  // BRO-3963: cycle edges/evidence, inherited-flag override, and syndication.
  'duplicateTextOf', 'duplicateOfFlagInheritanceCleared', 'fullText',
  'isSyndicatedDuplicate', 'syndicatedPrimaryFile', 'crossOutletDuplicate', 'crossOutletPrimaryFile', // BRO-7327: the pointer decides inclusion (self-pointer)
  'criticName', 'outletId', 'outlet',
  'publishDate', // A reference's pre-window exclusion can recover its copy.
  // BRO-6233: decideInclusion's CV wrongArticle routing (cvWrongArticlePromotion)
  // reads the ensemble score and the human clears of the verdict.
  'llmScore', 'wrongArticleManualClear', 'humanReviewedWrongArticle',
  'nonReviewManualClear', 'wrongShowManualClear', 'wrongShowOverride',
]);

// Detect flag-field changes in data/review-texts/ (a separate git repo from
// the main Broadwayscore repo). Returns a Map of "showId/filename.json" →
// { old: parsedJSON|null, new: parsedJSON|null } for files where any
// inclusion-relevant field changed value.
//
// Note: review-texts is a separate git repo with its own history. This function
// always compares working tree vs HEAD of the review-texts repo, regardless of
// BASE_REF (which applies to the main repo). For the default usage (working-tree
// vs HEAD), the two repos are aligned. For --base=main, code changes are compared
// against main but data-flag changes are still compared against review-texts HEAD —
// which is the correct behavior (review-texts HEAD = last committed data state).
// Session baseline: data/review-texts is a single clone SHARED by all concurrent
// CMUX Claude sessions (+ local automation), so `git diff HEAD` below sees the
// UNION of every session's uncommitted churn — which made this delta report
// dozens of "flips" that belong to OTHER sessions, not the one running the check
// (2026-06-01 incident). The session-start hook snapshots the files already dirty
// when THIS session began, keyed by CMUX_SURFACE_ID, to
// /tmp/scoring-delta-baseline-<id>.tsv (lines: "<sha1>\t<relpath>"). We exclude
// any changed file whose current content sha1 matches its baseline sha1 — i.e. it
// was already dirty at session start and this session did NOT touch it.
// Fallback: no baseline (non-CMUX, or hook didn't run) → report everything (prior
// behavior). This only ever REDUCES cross-session noise, never hides a change THIS
// session made: a file this session further-edits has a different sha1 → kept.
function loadSessionBaseline() {
  const sid = process.env.CMUX_SURFACE_ID || process.env.CMUX_WORKSPACE_ID;
  if (!sid) return null;
  try {
    const m = new Map();
    for (const line of fs.readFileSync(`/tmp/scoring-delta-baseline-${sid}.tsv`, 'utf8').split('\n')) {
      const tab = line.indexOf('\t');
      if (tab > 0) m.set(line.slice(tab + 1), line.slice(0, tab));
    }
    return m.size ? m : null;
  } catch { return null; }
}
const _sessionBaseline = loadSessionBaseline();

function detectDataFlagChanges() {
  const result = new Map();
  const rtGit = path.join(REVIEW_TEXTS_DIR, '.git');
  if (!fs.existsSync(rtGit)) return result;
  try {
    let changed = execSync('git diff HEAD --name-only', {
      cwd: REVIEW_TEXTS_DIR, encoding: 'utf8',
    }).trim().split('\n').filter(f => f && f.endsWith('.json') && !f.endsWith('failed-fetches.json'));
    if (changed.length === 0) return result;
    // Exclude files already dirty at session start and untouched by this session
    // (other sessions' churn) — see loadSessionBaseline() above.
    if (_sessionBaseline) {
      const before = changed.length;
      changed = changed.filter(relPath => {
        const baseHash = _sessionBaseline.get(relPath);
        if (!baseHash) return true; // not dirty at session start → this session's
        try {
          const cur = crypto.createHash('sha1')
            .update(fs.readFileSync(path.join(REVIEW_TEXTS_DIR, relPath)))
            .digest('hex');
          return cur !== baseHash; // changed since start → keep; identical → drop
        } catch { return true; }
      });
      const dropped = before - changed.length;
      if (dropped > 0) log(`[scoring-delta] excluded ${dropped} pre-session review-texts file(s) (other sessions' churn) via CMUX baseline; ${changed.length} changed by this session`);
      if (changed.length === 0) return result;
    }
    if (changed.length > 2000) {
      log(`[scoring-delta] data-flag: ${changed.length} changed files — scanning first 2000 (raise cap if this audit is larger)`);
    }
    const toCheck = changed.length > 2000 ? changed.slice(0, 2000) : changed;
    for (const relPath of toCheck) {
      let oldData = null;
      try {
        const raw = execSync(`git show HEAD:${relPath}`, {
          cwd: REVIEW_TEXTS_DIR, encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        oldData = JSON.parse(raw);
      } catch { /* new file */ }
      let newData = null;
      try {
        const absPath = path.join(REVIEW_TEXTS_DIR, relPath);
        if (fs.existsSync(absPath)) newData = JSON.parse(fs.readFileSync(absPath, 'utf8'));
      } catch { /* deleted or invalid */ }
      const hasRelevantChange = [...FLAG_FIELDS].some(field => {
        const oldVal = oldData ? (oldData[field] ?? null) : null;
        const newVal = newData ? (newData[field] ?? null) : null;
        return JSON.stringify(oldVal) !== JSON.stringify(newVal);
      });
      if (hasRelevantChange) result.set(relPath, { old: oldData, new: newData });
    }
  } catch { /* git unavailable — skip data-flag detection */ }
  return result;
}

function gitDiffHasChanges(files, { cwd = REPO_ROOT, baseRef = BASE_REF } = {}) {
  try {
    const out = execSync(
      `git diff ${baseRef} -- ${files.map(f => `'${f}'`).join(' ')}`,
      { cwd, encoding: 'utf8' }
    );
    return out.trim().length > 0;
  } catch (e) {
    throw new Error(`git diff failed: ${e.message}`);
  }
}

// Which of `files` differ from baseRef (working tree vs baseRef). Names only,
// so a message can say exactly what changed instead of listing the watchlist.
function changedFiles(files, { cwd = REPO_ROOT, baseRef = BASE_REF } = {}) {
  try {
    const out = execSync(
      `git diff --name-only ${baseRef} -- ${files.map(f => `'${f}'`).join(' ')}`,
      { cwd, encoding: 'utf8' }
    );
    return out.split('\n').map(l => l.trim()).filter(Boolean);
  } catch (e) {
    throw new Error(`git diff failed: ${e.message}`);
  }
}

const LLM_INPUT_CHANGED_MSG = (files) => 'LLM scoring input changed (' + files.join(', ') + '). The replay uses stored scores and cannot measure this: spot-check getBestTextForScoring() output on affected reviews, and re-score through the A/B check (CLAUDE.md §13) before trusting new scores.';

// The single exit decision (BRO-2609 retro). A replay over stored scores
// cannot see an LLM input change, a touched rebuild loop, or data-input drift,
// so each of those is significant on its own, whatever the flip counts say.
function isSignificant({ cannotAutoVerify = false, dataInputDrift = false, llmInputChanged = [], totalFlips = 0, t1Flips = 0 } = {}) {
  return !!(cannotAutoVerify || dataInputDrift || (llmInputChanged && llmInputChanged.length > 0)
    || totalFlips > TOTAL_FLIP_THRESHOLD || t1Flips > T1_FLIP_THRESHOLD);
}

// ─── rebuild-all-reviews.js inline-loop touch detector ──────────────────────
// decideInclusion() below is a hand-maintained MIRROR of review-guards.js's
// exports — it does NOT execute rebuild-all-reviews.js's own ~60
// logExclusion() call sites, which is the code that actually decides what
// lands in reviews.json (see file header comment, and the comment near
// rebuild-all-reviews.js:3349 stating the inline loop is the real
// enforcement — it does not delegate to isIncludableForRebuild). A diff that
// only touches code near one of those call sites (not review-guards.js
// itself) can leave every function this file compares byte-identical, so
// guardsIdentical stays true and Phase A gets skipped as "decisions
// identical" — while the real rebuild's behavior silently changed underneath.
//
// Confirmed empirically in task #1926: an early version of a new exclusion
// check was added only to review-guards.js. This tool reported 0 newly
// excluded, 0 T1 flips. A direct corpus scan against all 36,806 real
// review-texts files showed the change would have caused 722 currently-
// includable files across 78 outlets to become excluded once the same check
// was wired into rebuild-all-reviews.js's real loop (which it had to be for
// the fix to actually work).
//
// This detector closes that specific silent-pass: any diff hunk landing near
// a logExclusion( call site forces a CANNOT-AUTO-VERIFY verdict (see
// printCannotAutoVerifyBanner below) instead of a clean "safe to proceed" —
// regardless of what Phase A/B replay finds, because decideInclusion() simply
// never runs the changed code.
//
// KNOWN RESIDUAL GAP (code review, task #1929): this is a textual proximity
// heuristic anchored on logExclusion( calls, not a semantic replay of the
// loop. It cannot see an inclusion-affecting change with NO logExclusion(
// call anywhere nearby. The formerly silent no-score branch now logs
// skippedNoScore (BRO-925), and exact/prefix dedup skips log skippedDuplicate
// (BRO-2453). A NEW silent branch is now caught by findSilentLoopReturns()
// below (scripts/scoring-delta-silent-return.test.mjs): every `return;` in the
// per-review loop must have a logExclusion( earlier in its enclosing block
// (a heuristic, not control-flow analysis: a conditional or unrelated earlier
// log can still cover it), or carry a `// silent-return-ok: <reason>` note.
// It only sees bare `return;` (the loop's drop form); value returns come from
// nested helper callbacks, which a regex cannot tell apart.
// Removing the mirror itself means extracting the real per-file decision
// chain into a pure function shared by rebuild-all-reviews.js and this
// replay — a larger refactor, tracked separately. This detector's guarantee
// is narrower: any diff near an EXISTING (or newly-added) logExclusion( call
// site — the shape of the actual task #1926 incident — cannot silently report "safe".
const REBUILD_LOOP_FILE = 'scripts/rebuild-all-reviews.js';
const EXCLUSION_PROXIMITY_WINDOW = 12; // lines of slack around a logExclusion( call

function findLogExclusionSites(source) {
  const sites = [];
  const re = /logExclusion\(\s*["']([^"']+)["']/;
  source.split('\n').forEach((line, idx) => {
    const m = line.match(re);
    if (m) sites.push({ line: idx + 1, statKey: m[1] });
  });
  return sites;
}

// Blank out string, template, regex and comment contents (newlines kept) so
// brace counting only sees code braces. Template ${...} bodies stay as code.
function codeOnly(source) {
  const out = source.split('');
  const blank = (i) => { if (out[i] !== '\n') out[i] = ' '; };
  const tplStack = []; // brace depth inside each open ${ ... }
  let i = 0;
  let lastSig = ''; // last significant code char, for regex-vs-divide
  let lastWord = '';
  const n = source.length;
  const scanTemplate = () => { // i is just past an opening backtick or a closing } of ${}
    while (i < n) {
      const c = source[i];
      if (c === '\\') { blank(i); blank(i + 1); i += 2; continue; }
      if (c === '`') { i++; lastSig = '`'; return; }
      if (c === '$' && source[i + 1] === '{') { i += 2; tplStack.push(0); lastSig = '{'; return; }
      blank(i); i++;
    }
  };
  while (i < n) {
    const c = source[i];
    const d = source[i + 1];
    if (c === '/' && d === '/') { while (i < n && source[i] !== '\n') { blank(i); i++; } continue; }
    if (c === '/' && d === '*') { blank(i); blank(i + 1); i += 2; while (i < n && !(source[i] === '*' && source[i + 1] === '/')) { blank(i); i++; } blank(i); blank(i + 1); i += 2; continue; }
    if (c === '"' || c === "'") {
      i++;
      while (i < n && source[i] !== c && source[i] !== '\n') { if (source[i] === '\\') { blank(i); i++; } blank(i); i++; }
      i++; lastSig = c; continue;
    }
    if (c === '`') { i++; scanTemplate(); continue; }
    if (c === '/' && (/[(,=:[!&|?{};+\-*%<>~^]/.test(lastSig) || lastSig === '' || /^(return|typeof|case|in|of|void|throw)$/.test(lastWord))) {
      i++; let inClass = false;
      while (i < n && source[i] !== '\n') {
        const r = source[i];
        if (r === '\\') { blank(i); blank(i + 1); i += 2; continue; }
        if (r === '[') inClass = true; else if (r === ']') inClass = false;
        else if (r === '/' && !inClass) break;
        blank(i); i++;
      }
      i++; lastSig = '/'; lastWord = ''; continue;
    }
    if (tplStack.length) {
      if (c === '{') tplStack[tplStack.length - 1]++;
      else if (c === '}') {
        if (tplStack[tplStack.length - 1] === 0) { tplStack.pop(); i++; scanTemplate(); continue; }
        tplStack[tplStack.length - 1]--;
      }
    }
    if (/[A-Za-z0-9_$]/.test(c)) {
      let j = i; while (j < n && /[A-Za-z0-9_$]/.test(source[j])) j++;
      lastWord = source.slice(i, j); lastSig = 'w'; i = j; continue;
    }
    if (!/\s/.test(c)) { lastSig = c; lastWord = ''; }
    i++;
  }
  return out.join('');
}

// BRO-2453: every `return;` inside rebuild-all-reviews.js's per-review loop
// (`files.forEach(file => { ... })`) drops the current file. Each one must
// call logExclusion( in its OWN block (same brace depth, before the return; a
// call in a nested if/catch does not count), or carry a
// `// silent-return-ok: <reason>` note on the return line or the line above.
// Throws (fails closed) if either loop anchor is missing.
const LOOP_START_RE = /^\s*files\.forEach\(file => \{\s*$/;
const SILENT_OK_RE = /\/\/\s*silent-return-ok:\s*\S/;
function findSilentLoopReturns(source) {
  const raw = source.split('\n');
  const startLines = raw.map((l, idx) => (LOOP_START_RE.test(l) ? idx : -1)).filter(idx => idx >= 0);
  if (startLines.length !== 1) throw new Error(`findSilentLoopReturns: expected exactly 1 per-review loop start, found ${startLines.length}`);
  const code = codeOnly(source);
  const lineStarts = [0];
  for (let k = 0; k < code.length; k++) if (code[k] === '\n') lineStarts.push(k + 1);
  const lineOf = (pos) => { let lo = 0, hi = lineStarts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= pos) lo = mid; else hi = mid - 1; } return lo; };
  const open = code.indexOf('{', lineStarts[startLines[0]]);
  let depth = 0, close = -1;
  for (let k = open; k < code.length; k++) {
    if (code[k] === '{') depth++;
    else if (code[k] === '}' && --depth === 0) { close = k; break; }
  }
  if (close < 0 || !/^\s*\}\);/.test(raw[lineOf(close)])) throw new Error('findSilentLoopReturns: per-review loop end `});` not found');
  const returns = [];
  const silent = [];
  const re = /\breturn\s*;/g;
  re.lastIndex = open;
  let m;
  while ((m = re.exec(code)) && m.index < close) {
    const line = lineOf(m.index);
    returns.push(line + 1);
    let d = 0, sameDepth = '';
    for (let k = m.index - 1; k > open; k--) {
      const c = code[k];
      if (c === '}') d++;
      else if (c === '{') { if (d === 0) break; d--; }
      else if (d === 0) sameDepth = c + sameDepth;
    }
    if (/\blogExclusion\s*\(/.test(sameDepth)) continue;
    if (SILENT_OK_RE.test(raw[line]) || (line > 0 && SILENT_OK_RE.test(raw[line - 1]))) continue;
    silent.push({ line: line + 1, text: raw[line].trim() });
  }
  return { loopStart: startLines[0] + 1, loopEnd: lineOf(close) + 1, returns, silent };
}

// Parses `@@ -oldStart,oldLen +newStart,newLen @@` unified-diff hunk headers.
function parseUnifiedHunks(diffText) {
  const hunks = [];
  const re = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
  for (const line of diffText.split('\n')) {
    const m = line.match(re);
    if (m) {
      hunks.push({
        oldStart: parseInt(m[1], 10),
        oldLen: m[2] !== undefined ? parseInt(m[2], 10) : 1,
        newStart: parseInt(m[3], 10),
        newLen: m[4] !== undefined ? parseInt(m[4], 10) : 1,
      });
    }
  }
  return hunks;
}

// Returns { touched, sites } — whether the current diff (working tree vs
// BASE_REF) has any hunk within EXCLUSION_PROXIMITY_WINDOW lines of a
// logExclusion( call site in rebuild-all-reviews.js, on either side of the
// diff. Fails CLOSED (touched=true) on anything it can't fully inspect —
// this detector exists specifically to stop false "nothing to see here"
// verdicts, so an inspection failure must never be silently read as "safe".
function detectRebuildLoopTouch() {
  const absPath = path.join(REPO_ROOT, REBUILD_LOOP_FILE);
  let newContent = null;
  let newExisted = true;
  try {
    newContent = fs.readFileSync(absPath, 'utf8');
  } catch {
    newExisted = false; // deleted or renamed away in the working tree
  }

  let oldContent = null;
  let oldExisted = true;
  try {
    oldContent = execSync(`git show ${BASE_REF}:${REBUILD_LOOP_FILE}`, {
      cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    oldExisted = false; // new file at BASE_REF (or BASE_REF predates it)
  }

  if (!oldExisted && !newExisted) return { touched: false, sites: [] }; // never existed on either side

  if (!newExisted) {
    // Deleted (or renamed under a path this constant doesn't track) relative
    // to BASE_REF — the entire real exclusion loop, sites and all, is gone
    // from where this tool looks. The initial version of this detector
    // returned touched=false here (fail OPEN on the one input this fix exists
    // to guard), which combined with guardsIdentical staying true would have
    // let a full deletion of the exclusion loop print a clean "decisions
    // identical" verdict — caught in code review before ship. Fail closed.
    return {
      touched: true,
      sites: oldExisted
        ? findLogExclusionSites(oldContent).map(s => ({ ...s, side: 'deleted' }))
        : [{ line: 0, statKey: `(${REBUILD_LOOP_FILE} not found in working tree) — inspect manually`, side: 'unknown' }],
    };
  }

  if (oldExisted && oldContent === newContent) return { touched: false, sites: [] };

  if (!oldExisted) {
    // Entirely new file relative to BASE_REF — no proximity math is
    // meaningful, so conservatively flag every exclusion site it defines.
    return { touched: true, sites: findLogExclusionSites(newContent).map(s => ({ ...s, side: 'new' })) };
  }

  let diffText;
  try {
    diffText = execSync(`git diff ${BASE_REF} --unified=0 -- ${REBUILD_LOOP_FILE}`, {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
  } catch (e) {
    // Couldn't inspect the diff at all — fail closed, don't claim "untouched".
    return { touched: true, sites: [{ line: 0, statKey: `(diff unavailable: ${e.message}) — inspect manually`, side: 'unknown' }] };
  }
  const hunks = parseUnifiedHunks(diffText);
  return computeTouchedSites(oldContent, newContent, hunks);
}

// Pure core of detectRebuildLoopTouch — factored out so it's testable without
// shelling out to git (see scripts/scoring-delta-rebuild-loop-touch.test.mjs,
// CLAUDE.md rule 15: extract to a require()-able pure function, don't
// reimplement the logic in the test).
function computeTouchedSites(oldContent, newContent, hunks) {
  if (hunks.length === 0) return { touched: false, sites: [] };

  const oldSites = findLogExclusionSites(oldContent);
  const newSites = findLogExclusionSites(newContent);
  const touchedSites = [];
  for (const hunk of hunks) {
    const oldLo = hunk.oldStart - EXCLUSION_PROXIMITY_WINDOW;
    const oldHi = hunk.oldStart + Math.max(hunk.oldLen, 1) + EXCLUSION_PROXIMITY_WINDOW;
    const newLo = hunk.newStart - EXCLUSION_PROXIMITY_WINDOW;
    const newHi = hunk.newStart + Math.max(hunk.newLen, 1) + EXCLUSION_PROXIMITY_WINDOW;
    for (const s of oldSites) if (s.line >= oldLo && s.line <= oldHi) touchedSites.push({ ...s, side: 'old' });
    for (const s of newSites) if (s.line >= newLo && s.line <= newHi) touchedSites.push({ ...s, side: 'new' });
  }
  const seen = new Set();
  const sites = touchedSites.filter(s => {
    const key = `${s.side}:${s.statKey}:${s.line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { touched: sites.length > 0, sites };
}

// Prints the loud, hard-to-miss caveat + corpus-scan recipe used whenever
// detectRebuildLoopTouch() finds a hit. Kept separate from the normal summary
// so both the --json and text code paths render it identically.
function printCannotAutoVerifyBanner(rebuildLoopTouch) {
  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('🛑 CANNOT AUTO-VERIFY — rebuild-all-reviews.js exclusion loop touched');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('This diff lands near one or more logExclusion(...) call sites inside');
  console.log('rebuild-all-reviews.js\'s own inline exclusion loop — the code that');
  console.log('ACTUALLY decides what lands in reviews.json. decideInclusion() in this');
  console.log('tool is a hand-maintained mirror of review-guards.js only; it does not');
  console.log('execute this code, so a 0-flip Phase A result above does NOT mean the');
  console.log('real rebuild is unaffected (task #1926: a check landed only in');
  console.log('review-guards.js, this tool reported 0 flips, and a direct corpus scan');
  console.log('found 722 reviews across 78 outlets would flip once the same check was');
  console.log('wired into the real loop).');
  console.log('');
  console.log('Touched call site(s):');
  for (const s of rebuildLoopTouch.sites.slice(0, 20)) {
    console.log(`  - line ${s.line} (${s.side}): logExclusion("${s.statKey}", ...)`);
  }
  if (rebuildLoopTouch.sites.length > 20) console.log(`  ...and ${rebuildLoopTouch.sites.length - 20} more`);
  console.log('');
  console.log('BEFORE MERGING — run a direct corpus scan against the actual changed');
  console.log('condition (not this tool\'s replay):');
  console.log('  1. Identify the exact condition guarding the logExclusion(...) call(s) above.');
  console.log('  2. Write a one-off script that require()s the changed predicate/module');
  console.log('     directly and evaluates it against every file under data/review-texts/*/*.json');
  console.log('     — count how many currently-includable files flip to excluded (or back).');
  console.log('     (Same pattern as task #1926\'s ad hoc scan: node -e requiring');
  console.log('     explainOutletDomainMismatch over the full corpus.)');
  console.log('  3. Paste the corpus-scan count to the user before merging — this tool\'s');
  console.log('     flip count above does not cover this change.');
  console.log('  Direct before/after rebuild: node scripts/cloud-run-script.js --review-texts --timeout=55 scripts/rebuild-inclusion-diff.js --base=<40-char sha> --head=<40-char sha>');
  console.log('');
  console.log('Note: this check is anchored on logExclusion(...) call sites specifically —');
  console.log('it cannot see an inclusion-affecting change with NO logExclusion(...) call');
  console.log('nearby at all (e.g. widening a bare `return;` guard). If this diff touches');
  console.log('exclusion-shaped logic without a nearby logExclusion(...) call, do the corpus');
  console.log('scan above regardless of whether this banner fired.');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
}

// ─── Load two versions of review-guards ──────────────────────────────────────

// Copy into libDir every sibling module (`require('./x')`) that the files
// already there load, transitively: the BASE_REF version when it exists,
// else the working-tree one. Keeps the baseline sandbox loadable as lib
// files gain dependencies.
function materializeSiblingRequires(libDir) {
  const reqRe = /require\(\s*['"]\.\/([A-Za-z0-9_.-]+?)(?:\.js)?['"]\s*\)/g;
  const queue = fs.readdirSync(libDir).filter(f => f.endsWith('.js'));
  const seen = new Set(queue);
  while (queue.length) {
    const file = queue.shift();
    const src = fs.readFileSync(path.join(libDir, file), 'utf8');
    for (const m of src.matchAll(reqRe)) {
      const dep = `${m[1]}.js`;
      if (seen.has(dep)) continue;
      seen.add(dep);
      const dest = path.join(libDir, dep);
      if (fs.existsSync(dest)) continue;
      try {
        const depSrc = execSync(`git show ${BASE_REF}:scripts/lib/${dep}`, {
          cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
        });
        fs.writeFileSync(dest, depSrc);
      } catch {
        const wt = path.join(REPO_ROOT, 'scripts/lib', dep);
        if (!fs.existsSync(wt)) continue;
        fs.copyFileSync(wt, dest);
      }
      queue.push(dep);
    }
  }
}

function loadBaselineGuards() {
  // Dump HEAD's version of review-guards.js + date-utils.js to a temp dir so we
  // can require() them independently from the working-tree version.
  const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'scoring-delta-'));
  TMP_DIRS_TO_CLEAN.push(tmpDir);
  // Mirror the repo layout (<tmp>/scripts/lib + <tmp>/data -> repo data/) so a
  // baseline lib's `__dirname/../../data/...` require resolves. With a flat
  // <tmp>/lib it resolved to /tmp/data and every Phase A replay died with
  // MODULE_NOT_FOUND on data/west-end-venues.json (venue-classification.js,
  // reached via cross-market-guard -> tr-late-review-guard; BRO-5238). Same
  // fix Phase B (loadBaselineRebuildHelpers) already carries.
  const baselineLibDir = path.join(tmpDir, 'scripts', 'lib');
  fs.mkdirSync(baselineLibDir, { recursive: true });
  fs.symlinkSync(path.join(REPO_ROOT, 'data'), path.join(tmpDir, 'data'), 'dir');

  // Materialize ALL of BASE_REF's scripts/lib first, so a transitive require
  // added to any sandboxed guard resolves to its baseline copy. The hand-picked
  // list below went stale twice: failed-fetch-policy.js (BRO-39) and
  // title-match.js, a top-level cross-market-guard.js require that made every
  // run die with MODULE_NOT_FOUND (BRO-4287). A BASE_REF with no scripts/lib
  // at all is not supported (throws). The explicit copies below keep their
  // working-tree fallback for a BASE_REF that predates an individual file.
  try {
    const stage = path.join(tmpDir, 'stage');
    fs.mkdirSync(stage, { recursive: true });
    execSync(`git archive ${BASE_REF} -- scripts/lib | tar -x -C '${stage}'`,
      { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], shell: '/bin/bash' });
    fs.cpSync(path.join(stage, 'scripts', 'lib'), baselineLibDir, { recursive: true });
  } catch (e) {
    throw new Error(`Could not archive ${BASE_REF}:scripts/lib — ${e.message}`);
  }

  try {
    const guardsSrc = execSync(`git show ${BASE_REF}:scripts/lib/review-guards.js`, {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    fs.writeFileSync(path.join(baselineLibDir, 'review-guards.js'), guardsSrc);
  } catch (e) {
    throw new Error(`Could not load ${BASE_REF}:scripts/lib/review-guards.js — ${e.message}`);
  }

  // Include date-utils.js (dependency of review-guards) — but since we're not
  // changing it, the working-tree version is fine. Use a symlink-style require
  // remap. Actually simpler: copy date-utils from HEAD too, to be safe.
  try {
    const dateUtilsSrc = execSync(`git show ${BASE_REF}:scripts/lib/date-utils.js`, {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    fs.writeFileSync(path.join(baselineLibDir, 'date-utils.js'), dateUtilsSrc);
  } catch {
    // date-utils may not be in BASE_REF — fall back to working-tree copy
    fs.copyFileSync(
      path.join(REPO_ROOT, 'scripts/lib/date-utils.js'),
      path.join(baselineLibDir, 'date-utils.js')
    );
  }

  // date-guard.js (+ its dependency wrong-production-autoclear.js) and
  // failed-fetch-policy.js (a direct review-guards.js require, BRO-39 —
  // review-guards.js at HEAD requires it but the baseline sandbox never
  // materialized it, so loadBaselineGuards() threw MODULE_NOT_FOUND on
  // every run once that require landed): the pre-window inclusion predicate
  // lives in date-guard.js (card 386637c5). Materialize the BASE_REF copies
  // so threshold/predicate changes replay per side. If BASE_REF predates a
  // file entirely, the WORKING-TREE copy is used for that baseline side —
  // the baseline then behaves like the working tree (silent zero-delta for
  // that guard). Acceptable: date-guard.js has existed since 2026-05-25,
  // and BASE_REF defaults to HEAD. Baselines that HAVE date-guard.js but lack
  // evaluatePreWindowInclusion take simulateInclusion's legacy inline branch.
  for (const dep of ['date-guard.js', 'wrong-production-autoclear.js', 'failed-fetch-policy.js', 'cross-market-guard.js']) {
    try {
      const src = execSync(`git show ${BASE_REF}:scripts/lib/${dep}`, {
        cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      });
      fs.writeFileSync(path.join(baselineLibDir, dep), src);
    } catch {
      fs.copyFileSync(
        path.join(REPO_ROOT, 'scripts/lib', dep),
        path.join(baselineLibDir, dep)
      );
    }
  }

  // Close over every sibling require('./x') the copied files make, so a new
  // lib dependency can't break the baseline sandbox again (BRO-39
  // failed-fetch-policy.js, BRO-4258 title-match.js/url-slug.js: each time a
  // guard gained a require, this list lagged and every run died on
  // MODULE_NOT_FOUND).
  // A pre-BRO-3963 baseline has the same gate inline in the rebuild. Use the
  // extracted gate with that baseline's own guard/dependency versions.
  const dedupPath = path.join(baselineLibDir, 'duplicate-of-exclusion.js');
  if (!fs.existsSync(dedupPath)) fs.copyFileSync(path.join(__dirname, 'lib/duplicate-of-exclusion.js'), dedupPath);
  materializeSiblingRequires(baselineLibDir);

  // Clear require cache and load baseline
  const baselinePath = path.join(baselineLibDir, 'review-guards.js');
  delete require.cache[require.resolve(baselinePath)];
  const guards = require(baselinePath);
  const dgPath = path.join(baselineLibDir, 'date-guard.js');
  delete require.cache[require.resolve(dgPath)];
  const prPath = path.join(baselineLibDir, 'wrong-production-autoclear.js');
  delete require.cache[require.resolve(prPath)];
  // cross-market-guard.js carries the auto-clear ctx computation
  // (outletIsUkSideSelfHealRegion). Its requires (top-level title-match, lazy
  // inline ones) resolve against the full baseline scripts/lib copied above.
  const cmPath = path.join(baselineLibDir, 'cross-market-guard.js');
  delete require.cache[require.resolve(cmPath)];
  const prsPath = path.join(baselineLibDir, 'prior-run-sibling.js');
  delete require.cache[require.resolve(prsPath)];
  const cvPath = path.join(baselineLibDir, 'content-verifier.js');
  const nrPath = path.join(baselineLibDir, 'non-review-url-patterns.js');
  if (fs.existsSync(nrPath)) delete require.cache[require.resolve(nrPath)];
  const cmcPath = path.join(baselineLibDir, 'cross-market-contamination.js'); // BRO-8231
  if (fs.existsSync(cmcPath)) delete require.cache[require.resolve(cmcPath)];
  // BRO-8471: the anticipatory recheck must use EACH side's gate. It used the
  // top-level working-tree require for both sides, so a content-filters.js grace
  // change always reported 0 newly included.
  const cfPath = path.join(baselineLibDir, 'content-filters.js');
  if (fs.existsSync(cfPath)) delete require.cache[require.resolve(cfPath)];
  // BRO-9311: each side's long-runner pass scope (a baseline without
  // preOpeningPassScope skipped the whole pass for long runners).
  const lrPath = path.join(baselineLibDir, 'long-runner-registry.js');
  if (fs.existsSync(lrPath)) delete require.cache[require.resolve(lrPath)];
  return {
    ...guards,
    __longRunnerLib: fs.existsSync(lrPath) ? require(lrPath) : {},
    __contentFilters: fs.existsSync(cfPath) ? require(cfPath) : {},
    __contentFiltersSrc: fs.existsSync(cfPath) ? fs.readFileSync(cfPath, 'utf8') : '',
    __classALib: fs.existsSync(cmcPath) ? require(cmcPath) : {},
    __contentVerifier: fs.existsSync(cvPath) ? require(cvPath) : {},
    __nonReviewUrlPatterns: fs.existsSync(nrPath) ? require(nrPath) : {},
    __dateGuard: require(dgPath),
    __priorRunLib: require(prPath),
    __crossMarketLib: require(cmPath),
    __priorRunSiblingLib: require(prsPath),
    ...loadDedupGuards(baselineLibDir),
  };
}

function loadWorkingTreeGuards() {
  const wtPath = path.resolve(REPO_ROOT, 'scripts/lib/review-guards.js');
  delete require.cache[require.resolve(wtPath)];
  const guards = require(wtPath);
  const dgPath = path.resolve(REPO_ROOT, 'scripts/lib/date-guard.js');
  delete require.cache[require.resolve(dgPath)];
  const prPath = path.resolve(REPO_ROOT, 'scripts/lib/wrong-production-autoclear.js');
  delete require.cache[require.resolve(prPath)];
  const cmPath = path.resolve(REPO_ROOT, 'scripts/lib/cross-market-guard.js');
  delete require.cache[require.resolve(cmPath)];
  const prsPath = path.resolve(REPO_ROOT, 'scripts/lib/prior-run-sibling.js');
  delete require.cache[require.resolve(prsPath)];
  const cmcWtPath = path.resolve(REPO_ROOT, 'scripts/lib/cross-market-contamination.js'); // BRO-8231
  delete require.cache[require.resolve(cmcWtPath)];
  const cfWtPath = path.resolve(REPO_ROOT, 'scripts/lib/content-filters.js'); // BRO-8471
  delete require.cache[require.resolve(cfWtPath)];
  const lrWtPath = path.resolve(REPO_ROOT, 'scripts/lib/long-runner-registry.js'); // BRO-9311
  delete require.cache[require.resolve(lrWtPath)];
  return {
    ...guards,
    __longRunnerLib: require(lrWtPath),
    __contentFilters: require(cfWtPath),
    __contentFiltersSrc: fs.readFileSync(cfWtPath, 'utf8'),
    __classALib: require(cmcWtPath),
    __contentVerifier: require(path.resolve(REPO_ROOT, 'scripts/lib/content-verifier.js')),
    __nonReviewUrlPatterns: require(path.resolve(REPO_ROOT, 'scripts/lib/non-review-url-patterns.js')),
    __dateGuard: require(dgPath),
    __priorRunLib: require(prPath),
    __crossMarketLib: require(cmPath),
    __priorRunSiblingLib: require(prsPath),
    ...loadDedupGuards(path.join(REPO_ROOT, 'scripts/lib')),
  };
}

// ─── Load two versions of rebuild-helpers (Phase B) ──────────────────────────

// Dumps HEAD's scripts/lib + scripts/llm-scoring to a temp directory so
// rebuild-helpers and its transitive deps (score-extractors, score-parsers,
// review-normalization, text-cleaning, score-calibration, date-utils, etc.)
// resolve against HEAD's copies — isolated from the working-tree versions.
function loadBaselineScoring() {
  const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'scoring-delta-b-'));
  TMP_DIRS_TO_CLEAN.push(tmpDir);
  const libDir = path.join(tmpDir, 'scripts', 'lib');
  const llmDir = path.join(tmpDir, 'scripts', 'llm-scoring');
  fs.mkdirSync(libDir, { recursive: true });
  fs.mkdirSync(llmDir, { recursive: true });

  // Stream HEAD's scripts/lib + scripts/llm-scoring into tmpDir via git archive.
  // Using pipe/tar keeps the directory structure intact so relative require()
  // paths inside rebuild-helpers ('./score-parsers', '../llm-scoring/...') all
  // resolve to baseline copies, not working-tree copies.
  try {
    execSync(
      `git archive ${BASE_REF} -- scripts/lib scripts/llm-scoring | tar -x -C '${tmpDir}'`,
      { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], shell: '/bin/bash' }
    );
  } catch (e) {
    throw new Error(`Could not archive ${BASE_REF}:scripts/lib + scripts/llm-scoring — ${e.message}`);
  }

  const baselinePath = path.join(libDir, 'rebuild-helpers.js');
  if (!fs.existsSync(baselinePath)) {
    throw new Error(`Baseline rebuild-helpers.js missing after git archive at ${baselinePath}`);
  }
  // Give the baseline libs the repo's data/ directory. score-parsers lazy-loads
  // data/outlet-registry.json via __dirname/../../data — inside the tmpDir
  // extract that path doesn't exist, so outlet star scales (NY Post /4) fell
  // back to /5 and the BASELINE mis-scored every outlet-scale review, reporting
  // phantom flips the working tree didn't cause (4 false NY Post flips,
  // 2026-07-11). Symlink is read-only usage; tmpDir is cleaned after the run.
  const dataLink = path.join(tmpDir, 'data');
  if (!fs.existsSync(dataLink)) {
    fs.symlinkSync(path.join(REPO_ROOT, 'data'), dataLink, 'dir');
  }
  // Purge any previously cached module under this tmpDir path (should be none,
  // but be defensive in case the script is imported in a long-running process).
  for (const cached of Object.keys(require.cache)) {
    if (cached.startsWith(tmpDir)) delete require.cache[cached];
  }
  return require(baselinePath);
}

function loadWorkingTreeScoring() {
  const wtPath = path.resolve(REPO_ROOT, 'scripts/lib/rebuild-helpers.js');
  // Clear wtPath AND its transitive deps so Phase B sees the working-tree
  // versions even if Node cached them from an earlier require in this process.
  for (const cached of Object.keys(require.cache)) {
    if (cached.startsWith(path.resolve(REPO_ROOT, 'scripts/lib/'))
        || cached.startsWith(path.resolve(REPO_ROOT, 'scripts/llm-scoring/'))) {
      delete require.cache[cached];
    }
  }
  return require(wtPath);
}

// ─── Decision replay ─────────────────────────────────────────────────────────

/**
 * Resolves a review's effective date for the dateless-revival/stale-date-guard/
 * anticipatory-grace replays below (BRO-3338). Deliberately parseDate(publishDate)
 * ONLY — no URL-date fallback, unlike rebuild-all-reviews.js:1380-1387's
 * reviewDate. Two reasons, both found in ship-check's adversarial review:
 *   1. extractDateFromUrl lives in url-date.js (re-exported by rebuild-helpers.js), NOT sandboxed
 *      per-side (only date-guard.js/wrong-production-autoclear.js/
 *      failed-fetch-policy.js/cross-market-guard.js are, in
 *      loadBaselineGuards/loadWorkingTreeGuards below) — a URL-fallback-using
 *      version would silently use the SAME working-tree extractDateFromUrl on
 *      both replay sides, so a change to extractDateFromUrl itself could
 *      never show up as a delta through these date replays. BRO-6628 closes that
 *      blind spot separately: Phase B compares baselineScoring.extractDateFromUrl
 *      against the working tree's per URL (lib/url-date-replay.js) and reports the
 *      "URL DATE CHANGED" count, which feeds totalFlips and the exit code.
 *   2. Guard 3 below (the inline pre-window/date-guard check, ~line 940) only
 *      fires when `review.publishDate` itself is truthy — it does NOT use
 *      this resolved date. A URL-fallback-derived hasUsableDate could clear a
 *      dateless-revival hold here while Guard 3 stays silent (no publishDate
 *      to gate on), reporting a review as included when rebuild's own
 *      dated-guard fall-through (rebuild-all-reviews.js:1577-1604, which DOES
 *      use the URL-resolved reviewDate) would immediately re-exclude it —
 *      a phantom inclusion.
 * Matches this file's EXISTING precedent for date-based ctx (the
 * wrongShowUkUrl/UkDualMarket dateMismatchOver90d/isDateMismatch calcs above
 * already use parseDate(review.publishDate) only, no URL fallback).
 *
 * @param {object} review
 * @returns {Date|null}
 */
// Every export of a module (function source or constant value), so a
// constant/helper-only edit counts as a change (BRO-4855).
function moduleFingerprint(lib) {
  if (!lib) return '';
  return Object.keys(lib).sort().map((k) => `${k}=${String(lib[k])}`).join('\n');
}

function resolveReviewDate(review) {
  if (!review.publishDate) return null;
  const d = parseDate(review.publishDate);
  return (d && !isNaN(d.getTime())) ? d : null;
}

/**
 * Replays the inclusion decision for a single review under a given guards
 * module. Returns `{included, reason}`.
 *
 * We model the primary scoring-logic exclusions: temporal override +
 * contentVerification promotion to wrongProduction + existing review flags.
 * This is a subset of rebuild-all-reviews.js's full decision chain, but
 * captures the path that the Giant/temporal incident flowed through.
 */
// Every show a review URL is filed under (flagged files included), keyed the
// same way as rebuild-all-reviews.js's urlShowIdsAll / normalizeUrlForDedup.
// Corpus-level data, identical on both replay sides; built once per guards
// module so a canonicalizeUrlForDedup change is still modelled per side.
const _urlShowIdsAllCache = new WeakMap();
function urlKeyForCrossShowIndex(url, guards) {
  if (!url || typeof guards.canonicalizeUrlForDedup !== 'function') return null;
  const canon = guards.canonicalizeUrlForDedup(url);
  if (!canon) return null;
  return canon.replace(/^https?:\/\//, '').replace(/^www\./, '');
}
function getUrlShowIdsAll(guards) {
  if (_urlShowIdsAllCache.has(guards)) return _urlShowIdsAllCache.get(guards);
  const index = new Map();
  let skipIds = new Set();
  try {
    const showsRaw = JSON.parse(fs.readFileSync(SHOWS_FILE, 'utf8'));
    skipIds = new Set((showsRaw.shows || showsRaw).filter(s => s && s._skipCrossShowDupe).map(s => s.id));
  } catch {}
  try {
    for (const sid of listShowDirs(REVIEW_TEXTS_DIR)) {
      if (skipIds.has(sid)) continue;
      const sDir = path.join(REVIEW_TEXTS_DIR, sid);
      for (const f of fs.readdirSync(sDir).filter(x => x.endsWith('.json'))) {
        try {
          const d = JSON.parse(fs.readFileSync(path.join(sDir, f), 'utf8'));
          const key = urlKeyForCrossShowIndex(d.url, guards);
          if (!key) continue;
          if (!index.has(key)) index.set(key, new Set());
          index.get(key).add(sid);
        } catch {}
      }
    }
  } catch {}
  _urlShowIdsAllCache.set(guards, index);
  return index;
}

// Raw shows.json entries, for prior-run-sibling lookups (set in main()).
let ALL_SHOWS_RAW = [];
function preWindowPriorRunsFor(show, guards) {
  const fn = guards.__priorRunSiblingLib?.preWindowExemptPriorRuns;
  return fn && show?.raw ? fn(show.raw, ALL_SHOWS_RAW) : show?.priorRuns;
}

const _directorGuardMaps = new WeakMap();
function directorGuardMapFor(guards) {
  if (!_directorGuardMaps.has(guards)) {
    const build = guards.__priorRunSiblingLib?.buildMultiProdDirectorGuard;
    _directorGuardMaps.set(guards, build ? build(ALL_SHOWS_RAW) : {});
  }
  return _directorGuardMaps.get(guards);
}

function listingPatternsKey(guards) {
  const lib = (guards && guards.__nonReviewUrlPatterns) || {};
  return JSON.stringify((lib.LISTING_PAGE_URL_PATTERNS || []).map(p => [String(p.host), String(p.path), p.reason, String(p.exceptHosts || '')]))
    + String(lib.listingPageUrlReason || '');
}

// BRO-8229: mirrors rebuild-all-reviews.js's class-A veto on the allowCrossMarket auto-clear.
// BRO-8231: one veto per side, built from THAT side's classifier (guards.__classALib), so a
// classifier-only edit shows up as a flip instead of both replays using the new code.
const _classAVetoBySide = new Map();
function classAVeto(guards) {
  const lib = (guards && guards.__classALib && guards.__classALib.makeClassAVeto) ? guards.__classALib : require('./lib/cross-market-contamination');
  if (!_classAVetoBySide.has(lib)) _classAVetoBySide.set(lib, lib.makeClassAVeto(ALL_SHOWS_RAW || [], parseDate));
  return _classAVetoBySide.get(lib);
}

// BRO-8231: thresholds + title normaliser the classifier reads are module constants/helpers, so
// function toString() alone misses a NEAR_SIBLING_DAYS / FAR_OWN_SHOW_DAYS edit.
function classALibFingerprint(lib) {
  if (!lib) return '';
  return JSON.stringify(Object.keys(lib).sort().map(k => [k, typeof lib[k] === 'function' ? lib[k].toString() : lib[k]]))
    + String(lib.NEAR_SIBLING_DAYS) + String(lib.FAR_OWN_SHOW_DAYS);
}

function decideInclusion(review, show, guards, filePath) {
  // BRO-4890: mirrors rebuild-all-reviews.js skippedCancelledBeforeOpening /
  // skippedUnverifiableWebSearchRow (same predicates, same order as explainExclusion).
  // The row predicate reads review.sources, review.humanReviewScore and
  // review.adjudicatedScore, which is why those are in FLAG_FIELDS.
  // BRO-2453: shared with the rebuild loop; replayed under the passed (baseline or working) guards.
  // tolerateMissing: a BASE_REF module may predate a predicate. decideInclusion reads review.sources,
  // review.humanReviewScore and review.adjudicatedScore through isUnverifiableWebSearchRow (FLAG_FIELDS).
  const early = (guards.decideEarlyFileExclusion || require('./lib/review-guards').decideEarlyFileExclusion)(review, show, { guards, tolerateMissing: true });
  if (early) return { included: false, reason: early.reason };
  // 1. Already-flagged top-level exclusions. A static wrongShow/wrongProduction
  // flag on disk does NOT mean rebuild-all-reviews.js excludes the review — the
  // rebuild's auto-clear paths (shouldAutoClearWrongShowUkUrl, shouldAutoClearWrongShow,
  // shouldAutoClearWrongProduction — scripts/lib/wrong-production-autoclear.js) strip
  // the flag BEFORE this check runs. Replay those same predicates here, under
  // whichever guards module the caller passed (baseline or working-tree), so a
  // predicate change flips this decision exactly like it flips the rebuild's
  // (task #1163 — this replay previously modeled the flags as static/identical
  // on both sides, so it could never surface a regression in the auto-clear logic
  // itself). BRO-3338: replays ALL 10 shouldAutoClear* predicates
  // wrong-production-autoclear.js exports and rebuild-all-reviews.js actually
  // calls (shouldAutoClearWrongShow, shouldAutoClearWrongShowUkUrl,
  // shouldAutoClearWrongProduction, shouldAutoClearWrongProductionUkDualMarket,
  // shouldAutoClearWrongProductionPriorRun, shouldAutoClearWrongProductionTourLeg,
  // shouldAutoClearDatelessRevival, shouldAutoClearStaleDateGuard,
  // shouldAutoClearAnticipatoryGrace, shouldAutoClearWrongProductionUrlYear).
  // scripts/scoring-delta-autoclear-coverage.test.mjs's drift-guard test fails
  // if an 11th predicate is added to rebuild-all-reviews.js without a matching
  // branch here (or an explicit ALLOWED_UNREPLAYED entry with a reason).
  // Invariant every branch below relies on for correctness regardless of the
  // order they run in: every one of these predicates either leaves
  // wrongProductionCleared/wrongShowCleared untouched or fully clears it —
  // none of them does a partial mutation without clearing — so OR-ing their
  // results together is order-independent. A hypothetical 11th predicate that
  // broke that invariant (partial-mutation-without-clear) would need this
  // reasoning revisited.
  const autoClear = guards.__priorRunLib || {};

  let wrongShowCleared = false;
  if (review.wrongShow === true) {
    if (typeof autoClear.shouldAutoClearWrongShowUkUrl === 'function') {
      let dateMismatchOver90d = false;
      if (review.publishDate && show?.earliestDate) {
        const reviewDate = parseDate(review.publishDate);
        const preWindowDays = guards.__dateGuard?.PRE_WINDOW_DAYS ?? 60;
        if (reviewDate && !isNaN(reviewDate.getTime())
            && (new Date(show.earliestDate).getTime() - reviewDate.getTime()) > preWindowDays * 86400000) {
          dateMismatchOver90d = true;
        }
      }
      wrongShowCleared = autoClear.shouldAutoClearWrongShowUkUrl(review, {
        isLondonMarketShow: isLondonMarket(show?.category),
        isUkOutletUrl: !!(review.url && isUkOutletUrl(review.url)),
        dateMismatchOver90d,
      });
    }
    if (!wrongShowCleared && typeof autoClear.shouldAutoClearWrongShow === 'function') {
      wrongShowCleared = autoClear.shouldAutoClearWrongShow(review);
    }
  }

  let wrongProductionCleared = false;

  // PriorRun/TourLeg/DatelessRevival/StaleDateGuard/AnticipatoryGrace
  // (BRO-3338) all live inside rebuild-all-reviews.js's ONE pre-opening-guard
  // loop (rebuild-all-reviews.js:1354-1533), which itself is skipped entirely
  // for a show with no earliestDate or a pre-2015 West End long runner
  // (rebuild-all-reviews.js:1355-1359: `if (!showEarliest) continue; if
  // (showLongRunWE.has(sid)) continue;`). Gate all 5 replays the same way —
  // ship-check's adversarial review found that without this, the replay
  // could clear a stale flag on one of those shows' files that rebuild would
  // never even evaluate (the flag can only exist there from before the show
  // was reclassified, e.g. a retroactive long-runner correction).
  // BRO-9311: rebuild now runs the priorRun/tourLeg auto-clear for long
  // runners too; everything after it stays skipped for them. Same gate here.
  // Per side (BRO-9311): this side's scope helper, or the old whole-pass skip
  // for a baseline that predates it, so a scope change shows up as flips.
  const sideLr = guards.__longRunnerLib || {};
  const longRunner = (typeof sideLr.isLongRunningProduction === 'function' ? sideLr.isLongRunningProduction : isLongRunningProduction)(show);
  const passScope = typeof sideLr.preOpeningPassScope === 'function'
    ? sideLr.preOpeningPassScope(!!show?.earliestDate, longRunner)
    : (({ hasEarliest }) => ({ autoClears: hasEarliest && !longRunner, guards: hasEarliest && !longRunner }))({ hasEarliest: !!show?.earliestDate });
  const inAutoClearLoop = passScope.autoClears;
  const inPreOpeningGuardLoop = passScope.guards;

  if (inAutoClearLoop) {
    // PriorRun/TourLeg auto-clear — mirrors rebuild-all-reviews.js:1418's exact
    // call shape. Cheapest of the BRO-3338 additions: both predicates take
    // (data, show) with no ctx object, reading only show.priorRuns/show.tourLegs
    // — both already on the show summary main() builds. (Previously left out
    // under a stale "needs per-file provenance not modeled here" comment that
    // no longer applied once the summary carried priorRuns/tourLegs.)
    if (review.wrongProduction === true) {
      const priorRunClear = typeof autoClear.shouldAutoClearWrongProductionPriorRun === 'function'
        && autoClear.shouldAutoClearWrongProductionPriorRun(review, show);
      const tourLegClear = typeof autoClear.shouldAutoClearWrongProductionTourLeg === 'function'
        && autoClear.shouldAutoClearWrongProductionTourLeg(review, show);
      if ((priorRunClear || tourLegClear) && !classAVeto(guards)(review, show)) wrongProductionCleared = true; // BRO-8231
    }

  }

  if (inPreOpeningGuardLoop) {
    // Dateless-revival auto-clear — mirrors rebuild-all-reviews.js:1393's
    // hasUsableDate ctx (parseDate(publishDate) only — see resolveReviewDate's
    // docstring for why the URL-date fallback is deliberately NOT replayed).
    if (!wrongProductionCleared && review.wrongProduction === true
        && typeof autoClear.shouldAutoClearDatelessRevival === 'function') {
      const reviewDate = resolveReviewDate(review);
      wrongProductionCleared = autoClear.shouldAutoClearDatelessRevival(review, { hasUsableDate: !!reviewDate, show: show?.raw || show, classA: classAVeto(guards)(review, show) });
    }

    // Collected-before-previews auto-clear (BRO-4855) — mirrors the rebuild's
    // call right after the dateless-revival one ({ hasUsableDate, show }; the
    // show summary carries previewsStartDate/openingDate/priorRuns/tourLegs).
    if (!wrongProductionCleared && review.wrongProduction === true
        && typeof autoClear.shouldAutoClearCollectedBeforePreviews === 'function') {
      // Same effective date as the rebuild (guarded publishDate, else a full
      // url date): resolveGuardReviewDate is the rebuild's own resolver.
      wrongProductionCleared = autoClear.shouldAutoClearCollectedBeforePreviews(review, {
        hasUsableDate: !!resolveGuardReviewDate(review, show?.raw || show), show,
        classA: classAVeto(guards)(review, show),
      });
    }


    // Stale dated guard auto-clear — mirrors rebuild-all-reviews.js's block:
    // isDatedGuardNote (both 'Pre-opening guard:' and 'Date guard:' notes), no
    // manual/human override, evaluateDateGuard on the CURRENT run only
    // (priorRuns/tourLegs: null, BRO-5261 retro-review) and the
    // inheritReviews:false prior-run refusal (BRO-5285).
    const isDatedNote = typeof autoClear.isDatedGuardNote === 'function'
      ? autoClear.isDatedGuardNote(review.wrongProductionNote)
      : String(review.wrongProductionNote || '').startsWith('Pre-opening guard:');
    if (!wrongProductionCleared && review.wrongProduction === true
        && isDatedNote
        && !review.wrongProductionManualClear
        && !humanClearsWrongProduction(review)
        && !review.allowEarlyDate
        && typeof autoClear.shouldAutoClearStaleDateGuard === 'function'
        && typeof guards.__dateGuard?.evaluateDateGuard === 'function') {
      const reviewDate = resolveReviewDate(review);
      if (reviewDate) {
        const dgDecision = guards.__dateGuard.evaluateDateGuard({ pubDate: reviewDate, show, outletId: review.outletId, priorRuns: null, tourLegs: null });
        const optOutRun = typeof autoClear.isWithinOptOutPriorRun === 'function'
          && autoClear.isWithinOptOutPriorRun(reviewDate, show?.priorRuns);
        wrongProductionCleared = autoClear.shouldAutoClearStaleDateGuard(review, { nowInWindow: dgDecision.flag === false && !optOutRun }) && !classAVeto(guards)(review, show); // BRO-8231
      }
    }

    // Stale anticipatory-gate auto-clear (BRO-39) — mirrors rebuild-all-reviews.js:
    // 1508-1531's outer gate (own reason + no manual/human override + resolvable
    // openingDate) and its isAnticipatoryPreviewPost(...).rejected recheck ctx.
    if (!wrongProductionCleared && review.wrongProduction === true
        && review.wrongProductionReason === 'anticipatory_pre_opening_post'
        && !review.wrongProductionManualClear
        && !humanClearsWrongProduction(review)
        && !review.allowEarlyDate
        && show?.openingDate
        && typeof autoClear.shouldAutoClearAnticipatoryGrace === 'function') {
      const reviewDate = resolveReviewDate(review);
      if (reviewDate) {
        // BRO-8471: this side's gate, not always the working tree's.
        const sideFilters = (guards.__contentFilters && guards.__contentFilters.isAnticipatoryPreviewPost)
          ? guards.__contentFilters : { isAnticipatoryPreviewPost };
        const stillRejected = sideFilters.isAnticipatoryPreviewPost(
          reviewDate.toISOString().slice(0, 10),
          new Date(show.openingDate).toISOString().slice(0, 10),
          review.outletId,
          {
            category: show?.category,
            previewsStartDate: show?.previewsStartDate,
            url: review.url, // BRO-8471
            text: review.fullText || review.wrongFullText,
            showVenue: (show?.raw || show)?.venue,
            humanReviewedEarlyPublish: review.humanReviewedEarlyPublish === true,
          }
        ).rejected;
        wrongProductionCleared = autoClear.shouldAutoClearAnticipatoryGrace(review, { stillRejected }) && !classAVeto(guards)(review, show); // BRO-8231
      }
    }
  }

  // URL-year auto-clear (WE/OB false positives) — mirrors rebuild-all-reviews.js:
  // 2615-2621's outer gate and reuses the SAME cvBlocksClear/isShowListingUrl
  // ctx computation as the UK-dual-market block below (identical shared
  // helpers, cvBlocksUkWrongProductionAutoClear + the whatsonstage/broadwayworld
  // listing-page regex + isEvergreenListingUrl).
  if (!wrongProductionCleared && review.wrongProduction === true
      && review.wrongProductionNote && review.wrongProductionNote.includes('URL contains year')
      && (isLondonMarket(show?.category) || show?.category === 'off-broadway'
        || urlYearNoteIsShowTitleYear(review.wrongProductionNote, show?.raw || show, review.url))
      && typeof autoClear.shouldAutoClearWrongProductionUrlYear === 'function') {
    const cvBlocksClear = typeof guards.cvBlocksUkWrongProductionAutoClear === 'function'
      ? guards.cvBlocksUkWrongProductionAutoClear(review.contentVerification)
      : false;
    const isShowListingUrl = !!review.url && (/(?:whatsonstage|broadwayworld)\.com\/shows?\//i.test(review.url)
      || isEvergreenListingUrl(review.url));
    wrongProductionCleared = autoClear.shouldAutoClearWrongProductionUrlYear(review, {
      isLondonOrOffBroadway: isLondonMarket(show?.category) || show?.category === 'off-broadway',
      urlYearIsShowTitleYear: urlYearNoteIsShowTitleYear(review.wrongProductionNote, show?.raw || show, review.url),
      cvBlocksClear,
      isShowListingUrl,
      classA: classAVeto(guards)(review, show),
    });
  }

  if (review.wrongProduction === true && typeof autoClear.shouldAutoClearWrongProduction === 'function') {
    wrongProductionCleared = wrongProductionCleared || autoClear.shouldAutoClearWrongProduction(review, { classA: classAVeto(guards)(review, show) });
  }
  // UK/dual-market auto-clear (task #1190) — mirrors rebuild-all-reviews.js:2608-2687's
  // ctx computation exactly, including its outer short-circuit (isStructuralFlag ||
  // isDateMismatch skips the whole block there, so isUkUrl/outletIsDualOrUk/etc. are
  // never computed and the predicate can't fire either).
  if (!wrongProductionCleared && review.wrongProduction === true && !review.wrongProductionOverride
      && isLondonMarket(show?.category) && review.url
      && typeof autoClear.shouldAutoClearWrongProductionUkDualMarket === 'function') {
    const wpNote = review.wrongProductionNote || '';
    const isStructuralFlag = autoClear.isStructuralWrongProductionNote
      ? autoClear.isStructuralWrongProductionNote(wpNote)
      : wpNote.includes('Same URL exists') || wpNote.includes('Pre-opening guard')
        || wpNote.includes('days before show opened') || wpNote.includes('URL contains year');
    let isDateMismatch = false;
    if (review.publishDate && show?.earliestDate) {
      const reviewDate = parseDate(review.publishDate);
      const preWindowDays = guards.__dateGuard?.PRE_WINDOW_DAYS ?? 60;
      if (reviewDate && !isNaN(reviewDate.getTime())
          && (new Date(show.earliestDate).getTime() - reviewDate.getTime()) > preWindowDays * 86400000) {
        isDateMismatch = true;
      }
    }
    if (!isStructuralFlag && !isDateMismatch) {
      try {
        // Mirrors rebuild-all-reviews.js:2645-2648's `new URL(data.url)` —
        // a malformed URL throws there and aborts the whole clear attempt
        // (predicate never called). isUkOutletUrl() swallows URL-parse
        // failures internally and returns false, so without this explicit
        // parse the replay would keep evaluating on a malformed URL where
        // production would have bailed out — a real divergence caught by
        // ship-check's adversarial review.
        new URL(review.url);
        const rawOutlet = (review.outletId || review.outlet || '').toLowerCase();
        const canonicalOutlet = normalizeOutletCanonical(rawOutlet);
        // Compute this ctx with the SIDE'S OWN helper, not a harness-local copy.
        // It used to be a hardcoded `=== 'london'` pair here, which meant both
        // replay sides ran the harness's logic: a change to how the rebuild
        // computes this ctx was structurally invisible, the delta read 0, and
        // the gate proved nothing about the code it exists to guard. Found by
        // ship-check's adversarial reviewer on the BRO-591 clearing-side sync.
        // A baseline predating the helper falls back to the london-only form,
        // which IS that baseline's real behaviour — so the delta shows up.
        const sideHelper = guards.__crossMarketLib?.outletIsUkSideSelfHealRegion;
        const outletIsLondonRegion = typeof sideHelper === 'function'
          ? sideHelper(outletRegionMap, canonicalOutlet, rawOutlet)
          : (outletRegionMap[canonicalOutlet] === 'london'
            || outletRegionMap[rawOutlet] === 'london');
        const outletIsDualOrUk = DUAL_MARKET_OUTLETS.has(canonicalOutlet) || outletIsLondonRegion;
        const isUkUrl = isUkOutletUrl(review.url);
        const cvBlocksClear = typeof guards.cvBlocksUkWrongProductionAutoClear === 'function'
          ? guards.cvBlocksUkWrongProductionAutoClear(review.contentVerification)
          : false;
        const isShowListingUrl = /(?:whatsonstage|broadwayworld)\.com\/shows?\//i.test(review.url)
          || isEvergreenListingUrl(review.url);
        wrongProductionCleared = autoClear.shouldAutoClearWrongProductionUkDualMarket(review, {
          isLondonMarketShow: isLondonMarket(show?.category),
          showEarliestDate: show?.earliestDate,
          isUkUrl,
          outletIsDualOrUk,
          outletIsLondonRegion,
          outletIsInternationalTrade: internationalTradeOutlets.has(canonicalOutlet) || internationalTradeOutlets.has(rawOutlet),
          isDateMismatch,
          isShowListingUrl,
          cvBlocksClear,
          classA: classAVeto(guards)(review, show),
        });
      } catch {}
    }
  }

  // Mirrors rebuild-all-reviews.js's skippedNamedNonReviewUrl (same predicate).
  // The predicate reads review.url, review.source and
  // review.namedNonReviewUrlManualClear — which is why those three are in
  // FLAG_FIELDS (scoring-delta-autoclear-coverage.test.mjs checks the names).
  if (typeof guards.isNamedNonReviewUrlRecord === 'function' && guards.isNamedNonReviewUrlRecord(review)) {
    return { included: false, reason: 'namedNonReviewUrl' };
  }
  // BRO-7210: mirrors rebuild-all-reviews.js's skippedSubmissionRefusedUrl (same predicate).
  // The predicate reads review.source, review.url, review.allowNonReviewUrl and review.namedNonReviewUrlManualClear.
  if (typeof guards.isRefusedSubmissionUrlRecord === 'function' && guards.isRefusedSubmissionUrlRecord(review)) {
    return { included: false, reason: 'submissionRefusedUrl' };
  }
  // Mirrors rebuild-all-reviews.js's skippedListingPage (same predicate). Its
  // pattern list is data, so a new forum / repost / tag-page host changes no
  // function source; each side reads its own copy of non-review-url-patterns.js
  // (BRO-6909: theatreboard.co.uk, Ground News and three blogs' /tag/ pages
  // replayed as 0 newly excluded before this branch existed).
  if (review.url && !review.humanReviewScore && !review.manualContentTier) {
    const listingReason = guards.__nonReviewUrlPatterns && guards.__nonReviewUrlPatterns.listingPageUrlReason;
    if (isEvergreenListingUrl(review.url)
        || (review.listingPageUrlManualClear !== true && typeof listingReason === 'function' && listingReason(review.url))) {
      return { included: false, reason: 'listingPage' };
    }
  }
  // Mirrors rebuild-all-reviews.js's skippedBodylessAggregatorScore (BRO-3135,
  // same predicate).
  // The predicate only ever fires on a record carrying a star/score signal, so
  // gate the call on the fields it reads (also keeps FLAG_FIELDS honest: each
  // name below is a real input, per scoring-delta-autoclear-coverage.test.mjs).
  const bodylessGateInputs = ['aggregatorStars', 'originalScore', 'originalScoreNormalized',
    'scoreProvenance', 'productionCorroborated', 'originalScoreSource', 'aggregatorStarsSource',
    'scoreSource', 'humanReviewScore', 'firstSeenAt', 'outletHeadline', 'outletStandfirst'];
  if (bodylessGateInputs.some((f) => review[f] != null)
      && typeof guards.isBodylessAggregatorScoreUncorroborated === 'function'
      && guards.isBodylessAggregatorScoreUncorroborated(review, show)) {
    return { included: false, reason: 'bodylessAggregatorScoreUncorroborated' };
  }
  // Stale "Cross-market: London outlet" flag on a Broadway/off-Broadway show
  // (BRO-4185 E) — mirrors rebuild-all-reviews.js's reverse self-heal block,
  // including its registry-domain, own-window and filed-under-other-show ctx.
  if (!wrongProductionCleared && review.wrongProduction === true && !review.wrongProductionOverride
      && review.url && ['broadway', 'off-broadway'].includes(show?.category || 'broadway')
      && (review.wrongProductionNote || '').startsWith('Cross-market: London outlet')
      && typeof autoClear.shouldAutoClearStaleLondonOutletCrossMarket === 'function') {
    try {
      const revRawOutlet = (review.outletId || review.outlet || '').toLowerCase();
      const revCanonical = normalizeOutletCanonical(revRawOutlet);
      const revId = OUTLET_CANONICAL_ID_MAP[revCanonical] || OUTLET_CANONICAL_ID_MAP[revRawOutlet] || revCanonical;
      const revInfo = (outletRegistry.outlets || {})[revId] || {};
      const revHost = (new URL(review.url).hostname || '').toLowerCase().replace(/^www\./, '');
      const revPrimary = String(revInfo.domain || '').toLowerCase().replace(/^www\./, '');
      let revDateMismatch = false;
      const showStart = show ? earliestShowDate(show) : null;
      if (review.publishDate && showStart) {
        const rd = parseDate(review.publishDate);
        const preWindowDays = guards.__dateGuard?.PRE_WINDOW_DAYS ?? 60;
        if (rd && !isNaN(rd.getTime()) && (new Date(showStart).getTime() - rd.getTime()) > preWindowDays * 86400000) revDateMismatch = true;
      }
      const urlKey = urlKeyForCrossShowIndex(review.url, guards);
      wrongProductionCleared = autoClear.shouldAutoClearStaleLondonOutletCrossMarket(review, {
        isNycMarketShow: true,
        outletIsDualMarket: DUAL_MARKET_OUTLETS.has(revCanonical) || DUAL_MARKET_OUTLETS.has(revRawOutlet)
          || DUAL_MARKET_OUTLETS.has(revId),
        outletRegionNotLondon: outletRegionExplicitlyNotLondon(revInfo),
        urlOnOutletPrimaryDomain: !!revPrimary && (revHost === revPrimary || revHost.endsWith('.' + revPrimary)),
        isUkUrl: isUkOutletUrl(review.url) || /\.(co|org)\.uk$/.test(revHost),
        isDateMismatch: revDateMismatch,
        isShowListingUrl: isEvergreenListingUrl(review.url),
        cvBlocksClear: typeof guards.cvBlocksUkWrongProductionAutoClear === 'function'
          ? guards.cvBlocksUkWrongProductionAutoClear(review.contentVerification)
          : false,
        classA: classAVeto(guards)(review, show),
        inOwnProductionWindow: typeof guards.isReviewWithinOwnProductionWindow === 'function'
          ? guards.isReviewWithinOwnProductionWindow(show, review.publishDate)
          : false,
        urlFiledUnderOtherShow: !!urlKey && (getUrlShowIdsAll(guards).get(urlKey) || new Set()).size > 1,
      });
    } catch {}
  }

  // In-window + slug-match veto (audit S6-T4, BRO-4204): mirrors review-guards.js
  // explainExclusion and rebuild-all-reviews.js's inline wrongProduction /
  // wrongShow gates — a CV/classifier-sourced flag on a review whose URL slug
  // names the show, published inside the production's own run window, is a
  // low-confidence flag (not excluded). Optional-typed: the baseline may
  // predate cvFlagVetoedInWindow, in which case the baseline side keeps
  // excluding and a veto-driven inclusion shows up as a flip here.
  const inWindowVetoed = (kind) => {
    if (typeof guards.cvFlagVetoedInWindow !== 'function') return false;
    const k = urlKeyForCrossShowIndex(review.url, guards);
    return guards.cvFlagVetoedInWindow(review, show, kind, {
      urlFiledUnderOtherShow: !!k && (getUrlShowIdsAll(guards).get(k) || new Set()).size > 1,
    });
  };
  // BRO-4806: mirrors review-guards.js / rebuild-all-reviews.js — a lane review (trust-model laneBypasses) is not
  // excluded by these guards. Same predicate the real gates call.
  // The stamp fields are read here as a cheap pre-filter (and so FLAG_FIELDS coverage stays honest); the decision is laneBypasses.
  const laneOk = (guard) => !!review.openingNightLane && !!review.productionVerified
    && require('./lib/opening-night-lane/trust-model').laneBypasses(review, guard, show || {});
  // BRO-4317: mirrors the rebuild — a clear aimed at wrongShow admits the file. Through guards (typeof) so the
  // baseline side keeps the baseline's rule and the delta shows the flip.
  const wsExplicitlyCleared = typeof guards.wrongShowExplicitlyCleared === 'function' && guards.wrongShowExplicitlyCleared(review);
  if (review.wrongShow === true && !wsExplicitlyCleared && !wrongShowCleared && !inWindowVetoed('wrongShow') && !laneOk('wrongProduction')) return { included: false, reason: 'wrongShow' };
  // BRO-5238: a human wrong-production clear admits the file, as in
  // rebuild-all-reviews.js:3558 and explainExclusion. Without it every
  // wrongProduction:true + wrongProductionManualClear file replayed as excluded.
  const wpHumanCleared = review.wrongProductionManualClear === true || review.wrongProductionOverride === true
    || (typeof guards.humanClearsWrongProduction === 'function' ? guards.humanClearsWrongProduction(review) : review.humanReviewedWrongProduction === false); // baseline keeps its own rule (BRO-8673)
  if (review.wrongProduction === true && !wpHumanCleared && !wrongProductionCleared && !inWindowVetoed('wrongProduction') && !laneOk('wrongProduction')) return { included: false, reason: 'wrongProduction' };
  // Collected-before-previews HOLD (BRO-4855) — mirrors the rebuild's flag pass
  // (pre-opening loop, dateless branch): same skip gates (wpAuditOpen, url-
  // correction withhold, routedFromShowId, allowEarlyDate, dateless manual
  // clear). Through __dateGuard (typeof) so a baseline that predates the guard
  // never holds and the delta shows each new hold as a flip.
  if (inPreOpeningGuardLoop
      && (review.wrongProduction !== true || wrongProductionCleared)
      && review.wrongShow !== true
      && typeof guards.__dateGuard?.shouldFlagCollectedBeforePreviews === 'function'
      && !review.wrongProductionCleared
      && !humanClearsWrongProduction(review)
      && !guards.shouldSkipWrongProductionAudit(review)
      && !laneOk('wrongProduction')
      && !review.routedFromShowId
      && !review.allowEarlyDate
      && !review.wrongProductionManualClear
      && !resolveGuardReviewDate(review, show?.raw || show)
      && !require('./lib/stale-flag-after-url-correction').shouldWithholdStaleExclusionFlag(review)
      && guards.__dateGuard.shouldFlagCollectedBeforePreviews(review, { hasUsableDate: false, show }).flag) {
    return { included: false, reason: 'collected-before-previews' };
  }
  // Flat/unconditional, matching isIncludableForRebuild (review-guards.js) and
  // rebuild-all-reviews.js:3305 — no auto-clear path exists for this field
  // (unlike wrongShow/wrongProduction above). crossOutletVerified/
  // wrongArticleManualClear are safeWriteReview re-flag-guard breadcrumbs
  // only, never read by the inclusion predicate itself. Added task #1180:
  // wrongAttribution was in FLAG_FIELDS (triggering this replay) but had no
  // branch here, so the gate could detect the field changed yet never
  // actually model a wrongAttribution-driven flip in either direction.
  if (review.wrongAttribution === true) return { included: false, reason: 'wrongAttribution' };
  // BRO-5238: mirror explainExclusion's three rejection gates via the same
  // canonical helpers rebuild-all-reviews.js calls. Before this, rejectedAt
  // sat in FLAG_FIELDS with no branch here, so a guard edit that flips
  // rejection-excluded files (or a rejection-flag sweep) replayed as 0 flips.
  // typeof-guarded: a pre-BRO-4404 baseline has no helper exports.
  if (!laneOk('wrongProduction')) {
    if (typeof guards.isRejectedByReasonExclusion === 'function' && guards.isRejectedByReasonExclusion(review)) {
      return { included: false, reason: 'rejectionReason' };
    }
    if (Array.isArray(review.rejectedBy) && review.rejectedBy.length >= 2) {
      return { included: false, reason: 'rejectedByMultipleModels' };
    }
    if (typeof guards.isRejectedAtExclusion === 'function' && guards.isRejectedAtExclusion(review)) {
      return { included: false, reason: 'rejectedAt' };
    }
  }
  // BRO-6193: use each replay side's canonical guard, including older baselines.
  // It reads fullText, manualContentTier and originalScoreCleared as well as
  // the score provenance fields already tracked by FLAG_FIELDS.
  const bodyStubReason = typeof guards.getBodyStubExclusionReason === 'function'
    ? guards.getBodyStubExclusionReason(review)
    : guards.isRegistrationWallStubExclusion?.(review) ? 'registrationWallStub' : null;
  if (bodyStubReason) return { included: false, reason: bodyStubReason };
  // duplicateTextOf is a cycle edge, not a flat exclusion. fullText + url
  // confirm matching copies; duplicateOfFlagInheritanceCleared lifts a twin's
  // wrong-content flag. Delegate the exact gate the rebuild runs.
  if (review.duplicateOf) {
    const dupeLib = guards.__duplicateOfLib || require('./lib/duplicate-of-exclusion');
    const dupe = dupeLib.duplicateOfExclusion(review, filePath, {
      referenceExcluded: (ref, refPath) => {
        if (!guards.isIncludableForRebuild(ref, show?.raw || show, refPath)) return true;
        if (!ref.publishDate || !show?.earliestDate || ref.allowEarlyDate) return false;
        return !!guards.__dateGuard?.evaluatePreWindowInclusion({
          pubDate: parseDate(ref.publishDate), showEarliest: new Date(show.earliestDate),
          isFlexCategory: show.category === 'off-broadway' || isLondonMarket(show.category),
          priorRuns: preWindowPriorRunsFor(show, guards), tourLegs: show.tourLegs,
        }).exclude;
      },
      // Baseline snapshots from before BRO-5909 lack the predicate: no copy check there.
      referenceIsCopy: typeof guards.duplicateOfRefIsCopy !== 'function' ? undefined : (ref, refPath) => guards.duplicateOfRefIsCopy(ref, show?.raw || show, refPath, review),
      inheritedFlag: (d, ref, refPath) => guards.duplicateOfInheritedFlag(d, ref, show?.raw || show, refPath),
    });
    if (dupe.reason) return { included: false, reason: 'duplicateOf' };
  }
  if (review.isRoundupArticle && !laneOk('roundupUrlSwap')) {
    const isStale = typeof guards.isLikelyStaleRoundupFlag === 'function'
      ? guards.isLikelyStaleRoundupFlag(review)
      : false;
    if (!isStale) return { included: false, reason: 'isRoundupArticle' };
  }
  // A wrong_content stamp left only by an explicitly cleared wrongShow is stale (incomplete-reason.js restamps it away).
  const wrongContentStale = wsExplicitlyCleared && review.wrongProduction !== true;
  if (review.incompleteReason === 'wrong_content' && !wrongContentStale && !laneOk('headlineBackstop')) return { included: false, reason: 'incompleteReason:wrong_content' };
  // Mirror rebuild-all-reviews.js:3570 — the ACTUAL scoring-corpus enforcement
  // for isNonReview (it does not delegate to isIncludableForRebuild, so it has
  // to be replayed here explicitly too). BRO-3862: this branch was missing
  // entirely, so every isNonReview-clear sweep (audit-exclusion-flags.js,
  // audit-nonreview-slug-coverage.js hand-clears) replayed as "0 flips" —
  // the exact class of change §12.7 requires this gate to catch.
  // isNonReviewDemotedByFreshCV (called below) reads review.classifiedAt and
  // review.isNonReviewReason to judge staleness — both are FLAG_FIELDS entries
  // that are load-bearing for THIS branch even though they're consumed inside
  // the delegated predicate rather than textually present here.
  const isNonReviewDemoted = typeof guards.isNonReviewDemotedByFreshCV === 'function'
    ? guards.isNonReviewDemotedByFreshCV(review)
    : false;
  if (((review.isNonReview === true && !isNonReviewDemoted) || review.nonReviewFlag === true || review.nonReviewContent === true) && !laneOk('nonReview')) {
    return { included: false, reason: 'isNonReview' };
  }
  // BRO-7327: canonical predicate (self-pointing syndicatedPrimaryFile ignored); typeof-guarded for old baselines.
  const syndActive = typeof guards.isSyndicatedDuplicateActive === 'function'
    ? guards.isSyndicatedDuplicateActive(review, filePath)
    : review.isSyndicatedDuplicate === true;
  if (syndActive) return { included: false, reason: 'isSyndicatedDuplicate' };
  // The runtime syndication rule also excludes unflagged secondary copies.
  // criticName/outletId/outlet identify the primary in this side's directory.
  if (filePath) {
    const synd = guards.__syndicationLib || require('./lib/syndication-pairs');
    // BRO-7327: a stub primary yields to a complete secondary (mirrors rebuild-all-reviews.js).
    if (typeof synd.hasFullerSecondary === 'function' && synd.hasFullerSecondary(path.dirname(filePath), path.basename(filePath), review, { show: show?.raw || show })) {
      return { included: false, reason: 'knownSyndicationSecondary' };
    }
    const normalize = guards.__dedupNormalizeOutlet || normalizeOutletCanonical;
    const primaries = (synd.getSyndicationPrimariesInDir || synd.getSyndicationPrimaries).call(synd, review.criticName, normalize(review.outletId || review.outlet || ''),
      () => { try { return require('fs').readdirSync(require('path').dirname(filePath)); } catch { return []; } }, normalize, { show: show?.raw || show });
    // BRO-5901: the rebuild skips the secondary only when a primary actually
    // ships, so the closest per-file mirror is an includable, scored primary.
    // Baseline guards that predate the helper keep the old file-exists rule.
    const shielded = !primaries.length ? false
      : typeof guards.hasIncludableSyndicationPrimary === 'function'
        ? guards.hasIncludableSyndicationPrimary(review, show?.raw || show, filePath, { primaries, requireScore: true })
        : synd.hasLiveSyndicationPrimary(path.dirname(filePath), primaries, review.criticName);
    if (shielded) {
      return { included: false, reason: 'knownSyndicationSecondary' };
    }
  }
  // BRO-7416: byline-less portals (headtopics/newsbreak) defer to the outlet they name when that outlet's file is live (mirrors rebuild).
  if (filePath) {
    const synd = guards.__syndicationLib || require('./lib/syndication-pairs');
    const normalize = guards.__dedupNormalizeOutlet || normalizeOutletCanonical;
    if (typeof synd.isBylinelessPortalOutlet === 'function' && synd.isBylinelessPortalOutlet(normalize(review.outletId || review.outlet || ''))) {
      const dir = path.dirname(filePath);
      let names = [];
      try { names = require('fs').readdirSync(dir); } catch { /* unreadable */ }
      const prims = synd.bylinelessPortalPrimaryFiles(names, { criticName: review.criticName, fileName: path.basename(filePath), url: review.url, showDir: dir }, normalize);
      if (prims.length && synd.hasLiveBylinelessPortalPrimary(dir, prims, {
        portalDate: review.publishDate,
        extraCheck: (p, pPath) => typeof guards.explainExclusion !== 'function' || guards.explainExclusion(p, show?.raw || show, pPath) === null,
      })) {
        return { included: false, reason: 'knownSyndicationSecondary' };
      }
    }
  }
  // crossOutletPrimaryFile can close a mutual cycle. The shared tiebreak
  // probes each row's other guards and its own byline before filename order.
  if (review.crossOutletDuplicate === true) {
    const cross = guards.__crossOutletCycleLib || require('./lib/cross-outlet-cycle');
    if (cross.excludeAsCrossOutletCopy(review, filePath, (d, p) =>
      !guards.isIncludableForRebuild(d, show?.raw || show, p, { ignoreCrossOutletDuplicate: true }))) {
      return { included: false, reason: 'crossOutletDuplicate' };
    }
  }
  if (review.contentTier === 'invalid' && !laneOk('headlineBackstop')) {
    // Mirror review-guards.js:3507-3514: a contentTier of 'invalid' set BECAUSE of
    // wrongProduction is stale once that flag clears, so production falls through
    // and lets the text/signal check decide. The rebuild stamps
    // wrongProductionAutoClearedAt at clear time and isFreshWrongProductionAutoClear
    // honours it; a replay never writes that stamp, so modelling this branch flatly
    // made EVERY auto-clear-driven inclusion flip invisible to this gate — a clear
    // computed a few lines above could never change the verdict. wrongProductionCleared
    // stands in for the stamp the replay cannot write.
    // BRO-3584: for a garbage-text tier a wrongProduction clear lifts it only
    // when a person also vouched for the text. Optional for baseline guards.
    const wpLifts = typeof guards.wrongProductionClearLiftsInvalidTier === 'function'
      ? guards.wrongProductionClearLiftsInvalidTier(review)
      : true;
    const wpCleared = (wrongProductionCleared
      || review.wrongProductionManualClear === true
      || review.wrongProductionOverride === true
      || humanClearsWrongProduction(review)) && wpLifts;
    // BRO-5130: a human clear of the wrongShow / not-a-review verdict that
    // stamped the tier lifts it too. Optional so the baseline guards (which
    // predate the helper) still load.
    const humanCleared = typeof guards.invalidTierClearedByHuman === 'function'
      ? guards.invalidTierClearedByHuman(review)
      : false;
    if (!wpCleared && !humanCleared) return { included: false, reason: 'contentTier:invalid' };
  }
  if (review.assignedScore == null) return { included: false, reason: 'no score' };

  // Pre-opening temporal gate (Benjamin Button 2026-07-21). The guard honors
  // priorRuns + every manual-clear/early-date override internally, so it can
  // run before the manual-clear bypass below. Optional-typed because the
  // baseline (HEAD) guards module may predate the function.
  if (typeof guards.isPrematureReviewForUnopenedShow === 'function'
      && guards.isPrematureReviewForUnopenedShow(review, show)) {
    return { included: false, reason: 'premature pre-opening review' };
  }

  // BRO-5373: director cross-check (rebuild skippedDirectorMismatch). It runs
  // before this manual-clear bypass because the rebuild's guard deliberately
  // ignores wrongProductionOverride. Each side builds the map with its own
  // prior-run-sibling.js, so a builder edit replays as well as a guard edit.
  if (typeof guards.evaluateDirectorGuard === 'function' && show?.raw) {
    const dirMap = directorGuardMapFor(guards)[show.id];
    if (dirMap && guards.evaluateDirectorGuard(review, show.raw, dirMap)) {
      return { included: false, reason: 'directorMismatch' };
    }
  }

  // Manual-clear bypass: treat as included for both versions identically.
  // Mirrors rebuild's shouldSkipWrongProductionAudit() + allowCrossMarket/allowEarlyDate semantics.
  const manuallyCleared =
    review.wrongProductionManualClear === true ||
    humanClearsWrongProduction(review) ||
    review.wrongProductionOverride === true ||
    review.allowCrossMarket === true ||
    review.allowEarlyDate === true;
  if (manuallyCleared) return { included: true, reason: 'manually cleared' };

  // 2. Content-verification promotion chain (this is where temporal override acts)
  //    Mirrors rebuild-all-reviews.js:1095-1113 CV pre-pass staleness logic.
  const cv = review.contentVerification;
  // BRO-4806: rebuild skips CV promotion entirely for a lane review (nothing is promoted onto it).
  // BRO-3512: a RAW low-confidence row that names a different show also enters the chain
  // (rebuild's cvLowButStrong); the promotion check below stays strong-signal-only for 'low'.
  const cvLowButStrong = !!cv && cv.confidence === 'low' && cv.wrongProduction === true
    && typeof guards.hasStrongDifferentShowSignal === 'function'
    && guards.hasStrongDifferentShowSignal(cv.issues, cv.reasoning);
  if (cv && (cv.confidence === 'high' || cv.confidence === 'medium' || cvLowButStrong) && !laneOk('wrongProduction')) {
    // Staleness check: (a) timestamp-based, (b) content-hash-based, with a
    // high-confidence-wrongArticle exception that survives staleness.
    let stale = false;
    if (review.textFetchedAt && cv.verifiedAt) {
      if (new Date(review.textFetchedAt).getTime() > new Date(cv.verifiedAt).getTime()) {
        stale = true;
      }
    }
    if (!stale && cv.contentHash && review.fullText) {
      const h = require('./lib/content-verifier').contentHash(review.fullText);
      if (cv.contentHash !== h) stale = true;
    }
    // wrongArticle @ high confidence survives staleness (see rebuild-all-reviews.js:1106-1112)
    const trustWrongArticleDespiteStale = cv.wrongArticle === true && cv.confidence === 'high';
    if (stale && trustWrongArticleDespiteStale) stale = false;

    if (!stale) {
      // Apply temporal override — the function under test
      const openingDate = show?.openingDate || null;
      const publishDate = review.publishDate || null;
      const temporal = guards.applyTemporalOverrides(
        cv.wrongProduction === true,
        cv.isFilmTv === true,
        cv.confidence,
        openingDate,
        publishDate,
      );

      // Would cv.wrongProduction get promoted?
      if (cv.wrongProduction === true
          && !guards.shouldSkipWrongProductionAudit(review)
          && !review.allowEarlyDate
          && !review.allowCrossMarket) {
        // Promotion happens at 'high' or 'medium' confidence — 'low' blocks it
        const effectiveConfidence = temporal.wpConfidence || cv.confidence;
        if (effectiveConfidence === 'high' || effectiveConfidence === 'medium') {
          return { included: false, reason: `cv-promoted wrongProduction (${effectiveConfidence})` };
        }
        // cvLowButStrong carve-out (Schmigadoon EBT, BRO-3512): rebuild promotes a
        // RAW confidence:'low' row whose issues/reasoning independently name a
        // different show. Mirror it through the per-side guards module so a change
        // to hasStrongDifferentShowSignal shows up in the delta.
        if (cvLowButStrong) {
          return { included: false, reason: 'cv-promoted wrongProduction (low-but-strong-signal)' };
        }
      }

      // Would cv.wrongArticle get promoted? BRO-6233: route it the way the
      // rebuild's CV pre-pass does (cvWrongArticlePromotion: advisory once the
      // ensemble scored it, head-of-article verdicts, human clears, London
      // skip, lane holds), then the long-biographical deferral. Before this the
      // replay excluded every high/medium wrongArticle row on both sides, so a
      // change to that routing replayed as 0 flips. A baseline that predates
      // the helper gets the working-tree one: the routing it extracted is
      // unchanged (BRO-6233 moved it without changing it). The helper reads
      // review.llmScore (hasHighConfidenceLlmScore), the human clears
      // wrongArticleManualClear / humanReviewedWrongArticle /
      // nonReviewManualClear and, for the wrongShow family, wrongShowManualClear /
      // wrongShowOverride (wrongShowCleared); all are FLAG_FIELDS.
      // BRO-6973: a clean verdict whose own articleType says interview/news routes the same way. Read off the
      // per-side guards module so a baseline that predates the helper replays the old behaviour (live).
      const cvArticleTypeNonReview = typeof guards.cvArticleTypeNonReview === 'function' && guards.cvArticleTypeNonReview(cv);
      if (cv.wrongArticle === true || cvArticleTypeNonReview) {
        const promote = typeof guards.cvWrongArticlePromotion === 'function'
          ? guards.cvWrongArticlePromotion
          : require('./lib/review-guards').cvWrongArticlePromotion;
        const cvLib = guards.__contentVerifier && typeof guards.__contentVerifier.shouldDeferCvWrongShow === 'function'
          ? guards.__contentVerifier
          : require('./lib/content-verifier');
        const cvPartialWindow = typeof cvLib.isCvVerdictFromPartialWindow === 'function'
          && cvLib.isCvVerdictFromPartialWindow(cv, review.fullText, review);
        const skipLondon = isLondonMarket(show?.category) && !!review.url && isUkOutletUrl(review.url)
          && (cv.confidence || 'medium') !== 'high';
        const route = promote(review, cv, { cvPartialWindow, skipLondon, laneHolds: laneOk });
        if ((route === 'nonReview' || route === 'wrongShow') && !cvLib.shouldDeferCvWrongShow(review)) {
          return { included: false, reason: `cv-promoted wrongArticle (${route})` };
        }
      }

      // isFilmTv promotion — temporal override clears this flag within 30 days
      if (temporal.filmTvFlag === true && !review.allowEarlyDate && !review.allowCrossMarket) {
        return { included: false, reason: 'cv-promoted isFilmTv' };
      }
    }
  }

  // 3. Inline guards from rebuild (date, tour, roundup, URL mismatch)
  if (show?.earliestDate && review.publishDate && !review.allowEarlyDate) {
    const isOB = show.category === 'off-broadway';
    const isLondon = show.category === 'west-end' || show.category === 'off-west-end';
    const evalPreWindow = guards.__dateGuard?.evaluatePreWindowInclusion;
    if (evalPreWindow) {
      // Same predicate the rebuild inclusion pass calls (parity by construction,
      // incl. the priorRuns/tourLegs exemptions the legacy sim branch below lacked).
      const pw = evalPreWindow({
        pubDate: parseDate(review.publishDate),
        showEarliest: new Date(show.earliestDate),
        isFlexCategory: isOB || isLondon,
        // BRO-5333: rebuild drops opted-out runs that have their own entry
        // (preWindowPriorRuns); a baseline without the helper sees them all.
        priorRuns: preWindowPriorRunsFor(show, guards),
        tourLegs: show.tourLegs,
      });
      if (pw.exclude) {
        return { included: false, reason: `date-guard (>${pw.threshold}d before show)` };
      }
    } else {
      // Baseline predates the extracted predicate — replicate its inline thresholds.
      const threshold = (isOB || isLondon) ? 90 : 14;
      if (guards.isLikelyWrongProduction(review.publishDate, show.earliestDate, threshold)) {
        return { included: false, reason: `date-guard (>${threshold}d before show)` };
      }
    }
  }

  // Mirrors rebuild-all-reviews.js's [GUARD:CROSS-MARKET-LATE-DUAL-UK] (BRO-5429).
  // A baseline predating the helper has no such guard, so the delta shows it.
  const lateDualUk = guards.__crossMarketLib?.evaluateLateDualMarketUkOnBroadway;
  if (typeof lateDualUk === 'function' && show && !review.wrongProduction
      && !(typeof guards.shouldSkipWrongProductionAudit === 'function' && guards.shouldSkipWrongProductionAudit(review))
      && !review.allowEarlyDate) {
    const rawOutletLd = (review.outletId || review.outlet || '').toLowerCase();
    const canonicalOutletLd = normalizeOutletCanonical(rawOutletLd);
    const isDual = DUAL_MARKET_OUTLETS.has(canonicalOutletLd) || DUAL_MARKET_OUTLETS.has(rawOutletLd);
    const ukRegion = guards.__crossMarketLib.outletIsUkMarketRegion(outletRegionMap, canonicalOutletLd, rawOutletLd);
    if (isDual && lateDualUk({ show, publishDate: review.publishDate, outletIsUkRegion: ukRegion, outletIsDualMarket: true, url: review.url }).shouldFlag) {
      return { included: false, reason: 'late dual-market UK review on Broadway show' };
    }
  }

  if (review.url && show?.id && guards.isLikelyTourReview(review.url, show.id)) {
    return { included: false, reason: 'tour-review URL' };
  }

  // BRO-2403: personal-site repost of a staff-outlet review (parity with rebuild gate)
  if (typeof guards.personalRepostParent === 'function' && guards.personalRepostParent(review)) {
    return { included: false, reason: 'personal-site repost' };
  }

  if (guards.isRoundupPageAsReview ? guards.isRoundupPageAsReview(review) : (review.url && guards.isRoundupUrl(review.url).isRoundup)) {
    // page-as-review only — a review SOURCED from a roundup (different outletId)
    // is included by rebuild, so the sim must include it too (parity, 2026-07-10)
    return { included: false, reason: 'roundup page as review' };
  }

  return { included: true, reason: 'passes guards' };
}

// ─── Main ─────────────────────────────────────────────────────────────────────

// run-script.yml (cloud-run-script.js, the only way a cloud session reaches
// review-texts) checks out one commit, so a --base=<sha> from before the
// change is a "bad object" there (BRO-5015). Fetch just that commit.
function ensureBaseRef(ref, run = execSync) {
  const has = () => { try { run(`git cat-file -e ${ref}^{commit}`, { stdio: 'ignore', env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } }); return true; } catch { return false; } };
  if (has()) return true;
  if (!/^[0-9a-f]{40}$/.test(ref)) return false;
  try { run(`git fetch --no-tags --depth=1 origin ${ref}`, { stdio: 'ignore' }); } catch { return false; }
  return has();
}

function main() {
  // --help/-h checked before any real work (cousin of #260/#263/#264/#266 — see scripts/lib/cli-help.js).
  if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); return; }
  RUN_STAMP = { started: new Date().toISOString(), base: BASE_REF, changed: [], dataFlagChanges: 0 };
  log(`[scoring-delta] Comparing working-tree vs ${BASE_REF}`);
  if (!ensureBaseRef(BASE_REF)) {
    log(`[scoring-delta] ${BASE_REF} is not in this clone; in a shallow clone pass the full 40-char sha so it can be fetched`);
    process.exit(1);
  }

  // Guard 1: any diff in either watchlist?
  let inclusionDiff = false;
  let scoreValueDiff = false;
  let llmInputChanged = [];
  try {
    inclusionDiff = gitDiffHasChanges(INCLUSION_FILES);
    scoreValueDiff = gitDiffHasChanges(SCORE_VALUE_FILES);
    // BRO-2609 retro: computed once here; it feeds the warning, the verdict,
    // the --json payload and the exit code.
    llmInputChanged = changedFiles(LLM_INPUT_FILES);
    RUN_STAMP.changed = changedFiles([...new Set([...INCLUSION_FILES, ...SCORE_VALUE_FILES])]);
  } catch (e) {
    log(`[scoring-delta] ${e.message}`);
    process.exit(1);
  }

  // Guard 1c: does the diff land near rebuild-all-reviews.js's own
  // logExclusion() call sites? See detectRebuildLoopTouch() above — this is
  // the task #1929 fix for the blind spot where a change to the REAL
  // exclusion loop (not mirrored by decideInclusion) could report 0 flips.
  let rebuildLoopTouch = { touched: false, sites: [] };
  try {
    rebuildLoopTouch = detectRebuildLoopTouch();
  } catch (e) {
    // Fail closed — an inspection error must never read as "safe".
    rebuildLoopTouch = { touched: true, sites: [{ line: 0, statKey: `(detector error: ${e.message}) — inspect manually`, side: 'unknown' }] };
  }

  // Guard 1b: flag-field changes in review-texts (separate git repo).
  // Audit sweeps (e.g. clearing wrongProduction) change data but not code,
  // so inclusionDiff stays false — but the inclusion decisions still flip.
  const changedReviewFiles = detectDataFlagChanges();
  const dataFlagDiff = changedReviewFiles.size > 0;
  RUN_STAMP.dataFlagChanges = changedReviewFiles.size;

  // BRO-2833: data inputs the git-name selection above cannot see (registry
  // edits). Drift here must never fall into the green "nothing to check" exit.
  let dataInputReport;
  try {
    dataInputReport = dataInputs.inspectDataInputs({ repoRoot: REPO_ROOT, baseRef: BASE_REF });
  } catch (e) {
    // Fail closed: an inspection error is "cannot observe", never "no drift".
    dataInputReport = { inputs: [{ name: `data inputs (inspector error: ${e.message})`, status: 'unobservable', significant: false }], significant: false, unobservable: [`data inputs (inspector error: ${e.message})`] };
  }
  for (const line of dataInputs.formatDataInputReport(dataInputReport)) log(line);
  const dataInputDrift = dataInputReport.significant;

  if (!inclusionDiff && !scoreValueDiff && !dataFlagDiff) {
    if (dataInputDrift) {
      log('[scoring-delta] ⚠️  SCORING DELTA — significant change detected: no watched code/flag diff, BUT a scoring data input changed (above). BEFORE MERGING: measure the affected reviews by hand. Exiting 2.');
      if (OUT_JSON) console.log(JSON.stringify({ flips: 0, t1Flips: 0, shows: 0, reason: 'data-input-drift', cannotAutoVerify: true, dataInputs: dataInputReport.inputs }));
      process.exit(2);
    }
    log('[scoring-delta] ✅ No changes to inclusion, score-value, or review-texts flag files vs ' + BASE_REF + ' — nothing to check (' + dataInputs.describeCoverage(dataInputReport) + ').');
    if (OUT_JSON) console.log(JSON.stringify({ flips: 0, t1Flips: 0, shows: 0, reason: 'no-diff', unobservableInputs: dataInputReport.unobservable }));
    process.exit(0);
  }

  log(`[scoring-delta] Phase A (inclusion): ${inclusionDiff ? 'code diff detected' : 'no code diff'}${dataFlagDiff ? `, ${changedReviewFiles.size} review-texts flag-field changes` : ''}`);
  log(`[scoring-delta] Phase B (score-source): ${scoreValueDiff ? 'diff detected' : 'no diff'}`);
  if (llmInputChanged.length > 0) {
    log('[scoring-delta] ⚠️  ' + LLM_INPUT_CHANGED_MSG(llmInputChanged));
  }

  // ── Phase A prep: load inclusion guards if needed ──
  let baseline = null;
  let working = null;
  let runPhaseA = false;

  if (inclusionDiff || dataFlagDiff) {
    // Always load working guards — needed for data-flag replay even when code unchanged.
    working = loadWorkingTreeGuards();

    if (inclusionDiff) {
      baseline = loadBaselineGuards();

      // Sanity: if inclusion guards are string-identical, Phase A has nothing to replay.
      //
      // Note: data dependencies are tracked separately. isLikelyStaleSuspectedMisattribution
      // reads critic-registry.json at decision time, so a change to that data file can flip
      // inclusion decisions even when the function source is identical. We hash the registry
      // content and include it in the identity check so registry-driven flips replay too.
      //
      // Task #1075: BOTH reads can be blind, and the blindness used to be
      // invisible. data/critic-registry.json is gitignored here (private
      // core-data repo, CLAUDE.md §11), so the baseline read via `git show`
      // NEVER succeeds; and in a worktree/CI checkout without the private
      // clone the working-tree read fails too. When both failed they both
      // returned the literal 'unreadable', compared EQUAL, and Phase A was
      // skipped with "decisions identical" — a comparison that never happened
      // reported as a clean one. Now an unreadable side is a distinct verdict:
      // registryComparable=false forces the replay and says why.
      const registryPath = require('path').join(__dirname, '..', 'data', 'critic-registry.json');
      const hashOrNull = (buf) => (buf == null ? null : crypto.createHash('md5').update(buf).digest('hex'));
      const registryHash = (() => {
        try { return hashOrNull(require('fs').readFileSync(registryPath)); } catch { return null; }
      })();
      const baselineRegistryHash = (() => {
        try {
          // observability-ok: failure yields null → registryComparable=false → Phase A replays; never read as "same"
          return hashOrNull(require('child_process').execSync(`git show ${BASE_REF}:data/critic-registry.json`, { stdio: ['ignore', 'pipe', 'ignore'] }));
        } catch { return null; }
      })();
      const registryComparable = registryHash !== null && baselineRegistryHash !== null;
      if (!registryComparable) {
        const blind = [
          registryHash === null ? 'the working tree' : null,
          baselineRegistryHash === null ? `${BASE_REF} (gitignored here — it lives in the private core-data repo)` : null,
        ].filter(Boolean).join(' and ');
        log(
          `[scoring-delta] CANNOT-OBSERVE: critic-registry.json unreadable on ${blind} — ` +
            'cannot prove registry-driven inclusion decisions are unchanged, so Phase A replays.'
        );
      }
      const guardsIdentical =
        baseline.applyTemporalOverrides.toString() === working.applyTemporalOverrides.toString()
        // BRO-3963: includes the dedup predicates' transitive helpers and
        // constants, not just the exported functions' source strings.
        && baseline.__dedupFingerprint === working.__dedupFingerprint
        && baseline.isLikelyWrongProduction.toString() === working.isLikelyWrongProduction.toString()
        && baseline.isLikelyTourReview.toString() === working.isLikelyTourReview.toString()
        && baseline.shouldSkipWrongProductionAudit.toString() === working.shouldSkipWrongProductionAudit.toString()
        && (baseline.isRoundupUrl?.toString() || '') === (working.isRoundupUrl?.toString() || '')
        && (baseline.isLikelyStaleRoundupFlag?.toString() || '') === (working.isLikelyStaleRoundupFlag?.toString() || '')
        && (baseline.isLikelyStaleSuspectedMisattribution?.toString() || '') === (working.isLikelyStaleSuspectedMisattribution?.toString() || '')
        // Used by decideInclusion (roundup-page-as-review check) but was missing
        // from this identity list — same blind-spot class as the canonical
        // predicate omission fixed 2026-07-21.
        && (baseline.isRoundupPageAsReview?.toString() || '') === (working.isRoundupPageAsReview?.toString() || '')
        && (baseline.personalRepostParent?.toString() || '') === (working.personalRepostParent?.toString() || '')
        && JSON.stringify(baseline.PERSONAL_REPOST_SITES || null) === JSON.stringify(working.PERSONAL_REPOST_SITES || null)
        // Named non-review URL rule (wired into the rebuild loop 2026-09-25).
        // Edits inside non-review-url-patterns.js / unvetted-serp-sources.js / serp-non-review-url.js are
        // NOT visible here — use a direct corpus scan for those.
        && (baseline.isNamedNonReviewUrlRecord?.toString() || '') === (working.isNamedNonReviewUrlRecord?.toString() || '')
        && (baseline.isRefusedSubmissionUrlRecord?.toString() || '') === (working.isRefusedSubmissionUrlRecord?.toString() || '')
        // BRO-4890: show-level never-opened exclusion and the unverifiable search-row rule.
        && (baseline.isCancelledBeforeOpeningShow?.toString() || '') === (working.isCancelledBeforeOpeningShow?.toString() || '')
        && (baseline.isUnverifiableWebSearchRow?.toString() || '') === (working.isUnverifiableWebSearchRow?.toString() || '')
        // BRO-5183: the helper it delegates to (lib/legacy-web-search.js).
        && (baseline.isLegacyWebSearchOnly?.toString() || '') === (working.isLegacyWebSearchOnly?.toString() || '')
        // BRO-3126: preview first-look piece (patterns are inside the function body, so toString() covers them).
        && (baseline.isPreviewFirstLookPiece?.toString() || '') === (working.isPreviewFirstLookPiece?.toString() || '')
        // BRO-2746: combined review of another member only (helpers inlined, toString() covers them).
        && (baseline.isCombinedReviewOfOtherMemberOnly?.toString() || '') === (working.isCombinedReviewOfOtherMemberOnly?.toString() || '')
        && (baseline.decideEarlyFileExclusion?.toString() || '') === (working.decideEarlyFileExclusion?.toString() || '')
        // cvLowButStrong carve-out (BRO-3512): the predicate and its marker regexes.
        && (baseline.hasStrongDifferentShowSignal?.toString() || '') === (working.hasStrongDifferentShowSignal?.toString() || '')
        && JSON.stringify((baseline.STRONG_DIFFERENT_SHOW_MARKERS || []).map(String)) === JSON.stringify((working.STRONG_DIFFERENT_SHOW_MARKERS || []).map(String))
        // BRO-3135 body-less aggregator-score gate: the predicate AND the two
        // helpers it delegates to (toString() of a caller misses callee edits).
        && (baseline.isBodylessAggregatorScoreUncorroborated?.toString() || '') === (working.isBodylessAggregatorScoreUncorroborated?.toString() || '')
        && (baseline.bodylessScoreProvenance?.toString() || '') === (working.bodylessScoreProvenance?.toString() || '')
        && (baseline.bodylessCorroboratedByProduction?.toString() || '') === (working.bodylessCorroboratedByProduction?.toString() || '')
        // Pre-window predicate + its THRESHOLD CONSTANTS. Constants are compared
        // by value, not via toString() — the function body reads free variables
        // (PRE_WINDOW_DAYS), so a constant-only edit leaves the source identical.
        && (baseline.__dateGuard?.evaluatePreWindowInclusion?.toString() || '') === (working.__dateGuard?.evaluatePreWindowInclusion?.toString() || '')
        && String(baseline.__dateGuard?.PRE_WINDOW_DAYS) === String(working.__dateGuard?.PRE_WINDOW_DAYS)
        && String(baseline.__dateGuard?.PRE_WINDOW_DAYS_BROADWAY) === String(working.__dateGuard?.PRE_WINDOW_DAYS_BROADWAY)
        && (baseline.__priorRunLib?.isWithinPriorRun?.toString() || '') === (working.__priorRunLib?.isWithinPriorRun?.toString() || '')
        // BRO-5333: which priorRuns the pre-window replay sees.
        && (baseline.__priorRunSiblingLib?.preWindowExemptPriorRuns?.toString() || '') === (working.__priorRunSiblingLib?.preWindowExemptPriorRuns?.toString() || '')
        && (baseline.__priorRunSiblingLib?.findPriorRunSiblings?.toString() || '') === (working.__priorRunSiblingLib?.findPriorRunSiblings?.toString() || '')
        && (baseline.__priorRunSiblingLib?.windowRunFor?.toString() || '') === (working.__priorRunSiblingLib?.windowRunFor?.toString() || '')
        && (baseline.__priorRunSiblingLib?.sameProductionTitle?.toString() || '') === (working.__priorRunSiblingLib?.sameProductionTitle?.toString() || '')
        && (baseline.__priorRunSiblingLib?.titleWordSet?.toString() || '') === (working.__priorRunSiblingLib?.titleWordSet?.toString() || '')
        // BRO-5373: the director guard's map (ordering, earliest newer start).
        && (baseline.__priorRunSiblingLib?.buildMultiProdDirectorGuard?.toString() || '') === (working.__priorRunSiblingLib?.buildMultiProdDirectorGuard?.toString() || '')
        // BRO-5637: the prior-production director map the named-director bypass reads.
        && (baseline.__priorRunSiblingLib?.buildPriorProductionDirectors?.toString() || '') === (working.__priorRunSiblingLib?.buildPriorProductionDirectors?.toString() || '')
        // Same rationale for isWithinTourLeg: evaluatePreWindowInclusion's own
        // toString() doesn't capture the source of a function it CALLS, so an
        // edit only inside isWithinTourLeg would otherwise go undetected here.
        && (baseline.__priorRunLib?.isWithinTourLeg?.toString() || '') === (working.__priorRunLib?.isWithinTourLeg?.toString() || '')
        // wrongShow/wrongProduction auto-clear predicates (task #1163). The rebuild
        // strips these flags via shouldAutoClearWrongShow/-UkUrl/-WrongProduction
        // BEFORE the flag-present check ever runs — without comparing them here, a
        // change to ONLY these predicates left every other compared function
        // byte-identical, so guardsIdentical stayed true and Phase A was skipped
        // even though real inclusion decisions had silently flipped.
        && (baseline.__priorRunLib?.shouldAutoClearWrongShow?.toString() || '') === (working.__priorRunLib?.shouldAutoClearWrongShow?.toString() || '')
        && (baseline.__priorRunLib?.shouldAutoClearWrongShowUkUrl?.toString() || '') === (working.__priorRunLib?.shouldAutoClearWrongShowUkUrl?.toString() || '')
        && (baseline.__priorRunLib?.shouldAutoClearWrongProduction?.toString() || '') === (working.__priorRunLib?.shouldAutoClearWrongProduction?.toString() || '')
        // shouldAutoClearWrongProductionUkDualMarket (task #1190) + the CV-verdict
        // predicate it depends on — cvBlocksUkWrongProductionAutoClear was never
        // in this list even though decideInclusion now calls it, which would have
        // reopened the exact #1163 blind spot this comparison block exists to close.
        && (baseline.__priorRunLib?.shouldAutoClearWrongProductionUkDualMarket?.toString() || '') === (working.__priorRunLib?.shouldAutoClearWrongProductionUkDualMarket?.toString() || '')
        && (baseline.__priorRunLib?.isStructuralWrongProductionNote?.toString() || '') === (working.__priorRunLib?.isStructuralWrongProductionNote?.toString() || '')
        // BRO-8231: every auto-clear that takes the class-A veto, plus the classifier itself (the old
        // check hashed only shouldAutoClearWrongProduction, so a classifier-only edit looked identical).
        && (baseline.__classALib?.makeClassAVeto?.toString() || '') === (working.__classALib?.makeClassAVeto?.toString() || '')
        && (baseline.__classALib?.classifyClassAContamination?.toString() || '') === (working.__classALib?.classifyClassAContamination?.toString() || '')
        && (baseline.__classALib?.classAApplies?.toString() || '') === (working.__classALib?.classAApplies?.toString() || '')
        && (baseline.__classALib?.buildSiblingOpeningsMap?.toString() || '') === (working.__classALib?.buildSiblingOpeningsMap?.toString() || '')
        && classALibFingerprint(baseline.__classALib) === classALibFingerprint(working.__classALib)
        // BRO-4476: helpers the predicate calls (14d window, city regex) — a constant/regex-only edit leaves the predicate source identical.
        && (baseline.__priorRunLib?.isPreRunForUkClear?.toString() || '') === (working.__priorRunLib?.isPreRunForUkClear?.toString() || '')
        && (baseline.__priorRunLib?.namesNonLondonCity?.toString() || '') === (working.__priorRunLib?.namesNonLondonCity?.toString() || '')
        && String(baseline.__priorRunLib?.UK_CLEAR_PRE_RUN_DAYS) === String(working.__priorRunLib?.UK_CLEAR_PRE_RUN_DAYS)
        // BRO-3338: the 6 predicates decideInclusion's inPreOpeningGuardLoop
        // block + URL-year block now replay. Skipping any one of these here
        // is EXACTLY the #1163/#1190 blind spot documented above, one level
        // further out — BRO-3328 needs to edit shouldAutoClearDatelessRevival
        // specifically, and without this line a session doing ONLY that edit
        // would see every OTHER compared function still byte-identical,
        // guardsIdentical would stay true, and Phase A would report
        // "decisions identical — skipping inclusion replay" despite the edit
        // (ship-check adversarial finding).
        && (baseline.__priorRunLib?.shouldAutoClearWrongProductionPriorRun?.toString() || '') === (working.__priorRunLib?.shouldAutoClearWrongProductionPriorRun?.toString() || '')
        && (baseline.__priorRunLib?.shouldAutoClearWrongProductionTourLeg?.toString() || '') === (working.__priorRunLib?.shouldAutoClearWrongProductionTourLeg?.toString() || '')
        && (baseline.__priorRunLib?.shouldAutoClearDatelessRevival?.toString() || '') === (working.__priorRunLib?.shouldAutoClearDatelessRevival?.toString() || '')
        // BRO-4855: the collected-before-previews hold + its auto-clear. The
        // module's helpers/constants are compared too (a margin-only edit leaves
        // the evaluator's own source identical).
        && (baseline.__priorRunLib?.shouldAutoClearCollectedBeforePreviews?.toString() || '') === (working.__priorRunLib?.shouldAutoClearCollectedBeforePreviews?.toString() || '')
        && (baseline.__dateGuard?.evaluateCollectedBeforePreviews?.toString() || '') === (working.__dateGuard?.evaluateCollectedBeforePreviews?.toString() || '')
        && (baseline.__dateGuard?.shouldFlagCollectedBeforePreviews?.toString() || '') === (working.__dateGuard?.shouldFlagCollectedBeforePreviews?.toString() || '')
        && moduleFingerprint(baseline.__dateGuard?.collectedBeforePreviewsLib) === moduleFingerprint(working.__dateGuard?.collectedBeforePreviewsLib)
        && (baseline.__priorRunLib?.shouldAutoClearStaleDateGuard?.toString() || '') === (working.__priorRunLib?.shouldAutoClearStaleDateGuard?.toString() || '')
        && (baseline.__priorRunLib?.shouldAutoClearAnticipatoryGrace?.toString() || '') === (working.__priorRunLib?.shouldAutoClearAnticipatoryGrace?.toString() || '')
        && (baseline.__priorRunLib?.shouldAutoClearWrongProductionUrlYear?.toString() || '') === (working.__priorRunLib?.shouldAutoClearWrongProductionUrlYear?.toString() || '')
        // BRO-4185 E: stale London-outlet cross-market self-heal + the own-window
        // helper that feeds its ctx.
        && (baseline.__priorRunLib?.shouldAutoClearStaleLondonOutletCrossMarket?.toString() || '') === (working.__priorRunLib?.shouldAutoClearStaleLondonOutletCrossMarket?.toString() || '')
        && (baseline.isReviewWithinOwnProductionWindow?.toString() || '') === (working.isReviewWithinOwnProductionWindow?.toString() || '')
        // evaluateDateGuard feeds shouldAutoClearStaleDateGuard's nowInWindow
        // ctx — same "the ctx-computing helper is as load-bearing as the
        // predicate it feeds" rationale as outletIsUkSideSelfHealRegion below.
        && (baseline.__dateGuard?.evaluateDateGuard?.toString() || '') === (working.__dateGuard?.evaluateDateGuard?.toString() || '')
        // The ctx feeding that predicate is computed by this helper, so a change
        // to it changes inclusion just as much as a change to the predicate.
        && (baseline.__crossMarketLib?.outletIsUkSideSelfHealRegion?.toString() || '') === (working.__crossMarketLib?.outletIsUkSideSelfHealRegion?.toString() || '')
        && String([...(baseline.__crossMarketLib?.UK_SELF_HEAL_REGIONS || [])].sort()) === String([...(working.__crossMarketLib?.UK_SELF_HEAL_REGIONS || [])].sort())
        && (baseline.cvBlocksUkWrongProductionAutoClear?.toString() || '') === (working.cvBlocksUkWrongProductionAutoClear?.toString() || '')
        // BRO-3862: decideInclusion's isNonReview branch (added alongside this
        // comparison — it was missing entirely before) calls this to demote a
        // stale flag. Same blind-spot class as every other entry in this list:
        // an edit to ONLY this predicate must not leave guardsIdentical true.
        && (baseline.isNonReviewDemotedByFreshCV?.toString() || '') === (working.isNonReviewDemotedByFreshCV?.toString() || '')
        // isNonReviewDemotedByFreshCV's own CV-promoted branch delegates to
        // this (review-guards.js:1855) rather than inlining the check — same
        // "toString() of the caller doesn't capture an edit inside a function
        // it calls" gap as isWithinTourLeg above (Codex adversarial review,
        // BRO-3862).
        && (baseline.hasHighConfidenceLlmScore?.toString() || '') === (working.hasHighConfidenceLlmScore?.toString() || '')
        // BRO-6225: the head-of-article CV advisory lifts nonReview,
        // cvWrongArticleHighConfidence and rejectionReason; it lives partly in
        // content-verifier.js, which no other comparison here loads.
        && (baseline.isCvPartialWindowAdvisory?.toString() || '') === (working.isCvPartialWindowAdvisory?.toString() || '')
        && (baseline.ensembleScoredSinceCv?.toString() || '') === (working.ensembleScoredSinceCv?.toString() || '')
        // BRO-7331: the corrected-url refetch release the CV-promoted branch delegates to.
        && (baseline.isUrlCorrectedReverifiedReview?.toString() || '') === (working.isUrlCorrectedReverifiedReview?.toString() || '')
        && (baseline.isUrlCorrectedAwaitingFreshScore?.toString() || '') === (working.isUrlCorrectedAwaitingFreshScore?.toString() || '')
        && (baseline.freshEnsembleScoreSinceCv?.toString() || '') === (working.freshEnsembleScoreSinceCv?.toString() || '')
        // BRO-6233: the CV wrongArticle routing decideInclusion replays, its
        // helpers, the mirror's high-confidence rule and the deferral.
        && (baseline.cvWrongArticlePromotion?.toString() || '') === (working.cvWrongArticlePromotion?.toString() || '')
        && (baseline.cvWrongArticleFamily?.toString() || '') === (working.cvWrongArticleFamily?.toString() || '')
        && (baseline.cvVerdictInputTruncated?.toString() || '') === (working.cvVerdictInputTruncated?.toString() || '')
        && (baseline.cvArticleTypeNonReview?.toString() || '') === (working.cvArticleTypeNonReview?.toString() || '')
        && (baseline.cvArticleTypeVerdictIsPartialWindow?.toString() || '') === (working.cvArticleTypeVerdictIsPartialWindow?.toString() || '')
        && [...(baseline.CV_ARTICLE_TYPE_NON_REVIEW || [])].sort().join() === [...(working.CV_ARTICLE_TYPE_NON_REVIEW || [])].sort().join()
        && (baseline.cvNonReviewHumanCleared?.toString() || '') === (working.cvNonReviewHumanCleared?.toString() || '')
        && (baseline.cvWrongArticleManuallyCleared?.toString() || '') === (working.cvWrongArticleManuallyCleared?.toString() || '')
        && (baseline.wrongShowCleared?.toString() || '') === (working.wrongShowCleared?.toString() || '')
        && (baseline.isCvWrongArticleHighConfidence?.toString() || '') === (working.isCvWrongArticleHighConfidence?.toString() || '')
        && (baseline.__contentVerifier?.shouldDeferCvWrongShow?.toString() || '') === (working.__contentVerifier?.shouldDeferCvWrongShow?.toString() || '')
        && (baseline.__contentVerifier?.isCvVerdictFromPartialWindow?.toString() || '') === (working.__contentVerifier?.isCvVerdictFromPartialWindow?.toString() || '')
        && (baseline.__contentVerifier?.isCvVerdictFromTruncatedFetch?.toString() || '') === (working.__contentVerifier?.isCvVerdictFromTruncatedFetch?.toString() || '')
        // Canonical inclusion predicate + pre-opening gate. isIncludableForRebuild
        // was NOT in this list before 2026-07-21, so edits to the canonical
        // predicate silently skipped Phase A ("decisions identical") — the
        // Benjamin Button pre-opening gate was invisible to this tool.
        && (baseline.isIncludableForRebuild?.toString() || '') === (working.isIncludableForRebuild?.toString() || '')
        // …and the rule chain it delegates to. Since task #902,
        // isIncludableForRebuild is a permanent 2-line wrapper
        // (`explainExclusion(...) === null`), so its OWN source never changes
        // again — every future exclusion-rule edit happens inside
        // explainExclusion. Comparing only the wrapper would silently reopen
        // the 2026-07-21 blind spot documented directly above: guardsIdentical
        // stays true, Phase A prints "decisions identical — skipping inclusion
        // replay", and a real scoring change ships unreplayed.
        // scripts/lib/review-guards.explain.test.mjs asserts this line exists.
        && (baseline.explainExclusion?.toString() || '') === (working.explainExclusion?.toString() || '')
        && (baseline.isPrematureReviewForUnopenedShow?.toString() || '') === (working.isPrematureReviewForUnopenedShow?.toString() || '')
        // BRO-8471: the anticipatory gate the stale-flag replay re-runs. Compare the whole
        // content-filters.js source: the gate leans on unexported helpers and constants
        // (venue tokens, stopwords, grace days), and an edit to any of them leaves the
        // gate's own source unchanged.
        && (baseline.__contentFiltersSrc || '') === (working.__contentFiltersSrc || '')
        // Helpers explainExclusion / decideInclusion delegate to (BRO-3584, BRO-3179):
        // an edit inside one leaves the caller's source unchanged.
        && (baseline.invalidTierClearedByHuman?.toString() || '') === (working.invalidTierClearedByHuman?.toString() || '')
        && (baseline.wrongProductionClearLiftsInvalidTier?.toString() || '') === (working.wrongProductionClearLiftsInvalidTier?.toString() || '')
        && (baseline.isGarbageTierReason?.toString() || '') === (working.isGarbageTierReason?.toString() || '')
        && (baseline.invalidTierHumanVerified?.toString() || '') === (working.invalidTierHumanVerified?.toString() || '')
        && (baseline.evaluateLateDateGuard?.toString() || '') === (working.evaluateLateDateGuard?.toString() || '')
        && (baseline.evaluateUrlYearGuard?.toString() || '') === (working.evaluateUrlYearGuard?.toString() || '')
        && (baseline.evaluateDirectorGuard?.toString() || '') === (working.evaluateDirectorGuard?.toString() || '')
        // BRO-5238: rejection helpers decideInclusion / explainExclusion delegate to.
        && (baseline.isRejectedByReasonExclusion?.toString() || '') === (working.isRejectedByReasonExclusion?.toString() || '')
        && (baseline.isRejectedAtExclusion?.toString() || '') === (working.isRejectedAtExclusion?.toString() || '')
        && (baseline.isRegistrationWallStubExclusion?.toString() || '') === (working.isRegistrationWallStubExclusion?.toString() || '')
        && (baseline.getBodyStubExclusionReason?.toString() || '') === (working.getBodyStubExclusionReason?.toString() || '')
        && (baseline.rejectedAtHumanCleared?.toString() || '') === (working.rejectedAtHumanCleared?.toString() || '')
        // Threshold constants are free variables of the pre-opening gate — a
        // constant-only edit leaves the function source identical (same trap
        // as PRE_WINDOW_DAYS above), so compare by value.
        && String(baseline.PRE_OPENING_LEAD_DAYS) === String(working.PRE_OPENING_LEAD_DAYS)
        && String(baseline.UNSCHEDULED_MAX_AGE_DAYS) === String(working.UNSCHEDULED_MAX_AGE_DAYS)
        // skippedListingPage's pattern list is data: an added host changes no
        // function source above (BRO-6909).
        && listingPatternsKey(baseline) === listingPatternsKey(working)
        // Unreadable on either side is NOT "identical" (task #1075).
        && registryComparable && registryHash === baselineRegistryHash;
      if (guardsIdentical && !dataFlagDiff && !rebuildLoopTouch.touched) {
        log('[scoring-delta] Phase A: review-guards.js decisions + critic-registry identical — skipping inclusion replay.');
      } else if (!guardsIdentical || rebuildLoopTouch.touched) {
        // rebuildLoopTouch.touched alone (guards otherwise identical) is
        // exactly the task #1926 blind spot: the diff changed
        // rebuild-all-reviews.js's own inline loop, which decideInclusion()
        // never executes, so this replay running "clean" proves nothing
        // about the real change — see printCannotAutoVerifyBanner below.
        runPhaseA = true;
      }
    }

    // Data-flag changes always trigger Phase A replay on the changed files.
    if (dataFlagDiff) {
      runPhaseA = true;
    }
  }

  // ── Phase B prep: load baseline + working getBestScore if needed ──
  let baselineScoring = null;
  let workingScoring = null;
  let runPhaseB = false;

  if (scoreValueDiff) {
    try {
      baselineScoring = loadBaselineScoring();
      workingScoring = loadWorkingTreeScoring();
    } catch (e) {
      log(`[scoring-delta] Phase B setup failed: ${e.message}`);
      process.exit(1);
    }
    // Sanity: if getBestScore is byte-identical between baseline and working
    // tree, no score-value replay is needed even if an adjacent helper changed.
    if (baselineScoring.getBestScore.toString() === workingScoring.getBestScore.toString()) {
      // Still proceed — a helper like score-extractors may have changed
      // (OUTLET_VERIFIED_SOURCES, KNOWN_STAR_OUTLETS) which getBestScore
      // closes over by name, not value. Only skip if ALL known score-value
      // helpers are identical too.
      const helpersIdentical =
        baselineScoring.scoreToBucket?.toString() === workingScoring.scoreToBucket?.toString()
        && baselineScoring.scoreToThumb?.toString() === workingScoring.scoreToThumb?.toString();
      if (helpersIdentical) {
        log('[scoring-delta] Phase B: getBestScore + helpers identical — running replay anyway (closed-over data may differ).');
      }
    }
    runPhaseB = true;
  }

  if (!runPhaseA && !runPhaseB) {
    if (rebuildLoopTouch.touched) {
      // Defensive: runPhaseA is forced true above whenever rebuildLoopTouch.touched
      // and inclusionDiff/dataFlagDiff triggered Phase A prep, so this path should
      // be unreachable in practice — but never let a touched exclusion loop exit
      // clean via a code path this fix didn't anticipate.
      if (OUT_JSON) {
        console.log(JSON.stringify({ flips: 0, t1Flips: 0, shows: 0, cannotAutoVerify: true, rebuildLoopTouchedSites: rebuildLoopTouch.sites }));
      } else {
        printCannotAutoVerifyBanner(rebuildLoopTouch);
      }
      process.exit(2);
    }
    if (llmInputChanged.length > 0) {
      // Defensive: LLM_INPUT_FILES are part of SCORE_VALUE_FILES, so Phase B
      // always runs when one changed. Never let this path read as clean anyway.
      log('[scoring-delta] ⚠️  SCORING DELTA — significant change detected: ' + LLM_INPUT_CHANGED_MSG(llmInputChanged) + ' Exiting 2.');
      if (OUT_JSON) console.log(JSON.stringify({ flips: 0, t1Flips: 0, shows: 0, reason: 'llm-input-changed', significant: true, llmInputChanged }));
      process.exit(2);
    }
    if (dataInputDrift) {
      log('[scoring-delta] ⚠️  SCORING DELTA — significant change detected: replay found nothing, BUT a scoring data input changed (above). BEFORE MERGING: measure the affected reviews by hand. Exiting 2.');
      if (OUT_JSON) console.log(JSON.stringify({ flips: 0, t1Flips: 0, shows: 0, reason: 'data-input-drift', cannotAutoVerify: true, dataInputs: dataInputReport.inputs }));
      process.exit(2);
    }
    log('[scoring-delta] ✅ Nothing meaningful to replay — decisions identical (' + dataInputs.describeCoverage(dataInputReport) + ').');
    if (OUT_JSON) console.log(JSON.stringify({ flips: 0, t1Flips: 0, shows: 0, reason: 'decisions-identical' }));
    process.exit(0);
  }

  // Load shows.json
  if (!fs.existsSync(SHOWS_FILE)) {
    log(`[scoring-delta] ❌ shows.json not found at ${SHOWS_FILE}`);
    log(`[scoring-delta]    Fix: run \`npm run data:check\` (or \`./scripts/setup-local-data.sh\`) — worktrees don't inherit the main checkout's data-repo symlinks.`);
    process.exit(1);
  }
  const showsRaw = JSON.parse(fs.readFileSync(SHOWS_FILE, 'utf8'));
  const shows = Array.isArray(showsRaw) ? showsRaw : showsRaw.shows || [];
  ALL_SHOWS_RAW = shows;
  const showById = new Map();
  for (const s of shows) {
    // earliestDate: MIN of previewDate/previewsStartDate/openingDate — same
    // anchor the rebuild uses (earliestShowDate). The old openingDate-first
    // pick anchored the sim later than the rebuild and misplaced flips near
    // the pre-window threshold. Legacy field names kept as final fallback.
    const earliestDate = earliestShowDate(s) || s.firstPreview || s.startDate || null;
    showById.set(s.id, {
      id: s.id,
      openingDate: s.openingDate || null,
      previewsStartDate: s.previewsStartDate || null,
      // previewDate/market/closingDate (BRO-3338): needed for
      // guards.__dateGuard.evaluateDateGuard's own internal earliestShowDate()
      // call (reads previewDate/previewsStartDate/openingDate) and its
      // window logic (reads category/market/closingDate for the UK-trusted-
      // outlet grace extension and the post-closing window) — the
      // shouldAutoClearStaleDateGuard replay below needs a faithful evaluateDateGuard
      // result, not just this summary's own precomputed earliestDate. Purely
      // additive: no other guard call in this file reads these 3 fields.
      previewDate: s.previewDate || null,
      market: s.market || null,
      closingDate: s.closingDate || null,
      earliestDate,
      category: s.category || 'broadway',
      status: s.status || 'open',
      priorRuns: s.priorRuns || null,
      tourLegs: s.tourLegs || null,
      raw: s,
      // title + creativeTeam (audit S6-T4, BRO-4204): read by the
      // cvFlagVetoedInWindow replay in decideInclusion — the URL-slug ⇔ title
      // match and the named-different-director strong-signal bypass.
      title: s.title || null,
      creativeTeam: s.creativeTeam || null,
    });
  }

  // Walk review-texts
  if (!fs.existsSync(REVIEW_TEXTS_DIR)) {
    log(`[scoring-delta] ❌ review-texts dir not found at ${REVIEW_TEXTS_DIR}`);
    log(`[scoring-delta]    Fix: run \`./scripts/setup-local-data.sh --all\`, or symlink from the main checkout: ln -sf <main-repo>/data/review-texts ${REVIEW_TEXTS_DIR}`);
    process.exit(1);
  }

  let showDirs = listShowDirs(REVIEW_TEXTS_DIR);

  if (SAMPLE_LIMIT) showDirs = showDirs.slice(0, SAMPLE_LIMIT);

  const flipsExcluded = [];   // newly excluded (Phase A)
  const flipsIncluded = [];   // newly included (Phase A)
  const scoreFlips = [];      // assignedScore/source flips (Phase B)
  const urlDateFlips = [];    // extractDateFromUrl output changes (Phase B, BRO-6628)
  let processed = 0;
  // A flag change on a reference can flip an unchanged sibling. Replay the
  // entire affected show and give baseline guards the old sibling corpus.
  const changedShows = new Set([...changedReviewFiles.keys()].map(key => key.split('/')[0]));
  const baselineShowDirs = new Map();
  let baselineCorpusRoot;
  const baselineDirFor = (showId) => {
    const dir = path.join(REVIEW_TEXTS_DIR, showId);
    if (!changedShows.has(showId)) return dir;
    if (!baselineShowDirs.has(showId)) {
      if (!baselineCorpusRoot) {
        baselineCorpusRoot = fs.mkdtempSync(path.join(require('os').tmpdir(), 'scoring-delta-corpus-'));
        TMP_DIRS_TO_CLEAN.push(baselineCorpusRoot);
      }
      baselineShowDirs.set(showId, createBaselineShowSnapshot(dir, changedReviewFiles, baselineCorpusRoot));
    }
    return baselineShowDirs.get(showId);
  };

  for (const showId of showDirs) {
    const show = showById.get(showId);
    if (!show) continue;
    const showDir = path.join(REVIEW_TEXTS_DIR, showId);
    let files;
    try {
      files = fs.readdirSync(showDir).filter(f => isReviewTextFile(f));
    } catch { continue; }

    for (const f of files) {
      let review;
      try {
        review = JSON.parse(fs.readFileSync(path.join(showDir, f), 'utf8'));
      } catch { continue; }
      processed++;

      // ── Phase B: score-source replay ──
      // getBestScore mutates via opts.stats/flagForHumanReview, so pass
      // throwaway copies + a shallow clone so the review object itself is not
      // modified between baseline and working calls.
      if (runPhaseB) {
        try {
          const baseInput = { ...review };
          delete baseInput.assignedScore;
          const workInput = { ...review };
          delete workInput.assignedScore;
          if (!baseInput._showCategory) baseInput._showCategory = show.category;
          if (!workInput._showCategory) workInput._showCategory = show.category;
          const baseRes = baselineScoring.getBestScore(baseInput, { stats: {} });
          const workRes = workingScoring.getBestScore(workInput, { stats: {} });
          const baseScore = baseRes?.score ?? null;
          const workScore = workRes?.score ?? null;
          const baseSrc = baseRes?.source ?? null;
          const workSrc = workRes?.source ?? null;
          if (baseScore !== workScore || baseSrc !== workSrc) {
            const outletKey = (review.outletId || review.outlet || '').toLowerCase().replace(/\s+/g, '-');
            scoreFlips.push({
              showId,
              outlet: review.outletId || review.outlet || 'unknown',
              critic: review.criticName || '',
              url: review.url || '',
              publishDate: review.publishDate || '',
              tier: T1_OUTLETS.has(outletKey) ? 'T1' : 'other',
              baselineScore: baseScore,
              baselineSource: baseSrc,
              workingScore: workScore,
              workingSource: workSrc,
              scoreSourceField: review.scoreSource || null,
            });
          }
        } catch (e) {
          // A getBestScore crash on a pathological review shouldn't abort the
          // whole delta. Count it but keep going.
          // (Pre-existing behavior for Phase A was to ignore bad JSON earlier;
          // match that tolerance here.)
        }
      }

      // ── Phase B: URL-date replay (BRO-6628) ──
      // extractDateFromUrl is not sandboxed anywhere else in this file (see
      // resolveReviewDate), so compare the two sides' extractors directly.
      if (runPhaseB && review.url) {
        try {
          const d = diffUrlDate(baselineScoring.extractDateFromUrl, workingScoring.extractDateFromUrl, review.url);
          if (d) {
            const outletKey = (review.outletId || review.outlet || '').toLowerCase().replace(/\s+/g, '-');
            urlDateFlips.push({
              showId,
              outlet: review.outletId || review.outlet || 'unknown',
              critic: review.criticName || '',
              url: review.url,
              publishDate: review.publishDate || '',
              tier: T1_OUTLETS.has(outletKey) ? 'T1' : 'other',
              baselineUrlDate: describeUrlDate(d.baseline),
              workingUrlDate: describeUrlDate(d.working),
            });
          }
        } catch (e) { /* a crashing extractor on one URL must not abort the delta */ }
      }

      // ── Phase A: inclusion replay ──
      if (!runPhaseA) continue;

      const relPath = `${showId}/${f}`;
      const changedFile = changedReviewFiles.get(relPath);

      // Skip files unaffected by either sub-phase
      if (!changedShows.has(showId) && !inclusionDiff) continue;

      // Determine before/after state:
      // - Data-flag change: old data vs new data, same (working) guards
      // - Code change only: same data, baseline guards vs working guards
      // - Both changed: old data + baseline guards vs new data + working guards
      const baselineData = changedFile ? changedFile.old : review;
      const baselineGuards = (inclusionDiff && baseline) ? baseline : working;

      const baselineDecision = baselineData
        ? decideInclusion(baselineData, show, baselineGuards, path.join(baselineDirFor(showId), f))
        : { included: false, reason: 'new file' };
      const workingDecision = review
        ? decideInclusion(review, show, working, path.join(showDir, f))
        : { included: false, reason: 'deleted' };

      if (baselineDecision.included === workingDecision.included) continue;

      const outletKey = (review.outletId || review.outlet || '').toLowerCase().replace(/\s+/g, '-');
      const isT1 = T1_OUTLETS.has(outletKey);

      const flip = {
        showId,
        outlet: review.outletId || review.outlet || 'unknown',
        critic: review.criticName || '',
        url: review.url || '',
        publishDate: review.publishDate || '',
        openingDate: show.openingDate || '',
        tier: isT1 ? 'T1' : 'other',
        baselineReason: baselineDecision.reason,
        workingReason: workingDecision.reason,
      };

      if (baselineDecision.included && !workingDecision.included) {
        flipsExcluded.push(flip);
      } else {
        flipsIncluded.push(flip);
      }
    }
  }

  // ── Phase A: deleted-file pass ────────────────────────────────────────────
  // Files deleted from the working tree are skipped by readdirSync above.
  // Iterate changedReviewFiles entries where new===null to catch deletions.
  if (runPhaseA && dataFlagDiff) {
    for (const [relPath, { old: oldData }] of changedReviewFiles) {
      if (oldData === null) continue; // new file (no old data) — already handled above
      const absPath = path.join(REVIEW_TEXTS_DIR, relPath);
      if (fs.existsSync(absPath)) continue; // file still exists — handled in main loop
      const showId = relPath.split('/')[0];
      const show = showById.get(showId);
      if (!show) continue;
      const baselineGuards = (inclusionDiff && baseline) ? baseline : working;
      const baselineDecision = decideInclusion(oldData, show, baselineGuards, path.join(baselineDirFor(showId), path.basename(relPath)));
      if (!baselineDecision.included) continue; // was already excluded — no flip
      const outletKey = (oldData.outletId || oldData.outlet || '').toLowerCase().replace(/\s+/g, '-');
      flipsExcluded.push({
        showId,
        outlet: oldData.outletId || oldData.outlet || 'unknown',
        critic: oldData.criticName || '',
        url: oldData.url || '',
        publishDate: oldData.publishDate || '',
        openingDate: show.openingDate || '',
        tier: T1_OUTLETS.has(outletKey) ? 'T1' : 'other',
        baselineReason: baselineDecision.reason,
        workingReason: 'deleted',
      });
    }
  }

  // ─── Summarize ──────────────────────────────────────────────────────────────

  const t1InclusionFlips = flipsExcluded.filter(f => f.tier === 'T1').length
                          + flipsIncluded.filter(f => f.tier === 'T1').length;
  const t1ScoreFlips = scoreFlips.filter(f => f.tier === 'T1').length;
  const t1UrlDateFlips = urlDateFlips.filter(f => f.tier === 'T1').length;
  const t1Flips = t1InclusionFlips + t1ScoreFlips + t1UrlDateFlips;
  const totalFlips = flipsExcluded.length + flipsIncluded.length + scoreFlips.length + urlDateFlips.length;

  const affectedShowsExcluded = new Set(flipsExcluded.map(f => f.showId));
  const affectedShowsIncluded = new Set(flipsIncluded.map(f => f.showId));
  const affectedShowsScore = new Set(scoreFlips.map(f => f.showId));
  const affectedShowsUrlDate = new Set(urlDateFlips.map(f => f.showId));

  // task #1929: a touched rebuild-all-reviews.js exclusion-loop site means
  // decideInclusion()'s replay above (however clean) does not cover the real
  // change — never let this report "safe to proceed" on flip counts alone.
  const cannotAutoVerify = rebuildLoopTouch.touched;
  const significant = isSignificant({ cannotAutoVerify, dataInputDrift, llmInputChanged, totalFlips, t1Flips });

  if (OUT_JSON) {
    console.log(JSON.stringify({
      base: BASE_REF,
      processed,
      // Total flips under the same name the early exits use, so consumers
      // (autoclear-batch-gate.js) read one field on every path.
      flips: totalFlips,
      significant,
      llmInputChanged,
      phasesRun: { inclusion: runPhaseA, scoreValue: runPhaseB },
      flipsExcluded: flipsExcluded.length,
      flipsIncluded: flipsIncluded.length,
      scoreFlips: scoreFlips.length,
      urlDateFlips: urlDateFlips.length,
      showsAffectedUrlDate: affectedShowsUrlDate.size,
      t1Flips,
      t1ScoreFlips,
      showsAffectedExcluded: affectedShowsExcluded.size,
      showsAffectedIncluded: affectedShowsIncluded.size,
      showsAffectedScore: affectedShowsScore.size,
      t1Details: [...flipsExcluded, ...flipsIncluded, ...scoreFlips, ...urlDateFlips].filter(f => f.tier === 'T1'),
      // Full flip detail (capped) — without this, a within-tolerance non-T1
      // delta is unexplainable: the human gate requires saying WHICH reviews
      // moved and why, and the text mode only prints per-show counts.
      flipDetails: {
        excluded: flipsExcluded.slice(0, 100),
        included: flipsIncluded.slice(0, 100),
        scoreChanged: scoreFlips.slice(0, 100),
        urlDateChanged: urlDateFlips.slice(0, 100),
      },
      cannotAutoVerify,
      dataInputDrift,
      dataInputs: dataInputReport.inputs,
      rebuildLoopTouchedSites: cannotAutoVerify ? rebuildLoopTouch.sites : undefined,
    }, null, 2));
  } else {
    const header = cannotAutoVerify
      ? '🛑 SCORING DELTA — rebuild-all-reviews.js exclusion loop touched, CANNOT AUTO-VERIFY'
      : (llmInputChanged.length > 0
        ? '⚠️  SCORING DELTA — LLM scoring input changed, the replay CANNOT measure it'
        : (significant ? '⚠️  SCORING DELTA — significant change detected' : '✅ scoring delta — minor change'));
    console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(header);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(`Comparing working-tree vs ${BASE_REF}`);
    console.log(`Phases run: ${[runPhaseA && 'inclusion', runPhaseB && 'score-source'].filter(Boolean).join(' + ') || 'none'}`);
    console.log(`Reviews processed: ${processed.toLocaleString()}`);
    console.log('');
    if (runPhaseA) {
      console.log(`Newly EXCLUDED:   ${flipsExcluded.length} reviews across ${affectedShowsExcluded.size} shows`);
      console.log(`Newly INCLUDED:   ${flipsIncluded.length} reviews across ${affectedShowsIncluded.size} shows`);
    }
    if (runPhaseB) {
      console.log(`SCORE CHANGED:    ${scoreFlips.length} reviews across ${affectedShowsScore.size} shows`);
      console.log(`URL DATE CHANGED: ${urlDateFlips.length} reviews across ${affectedShowsUrlDate.size} shows`);
    }
    console.log(`T1 outlet flips:  ${t1Flips}  (inclusion: ${t1InclusionFlips}, score: ${t1ScoreFlips}, url-date: ${t1UrlDateFlips})`);
    console.log('');

    if (flipsExcluded.length > 0) {
      console.log('TOP SHOWS — newly excluded reviews:');
      const byShow = new Map();
      for (const f of flipsExcluded) byShow.set(f.showId, (byShow.get(f.showId) || 0) + 1);
      const sorted = [...byShow.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
      for (const [sid, count] of sorted) console.log(`  ${sid}: -${count}`);
      if (byShow.size > 10) console.log(`  ...and ${byShow.size - 10} more shows`);
      console.log('');
    }

    if (scoreFlips.length > 0) {
      console.log('TOP SHOWS — score/source changed:');
      const byShow = new Map();
      for (const f of scoreFlips) byShow.set(f.showId, (byShow.get(f.showId) || 0) + 1);
      const sorted = [...byShow.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
      for (const [sid, count] of sorted) console.log(`  ${sid}: ${count}`);
      if (byShow.size > 10) console.log(`  ...and ${byShow.size - 10} more shows`);
      console.log('');
    }

    if (urlDateFlips.length > 0) {
      console.log('SAMPLE — URL date changed (extractDateFromUrl):');
      for (const f of urlDateFlips.slice(0, 10)) {
        console.log(`  - ${f.showId} · ${f.outlet}: ${f.baselineUrlDate} → ${f.workingUrlDate}  ${f.url}`);
      }
      if (urlDateFlips.length > 10) console.log(`  ...and ${urlDateFlips.length - 10} more`);
      console.log('');
    }

    const t1Exc = flipsExcluded.filter(f => f.tier === 'T1');
    if (t1Exc.length > 0) {
      console.log('T1 OUTLETS newly excluded (the ones that matter most):');
      for (const f of t1Exc.slice(0, 15)) {
        console.log(`  - ${f.showId} · ${f.outlet} · ${f.critic} (${f.publishDate}) [${f.workingReason}]`);
      }
      if (t1Exc.length > 15) console.log(`  ...and ${t1Exc.length - 15} more T1 flips`);
      console.log('');
    }

    const t1Score = scoreFlips.filter(f => f.tier === 'T1');
    if (t1Score.length > 0) {
      console.log('T1 OUTLETS with score/source change:');
      for (const f of t1Score.slice(0, 15)) {
        console.log(`  - ${f.showId} · ${f.outlet} · ${f.critic}: ${f.baselineScore}/${f.baselineSource} → ${f.workingScore}/${f.workingSource}`);
      }
      if (t1Score.length > 15) console.log(`  ...and ${t1Score.length - 15} more T1 score flips`);
      console.log('');
    }

    if (cannotAutoVerify) {
      printCannotAutoVerifyBanner(rebuildLoopTouch);
    } else if (significant) {
      console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
      console.log('BEFORE MERGING:');
      console.log('  1. Paste this summary to the user');
      console.log('  2. For each affected flagship show, spot-check the review — is the change correct?');
      console.log('  3. Get user confirmation that the delta is intentional');
      if (llmInputChanged.length > 0) {
        console.log('  4. ' + LLM_INPUT_CHANGED_MSG(llmInputChanged));
      }
      console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    } else {
      console.log('Delta within tolerance. Safe to proceed.');
    }
  }

  process.exit(significant ? 2 : 0);
}

module.exports = { listingPatternsKey, INCLUSION_FILES, SCORE_VALUE_FILES, LLM_INPUT_FILES, gitDiffHasChanges, changedFiles, isSignificant, ensureBaseRef, decideInclusion, FLAG_FIELDS, findLogExclusionSites, findSilentLoopReturns, parseUnifiedHunks, computeTouchedSites, detectRebuildLoopTouch };

// What this run measured, stamped with its real exit code for the Stop hook
// (BRO-5270). Set once main() starts real work, so --help leaves no stamp.
let RUN_STAMP = null;

if (require.main === module) {
  process.on('exit', (code) => { if (RUN_STAMP) writeStamp({ exitCode: code, ...RUN_STAMP }); });
  try {
    main();
  } catch (e) {
    console.error(`[scoring-delta] fatal: ${e.message}`);
    console.error(e.stack);
    process.exit(1);
  }
}
