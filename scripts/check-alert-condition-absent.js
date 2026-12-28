#!/usr/bin/env node
/**
 * check-alert-condition-absent.js — machine-checkable acceptance criteria for
 * owner-alert-router cards whose condition has no more specific command
 * (BRO-3889).
 *
 * owner-alert-router.js's buildCardNotes used to give every non-health-check
 * condition (gap:, cron-health-chronic:, backstop:, land:, ... ~63% of the
 * conditions it files) a prose-only acceptance line, which evaluateVerifiability
 * (scripts/lib/verify-gate.js) does not arm, so linear-next.js refused every
 * such card. The router's own alert ledger already records whether a condition
 * is still firing; this reads it.
 *
 * Verdict, per ledger entry (routeAlert updates lastSeen on EVERY fire,
 * including silent refires inside the cooldown; resolveCondition sets
 * status:'resolved' + resolvedAt):
 *   resolved, and not seen again since resolvedAt  -> not firing (exit 0)
 *   open, lastSeen within QUIET_WINDOW_H            -> firing     (exit 1)
 *   open, lastSeen older than QUIET_WINDOW_H        -> cannot tell (exit 3)
 *     (many families never call resolveCondition and one-shot detectors just stop
 *     looking, so quiet is not evidence of a fix)
 *   anything unparseable                            -> cannot tell (exit 3)
 *
 * Never a vacuous pass: a key that is in no ledger, an unreadable ledger, or a
 * ledger with no write in LEDGER_MAX_AGE_H (the router is not running, so
 * "quiet" means nothing) all exit 3.
 *
 * Deliberately READ-ONLY: it never calls into owner-alert-router.js (whose
 * loadLedger/persist paths write), it only JSON.parses the files.
 *
 * Ledger read: ALERT_LEDGER_PATH when set (the router's own override; tests point
 * it at a fixture), otherwise the git-tracked CI ledger data/audit/alert-ledger.json,
 * falling back to the machine-local ledger for keys only it knows (ledgersForKey).
 *
 * The key travels as base64url (--key-b64) for the same reason as
 * check-health-row-absent.js: the check runner splits on whitespace with no
 * quote parsing and SAFE_CHECK_FORMS accepts a single [A-Za-z0-9_-] token. The
 * encoder (alertAbsentCheckCmd in scripts/lib/health-row-check-cmd.js) clamps
 * via rowMatchKey; this side applies rowMatchKey to every ledger key too.
 *
 * Exit codes: 0 not firing · 1 firing · 2 usage/decode error · 3 cannot tell
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { rootCauseIssueNumber, replayCase: replayRootCauseCase } = require('./lib/feedback-rootcause-cases.js');
const { earliestPass: computeEarliestPass, matchingRows, ledgerIsStale, newestActivity, ts, LEDGER_MAX_AGE_H } = require('./lib/earliest-pass.js');
const { undecoratedDigestTitle, digestKeyMatchesTitle } = require('./lib/digest-condition-title.js');

const TRACKED_LEDGER = path.join(__dirname, '..', 'data', 'audit', 'alert-ledger.json');
// owner-alert-router.js DEFAULT_COOLDOWN_HOURS: a condition that has not fired
// once in a full cooldown window is not currently firing.
const QUIET_WINDOW_H = 168;

// BRO-8426: an opening-night check's kind:'alert' remediation routes
// `opening-night-<check>-<showId>` when the check fails, but nothing resolves
// that row when the check later passes: only the router's 168h absence sweep
// does. So a fix that landed a day after the alert read "still firing" for a
// week (BRO-7669: isRevival set on The Ugly One, check green, ledger open).
// For these keys the condition IS the check, so re-run the real check on
// today's data. Only checks whose context is shows / reviewsDoc / review texts
// (no drift state, no score history) and whose conditionKey is exactly
// `opening-night-<name>-<show.id>` are listed. A replay that cannot decide
// (show missing or closed, data unreadable or stale, the show's review texts
// absent) falls back to the ledger. Kill switch: ALERT_REPLAY_DISABLED=1.
// needsReviewTexts: an ok verdict means something only if the show's own
// review-texts dir was read, unless a `settledBy` flag short-circuits the check.
const REPLAYABLE_OPENING_NIGHT_CHECKS = [
  { name: 'revival-unverified', needsReviewTexts: true, settledBy: ['isRevival', 'revivalVerifiedNot'], load: () => require('./lib/opening-night-checks/revival-unverified.check.js') },
  { name: 'placeholder-synopsis', load: () => require('./lib/opening-night-checks/placeholder-synopsis.check.js') },
  { name: 'stale-upcoming-tag', load: () => require('./lib/opening-night-checks/stale-upcoming-tag.check.js') },
  { name: 'assigned-score-schema', load: () => require('./lib/opening-night-checks/assigned-score-schema.check.js') },
  { name: 'review-cards-complete', load: () => require('./lib/opening-night-checks/review-cards-complete.check.js') },
  { name: 'orphan-scoresource', load: () => require('./lib/opening-night-checks/orphan-scoresource.check.js') },
  { name: 'wrong-production-bww', load: () => require('./lib/opening-night-checks/wrong-production-bww.check.js') },
  // BRO-9400: the short-text warning keys on `…:short:<showId>` and the checklist only runs near opening night, so a
  // landed fix (BRO-9189) left its card open on a ledger row nothing re-ran. Firing = this check still has a short
  // warning (its error variant can carry them too, under the other key).
  { name: 'fulltext-mentions-show', keyPrefix: 'opening-night-fulltext-mentions-show:short:', needsReviewTexts: true, skipIsUnknown: true,
    firing: (r) => !r.ok && !!(r.details && Array.isArray(r.details.shortWarnings) && r.details.shortWarnings.length),
    load: () => require('./lib/opening-night-checks/fulltext-mentions-show.check.js') },
  // BRO-9768: the rest of the alert-raising checks. Fixed reviews kept their cards open for the 168h quiet sweep.
  // skipIsUnknown: these checks answer ok with a "skipping" / "could not read" message when they looked at nothing, which is not a fix.
  // The `:short:` / `:missing:` entries must stay above their bare-prefix sibling (first match wins).
  { name: 'cv-wrongproduction-unhandled', needsReviewTexts: true, skipIsUnknown: true, load: () => require('./lib/opening-night-checks/cv-wrongproduction-unhandled.check.js') },
  { name: 'fulltext-mentions-show', keyPrefix: 'opening-night-fulltext-mentions-show:', needsReviewTexts: true, skipIsUnknown: true, load: () => require('./lib/opening-night-checks/fulltext-mentions-show.check.js') },
  { name: 'publish-date-pre-opening', keyPrefix: 'opening-night-publish-date-pre-opening:missing:', needsReviewTexts: true, skipIsUnknown: true,
    firing: (r) => !r.ok && !!(r.details && Array.isArray(r.details.missingDateWarnings) && r.details.missingDateWarnings.length),
    load: () => require('./lib/opening-night-checks/publish-date-pre-opening.check.js') },
  { name: 'publish-date-pre-opening', keyPrefix: 'opening-night-publish-date-pre-opening:', needsReviewTexts: true, skipIsUnknown: true, load: () => require('./lib/opening-night-checks/publish-date-pre-opening.check.js') },
  { name: 'roundup-url-mismatch', needsReviewTexts: true, skipIsUnknown: true, load: () => require('./lib/opening-night-checks/roundup-url-mismatch.check.js') },
  { name: 'slug-mismatch', needsReviewTexts: true, skipIsUnknown: true, load: () => require('./lib/opening-night-checks/slug-mismatch.check.js') },
];

// Alert-raising checks that cannot be replayed, with why (tests/unit/check-alert-condition-absent.test.mjs
// fails when a check raises an alert and is in neither list).
const NOT_REPLAYABLE = {
  'unexplained-score-jump': 'compares two daily score snapshots; today\'s data alone cannot answer it',
};

// Remediation keys of the form `<remediationKey>:<showId>` (opening-night-remediation.js escalates with
// `opening-night-remediation-exhausted-<remediationKey>:<showId>`). `name` is the REMEDIATION key, which can
// differ from the check name (t1-outlets-scored emits t1-missing and t1-unscored). Firing = the check still
// fails AND still declares that remediation key for this show (BRO-9068, again for t1-missing).
const EXHAUSTED_REPLAYS = [
  { name: 'empty-cast', load: () => require('./lib/opening-night-checks/empty-cast.check.js') },
  { name: 't1-missing', needsScore: true, load: () => require('./lib/opening-night-checks/t1-outlets-scored.check.js') },
  { name: 't1-unscored', needsScore: true, load: () => require('./lib/opening-night-checks/t1-outlets-scored.check.js') },
];

function declaresRemediation(result, remediationKey) {
  const raw = result && result.details && result.details.remediation;
  const specs = Array.isArray(raw) ? raw : raw ? [raw] : [];
  // A quietWhenExhausted spec keeps retrying but never raises the "gave up" alert, so it is not that condition (BRO-9822).
  return specs.some(sp => sp && sp.key === remediationKey && !sp.quietWhenExhausted);
}

// shows.json carries no compositeScore: the checklist computes it (opening-night-checklist.js resolveTargetShows).
// Replaying on the raw row made every score-gated check answer "No compositeScore yet" = ok, a pass for any show (BRO-9822).
function withCompositeScore(show, showReviews) {
  const outlets = require('../data/outlet-registry.json').outlets;
  const r = require('./lib/compute-critic-score.js').computeCriticScore(showReviews, outlets, show.category, show.type);
  return { ...show, compositeScore: r ? Math.round(r.s) : null, reviewCount: showReviews.length };
}

function replayTarget(key) {
  // BRO-9068: the remediation loop escalates a check that kept failing under
  // `opening-night-remediation-exhausted-<check>:<showId>` (opening-night-remediation.js).
  // Nothing resolves that row when the check later goes green (a cast gets published),
  // so the card read "still firing" for 168h. The condition is the check itself: re-run it.
  for (const c of EXHAUSTED_REPLAYS) {
    const prefix = `opening-night-remediation-exhausted-${c.name}:`;
    if (key.startsWith(prefix) && key.length > prefix.length) { const showId = key.slice(prefix.length); return { ...c, showId, firing: r => !r.ok && declaresRemediation(r, `${c.name}:${showId}`) }; }
  }
  for (const c of REPLAYABLE_OPENING_NIGHT_CHECKS) {
    const prefix = c.keyPrefix || `opening-night-${c.name}-`;
    if (key.startsWith(prefix) && key.length > prefix.length) return { ...c, showId: key.slice(prefix.length) };
  }
  return null;
}

function readJson(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }

// Same grouping opening-night-checklist.js loadReviewsDoc applies: the checks
// read context.reviewsDoc[show.id] (opening-night-checks/types.js), never the
// flat reviews.json document (ship-check P0: the raw doc read "No reviews yet").
function groupReviewsByShow(reviews) {
  const doc = {};
  for (const r of reviews) {
    if (!r || !r.showId) continue;
    (doc[r.showId] = doc[r.showId] || []).push(r);
  }
  return doc;
}

/**
 * Re-run the opening-night check that owns `key` against current data.
 * Paths come from ALERT_REPLAY_* env overrides (tests) or the repo defaults.
 * @returns {null | { code: 0|1, message: string }} null = cannot decide here
 */
function replayOpeningNightCheck(key, env = process.env) {
  if (env.ALERT_REPLAY_DISABLED === '1') return null;
  const target = replayTarget(key);
  if (!target) return null;
  const dataDir = path.join(__dirname, '..', 'data');
  const showsPath = env.ALERT_REPLAY_SHOWS_PATH || path.join(dataDir, 'shows.json');
  let shows;
  let reviewsDoc;
  try {
    // Old core data proves nothing about today (same bound as the ledger).
    const reviewsPath = env.ALERT_REPLAY_REVIEWS_PATH || path.join(dataDir, 'reviews.json');
    if ([showsPath, reviewsPath].some(p => (Date.now() - fs.statSync(p).mtimeMs) / 36e5 > LEDGER_MAX_AGE_H)) return null;
    const doc = readJson(showsPath);
    shows = Array.isArray(doc) ? doc : doc.shows;
    const reviews = readJson(reviewsPath);
    const flat = Array.isArray(reviews) ? reviews : reviews && reviews.reviews;
    if (!Array.isArray(flat) || flat.length === 0) return null;
    reviewsDoc = groupReviewsByShow(flat);
  } catch {
    return null;
  }
  if (!Array.isArray(shows)) return null;
  const show = shows.find(s => s && s.id === target.showId);
  // A closed show is skipped by some checks: "ok" there is not "fixed".
  if (!show || show.status === 'closed') return null;
  let reviewTextsRoot = env.ALERT_REPLAY_REVIEW_TEXTS_DIR || null;
  if (!reviewTextsRoot) {
    try { reviewTextsRoot = require('./lib/review-texts-dir').resolveReviewTextsDir(); } catch { reviewTextsRoot = null; }
  }
  // A check that reads review texts passes vacuously when this show's texts
  // are absent (empty or partial corpus), unless a settling flag decides it.
  const settled = (target.settledBy || []).some(f => show[f] === true);
  if (target.needsReviewTexts && !settled) {
    let present = false;
    // existsSync, not statSync().isDirectory(): false (not a throw) on a dangling symlink.
    try { present = !!reviewTextsRoot && fs.existsSync(path.join(reviewTextsRoot, show.id)); } catch { present = false; }
    if (!present) return null;
  }
  let result;
  try {
    const mod = target.load();
    const scored = target.needsScore ? withCompositeScore(show, reviewsDoc[show.id] || []) : show;
    // Deferred is not fixed: with no score yet the check cannot answer, so the ledger does.
    if (target.needsScore && scored.compositeScore == null) return null;
    result = mod.run(scored, { shows, reviewsDoc, reviewTextsRoot, now: new Date() });
  } catch {
    return null;
  }
  if (!result || typeof result.then === 'function' || typeof result.ok !== 'boolean') return null;
  if (target.skipIsUnknown && result.ok && /\bskipping\b|could not read/i.test(String(result.message || ''))) return null;
  const emitted = result.details && result.details.remediation && result.details.remediation.conditionKey;
  if (target.firing ? target.firing(result) : (!result.ok && (!emitted || emitted === key))) {
    return { code: 1, message: `FAIL: "${key}" still firing — re-ran the ${target.name} check on ${show.id}: ${result.message}` };
  }
  return { code: 0, message: `PASS: "${key}" not firing — re-ran the ${target.name} check on ${show.id} against current data: ${result.message} (the alert-ledger row, if still open, closes on the router's quiet sweep)` };
}

/**
 * BRO-9292: a `theater-newsletter-facts:<hash>` condition is "these facts are not on file". The weekly
 * reader resolves the row, so ask the same question of today's data instead of waiting up to a week.
 * A resolved row is left to the ledger: a reviewer may have ruled the newsletter wrong.
 */
function replayNewsletterFacts(key, ledgers, env = process.env) {
  const nf = require('./lib/newsletter-facts.js');
  if (env.ALERT_REPLAY_DISABLED === '1' || !key.startsWith(nf.FACTS_KEY_PREFIX)) return null;
  const row = matchingRows(ledgers, key).get(key);
  if (!row || !row.entry || row.entry.status !== 'open') return null;
  const dataDir = path.join(__dirname, '..', 'data');
  const showsPath = env.ALERT_REPLAY_SHOWS_PATH || path.join(dataDir, 'shows.json');
  const commercialPath = env.ALERT_REPLAY_COMMERCIAL_PATH || path.join(dataDir, 'commercial.json');
  let left;
  try {
    if ([showsPath, commercialPath].some(p => (Date.now() - fs.statSync(p).mtimeMs) / 36e5 > LEDGER_MAX_AGE_H)) return null;
    const { shows } = readJson(showsPath);
    const { shows: commercialShows } = readJson(commercialPath);
    if (!Array.isArray(shows) || !shows.length || !commercialShows) return null;
    left = nf.outstandingFacts(key, row.entry, { shows, commercialShows });
  } catch {
    return null;
  }
  if (!left) return null;
  if (left.length) return { code: 1, message: `FAIL: "${key}" still firing — not on file or contradicted: ${left.map(f => `${f.slug || f.show} ${f.field} (${f.issueUrl})`).join('; ')}` };
  return { code: 0, message: `PASS: "${key}" not firing — every fact it names is on file in today's data (the ledger row closes on the next weekly newsletter run)` };
}

function replayWith(ledgers) {
  return key => replayOpeningNightCheck(key) || replayNewsletterFacts(key, ledgers);
}

function ledgerPaths() {
  if (process.env.ALERT_LEDGER_PATH) return [process.env.ALERT_LEDGER_PATH];
  // Tracked CI ledger only: the verify runner replaces $HOME with a throwaway dir
  // (autonomous-checks.js checksEnv), so a machine-local ledger is never visible
  // there and reading it only in some runs would make the verdict depend on the caller.
  return [TRACKED_LEDGER];
}

/**
 * BRO-7700: a Mac launchd alert (dispatch watchdog) is only ever written to the
 * machine-local ledger, so its card could never pass. Fallback ONLY when the
 * tracked ledger has no row for the key, and then the local ledger alone is
 * judged (its own staleness). userInfo().homedir ignores the verify runner's
 * throwaway $HOME.
 */
function defaultLocalLedger() {
  if (process.env.ALERT_LEDGER_PATH) return null;
  // userInfo() throws for a uid with no passwd entry (some containers).
  try { return path.join(os.userInfo().homedir, '.broadwayscore-state', 'alert-ledger.json'); } catch { return null; }
}

function ledgersForKey(key, { paths = ledgerPaths(), localPath = defaultLocalLedger() } = {}) {
  const ledgers = loadLedgers(paths);
  if (!localPath || matchingRows(ledgers, key).size || !fs.existsSync(localPath)) return ledgers;
  let local;
  try { local = loadLedgers([localPath]); } catch { return ledgers; }
  return matchingRows(local, key).size ? local : ledgers;
}

/** Loads every ledger that exists. Throws only if NONE is readable. */
function loadLedgers(paths) {
  const out = [];
  const errors = [];
  for (const p of paths) {
    if (!fs.existsSync(p)) { errors.push(`${p}: missing`); continue; }
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (!parsed || typeof parsed.conditions !== 'object' || parsed.conditions === null) {
        errors.push(`${p}: no conditions object`);
        continue;
      }
      out.push({ path: p, conditions: parsed.conditions });
    } catch (err) {
      errors.push(`${p}: ${err.message}`);
    }
  }
  if (!out.length) throw new Error(errors.join('; ') || 'no ledger paths');
  return out;
}

/** 'firing' | 'absent' | 'unknown' for one ledger entry. */
function classifyEntry(entry, nowMs) {
  if (!entry || typeof entry !== 'object') return { verdict: 'unknown', why: 'entry is not an object' };
  const lastSeen = ts(entry.lastSeen);
  if (entry.status === 'resolved') {
    // BRO-6435: 17 ledger rows are 'resolved' with no resolvedAt (older writers). The row stopped
    // changing at lastSeen, so a resolved row never seen after that is absent; one with neither
    // timestamp still cannot be judged.
    const stamp = Number.isFinite(ts(entry.resolvedAt)) ? entry.resolvedAt : entry.lastSeen;
    const resolvedAt = ts(stamp);
    if (!Number.isFinite(resolvedAt)) return { verdict: 'unknown', why: 'resolved without a parseable resolvedAt or lastSeen' };
    if (Number.isFinite(lastSeen) && lastSeen > resolvedAt) return { verdict: 'unknown', why: 'seen after it was resolved' };
    return { verdict: 'absent', why: `resolved ${stamp}${entry.resolvedAt ? '' : ' (no resolvedAt; lastSeen used)'}${entry.resolveReason ? ` (${entry.resolveReason})` : ''}` };
  }
  if (entry.status === 'open') {
    if (!Number.isFinite(lastSeen)) return { verdict: 'unknown', why: 'open without a parseable lastSeen' };
    const ageH = (nowMs - lastSeen) / 36e5;
    if (ageH <= QUIET_WINDOW_H) return { verdict: 'firing', why: `open, last fired ${entry.lastSeen} (${ageH.toFixed(1)}h ago, within ${QUIET_WINDOW_H}h)` };
    // Quiet is NOT proof of a fix: one-shot/windowed detectors simply stop looking
    // (review of BRO-3889), so only an explicit resolve counts as absent.
    return { verdict: 'unknown', why: `open but quiet: last fired ${entry.lastSeen} (${ageH.toFixed(1)}h ago, > ${QUIET_WINDOW_H}h); the condition was never resolved, so quiet proves nothing` };
  }
  return { verdict: 'unknown', why: `unrecognised status ${JSON.stringify(entry.status)}` };
}

function earliestPass(ledgers, key, nowMs = Date.now(), options = {}) {
  return computeEarliestPass(ledgers, key, nowMs, { ...options, replay: options.replay === undefined ? replayWith(ledgers) : options.replay });
}

/** earliestPass for this script's own argv (scripts/lib/recheck-earliest-pass.js). */
function earliestPassForArgv(argv, nowMs = Date.now()) {
  const key = keyFromArgs(argv);
  if (!key) return null;
  let ledgers;
  try { ledgers = ledgersForKey(key); } catch { return null; }
  return earliestPass(ledgers, key, nowMs);
}

function keyFromArgs(args) {
  let key = null;
  const b64At = args.indexOf('--key-b64');
  const keyAt = args.indexOf('--key');
  if (b64At !== -1 && args[b64At + 1]) {
    const tok = args[b64At + 1];
    if (/^[A-Za-z0-9_-]+$/.test(tok)) key = Buffer.from(tok, 'base64url').toString('utf8');
  } else if (keyAt !== -1 && args[keyAt + 1]) {
    key = args[keyAt + 1];
  }
  if (!key || !key.trim() || key.includes('�')) return null;
  return key.trim();
}

/**
 * Pure decision over already-loaded ledgers. Exported for tests.
 * @returns {{ code: 0|1|3, message: string }}
 */
function decide(ledgers, key, nowMs = Date.now(), { replay = replayWith(ledgers) } = {}) {
  // BRO-7919: the proposal email's root-cause button keys its card
  // `reader-feedback-rootcause-<issue>`, which no router writes to the ledger.
  // Its condition is "the intake router still leaves that ask open": replay the
  // ask's recorded case through the real router instead (no case: CANNOT TELL).
  const rootCauseIssue = rootCauseIssueNumber(key);
  if (rootCauseIssue != null) return replayRootCauseCase(rootCauseIssue);
  // BRO-8426: an opening-night check's own key is answered by the check itself.
  const replayed = replay ? replay(key) : null;
  if (replayed) return replayed;
  if (ledgerIsStale(ledgers, nowMs)) {
    const newest = newestActivity(ledgers);
    const newestAgeH = (nowMs - newest) / 36e5;
    return { code: 3, message: `CANNOT TELL: newest alert-ledger write is ${newest ? newestAgeH.toFixed(1) + 'h' : 'missing'} old (> ${LEDGER_MAX_AGE_H}h) — the ledger is stale, so a quiet condition proves nothing` };
  }
  const byKey = matchingRows(ledgers, key);
  if (!byKey.size) {
    return { code: 3, message: `CANNOT TELL: "${key}" is in no alert ledger (${ledgers.map(l => l.path).join(', ')}) — never a vacuous pass` };
  }
  const results = [...byKey.entries()].map(([k, { entry }]) => ({ k, ...classifyEntry(entry, nowMs) }));
  const firing = results.find(r => r.verdict === 'firing');
  if (firing) return { code: 1, message: `FAIL: "${firing.k}" still firing — ${firing.why}` };
  const unknown = results.find(r => r.verdict === 'unknown');
  if (unknown) return { code: 3, message: `CANNOT TELL: "${unknown.k}" — ${unknown.why}` };
  return { code: 0, message: `PASS: ${results.map(r => `"${r.k}" ${r.why}`).join('; ')}` };
}

function main(argv) {
  const args = argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node scripts/check-alert-condition-absent.js (--key "<conditionKey>" | --key-b64 <base64url>)');
    console.log('Exit 0 not firing, 1 firing, 2 usage, 3 cannot tell (read-only; reads the alert ledger).');
    return 2;
  }
  const key = keyFromArgs(args);
  if (!key) {
    console.error('[check-alert-condition-absent] no valid conditionKey given (use --key or --key-b64)');
    return 2;
  }
  let ledgers;
  try {
    ledgers = ledgersForKey(key);
  } catch (err) {
    console.error(`[check-alert-condition-absent] CANNOT TELL: alert ledger unreadable — ${err.message}`);
    return 3;
  }
  const { code, message } = decide(ledgers, key);
  (code === 0 ? console.log : console.error)(`[check-alert-condition-absent] ${message}`);
  return code;
}

if (require.main === module) {
  try {
    process.exit(main(process.argv));
  } catch (err) {
    console.error(`[check-alert-condition-absent] crashed: ${err.stack || err.message}`);
    process.exit(3);
  }
}
module.exports = { main, ledgersForKey, decide, earliestPass, earliestPassForArgv, matchingRows, classifyEntry, replayOpeningNightCheck, replayNewsletterFacts, replayTarget, REPLAYABLE_OPENING_NIGHT_CHECKS, NOT_REPLAYABLE, EXHAUSTED_REPLAYS, undecoratedDigestTitle, digestKeyMatchesTitle, QUIET_WINDOW_H, LEDGER_MAX_AGE_H };
