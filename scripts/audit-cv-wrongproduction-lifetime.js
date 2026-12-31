#!/usr/bin/env node

/**
 * Lifetime corpus sweep for the cv-wrongproduction-unhandled bypass class (task #1731).
 *
 * scripts/lib/opening-night-checks/cv-wrongproduction-unhandled.check.js (built
 * after the Schmigadoon/juan-a-ramirez incident) catches reviews that ship
 * with contentVerification.wrongProduction=true but no clear-flag — the
 * "temporal-proximity confidence downgrade suppresses a correct
 * wrongProduction verdict" bypass. It only ever runs via
 * opening-night-checklist.js, which gates its target shows to
 * isWithinTwoDays(show.openingDate, now) — so a show more than 2 days past
 * opening is never checked again for the rest of its life.
 *
 * Task #1712's corpus audit (audit-flag-wipe-signature.js) found and fixed 3
 * live instances of exactly this bypass, all reintroduced weeks after opening
 * via an unrelated bug (#1695's maybeUpgradeUrl url-swap) — well outside the
 * ±2-day window the opening-night checklist covers. This script reuses the
 * SAME check function (no logic fork — a fork here would drift from the
 * checklist's definition of "unhandled") against every show in shows.json,
 * independent of opening date, so any FUTURE re-verification event (manual
 * recheck, other pipeline refetch) that reintroduces the bypass is caught
 * regardless of how the file got re-verified or how long ago the show opened.
 *
 * Usage:
 *   node scripts/audit-cv-wrongproduction-lifetime.js
 *   node scripts/audit-cv-wrongproduction-lifetime.js --json
 *   node scripts/audit-cv-wrongproduction-lifetime.js --show=ID
 *
 * Exit code: 1 if any unhandled CV.wrongProduction violation is found across
 * the corpus, 0 otherwise. Mirrors the check's own severity:'error' verdict —
 * this is the exact bypass class the check exists to catch, so a hit is
 * always a failure, never a warning.
 */

'use strict';

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { listShowDirs } = require('./lib/list-show-dirs.js');
const { shouldWriteSnapshot, newViolationKeysSince, waitingContext } = require('./lib/cv-lifetime-snapshot-mode.js');
const { assertCorpusScanned, CorpusNotScannedError } = require('./lib/corpus-scan-guard.js');
const cvWrongProductionUnhandled = require('./lib/opening-night-checks/cv-wrongproduction-unhandled.check.js');

const USAGE = `audit-cv-wrongproduction-lifetime.js — lifetime corpus sweep for the cv-wrongproduction-unhandled bypass class (task #1731)

Runs cv-wrongproduction-unhandled.check.js (the same check opening-night-checklist.js
uses, ±2-day window only) against EVERY show in shows.json, not just shows near
their opening date. Catches the juan-a-ramirez bypass class reappearing on
older shows via any future re-verification event.

Usage:
  node scripts/audit-cv-wrongproduction-lifetime.js [--json] [--show=ID]
                                                      [--review-texts-dir=PATH]
                                                      [--shows-path=PATH]
                                                      [--reviews-path=PATH]

  --json                machine-readable output
  --show=ID             scan a single show only
  --review-texts-dir=   override the corpus path (default data/review-texts)
  --shows-path=         override shows.json path (default data/shows.json)
  --reviews-path=       override reviews.json path (default data/reviews.json)
  --snapshot-path=      read and write the snapshot here (default data/audit/cv-wrongproduction-lifetime.json)
  --no-snapshot         skip writing data/audit/cv-wrongproduction-lifetime.json
  --check-only          alias for --no-snapshot

Exit code: 1 if any unhandled violation is found, 0 otherwise. A full-corpus run
(no --show) also writes data/audit/cv-wrongproduction-lifetime.json — the dead-man
snapshot health-check.js's digest reads (same shape as
cross-outlet-attribution-drift.json). Shadow-mode by design: near-opening
temporal-override reasoning ("[OVERRIDE: review within Nd of opening, likely
correct production]") legitimately produces cv.wrongProduction=true + low
confidence for a large share of the corpus without a formal clear-flag ever
being stamped — that's the SAME population opening-night-checklist.js's ±2-day
version of this check already surfaces as a low-urgency digest-disposition
alert (see data/audit/alert-ledger.json), not a real-time page. This script
runs it corpus-wide so that population is visible at all for older shows, but
does not hard-fail CI on it (see data-health-check.yml step comment).

BRO-7894: a hit counts as new only when its key was not in the last snapshot and its
review url was not listed there under the same show or the same filename (a rename), and a review queued for the 6-hourly live wrong-production vote is
set aside as awaiting-live-vote for 36h (the vote settles it inside that window). A row the
vote or the next rebuild will settle is set aside the same way for 36h from when this sweep first saw it waiting
(pendingSince in the snapshot), whatever the age of its verdict.

BRO-5437: the check now sets aside files already handled by a documented
pipeline decision (check.handledReason: the verifier's low-confidence temporal
override with no current different-show/director marker, priorRuns/tourLegs
windows, operator overrides, curator manual-clear reasons, and files whose own
wrongProduction flag keeps them out of reviews.json). They are counted under
"handled" in the snapshot, not as violations. This took the corpus from 1153
to 86 hits.

The digest's own warn/pass verdict (health-check.js) keys off newSinceLastRun
in the snapshot below, not totalViolations — with 800+ known-baseline hits, a
raw-total-driven digest would warn every single day forever and train the
owner to ignore it (the exact alert-fatigue failure this design is trying to
avoid at the paging layer). Delta-vs-previous-snapshot is what keeps the
signal meaningful: silence when nothing changed, a warn only when a violation
key (showId+filename) that wasn't in the last run's snapshot shows up.
`;

const ROOT = path.resolve(__dirname, '..');
const SNAPSHOT_ARG = process.argv.find((a) => a.startsWith('--snapshot-path='));
const SNAPSHOT_PATH = SNAPSHOT_ARG ? SNAPSHOT_ARG.slice('--snapshot-path='.length) : path.join(ROOT, 'data', 'audit', 'cv-wrongproduction-lifetime.json');

function loadReviewsDoc(reviewsPath) {
  const doc = {};
  const raw = JSON.parse(fs.readFileSync(reviewsPath, 'utf8'));
  for (const r of raw.reviews || []) {
    if (!doc[r.showId]) doc[r.showId] = [];
    doc[r.showId].push(r);
  }
  return doc;
}

function violationKeys(hits) {
  const keys = new Set();
  for (const h of hits) {
    for (const v of h.violations) keys.add(`${h.showId}::${v.filename}`);
  }
  return keys;
}

function main() {
  const argv = process.argv.slice(2);
  if (hasHelpFlag(argv)) { console.log(USAGE); return; }
  const json = argv.includes('--json');
  const showArg = (argv.find((a) => a.startsWith('--show=')) || '').split('=')[1] || null;
  const dirArg = argv.find((a) => a.startsWith('--review-texts-dir='));
  const REVIEW_TEXTS_DIR = dirArg ? dirArg.split('=')[1] : path.join(ROOT, 'data', 'review-texts');
  const showsArg = argv.find((a) => a.startsWith('--shows-path='));
  const SHOWS_PATH = showsArg ? showsArg.split('=')[1] : path.join(ROOT, 'data', 'shows.json');
  const reviewsArg = argv.find((a) => a.startsWith('--reviews-path='));
  const REVIEWS_PATH = reviewsArg ? reviewsArg.split('=')[1] : path.join(ROOT, 'data', 'reviews.json');

  let shows;
  try {
    shows = JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8')).shows || [];
  } catch (e) {
    console.error(`FAIL: could not read ${SHOWS_PATH}: ${e.message}`);
    process.exit(1);
  }
  if (showArg) shows = shows.filter((s) => s.id === showArg);

  let reviewsDoc;
  try {
    reviewsDoc = loadReviewsDoc(REVIEWS_PATH);
  } catch (e) {
    // Fail loud, not vacuously pass: a missing/malformed reviews.json makes
    // every show read as "No shipped reviews — skipping" in the underlying
    // check, which would silently report a clean corpus-wide scan.
    console.error(`FAIL: could not read ${REVIEWS_PATH}: ${e.message}`);
    process.exit(1);
  }
  // setAsideHandled (BRO-5437): count documented pipeline-handled files under
  // `handled` instead of as violations. Lifetime sweep only.
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8')); } catch { /* first run: every hit counts as new */ }
  // BRO-7894: when the sweep first saw each waiting row (waitingContext: a missing or old snapshot gives no clocks, only
  // the shorter grace on a fresh stamp, so losing the file makes the sweep louder). A row that leaves the queue drops out of the next snapshot.
  const pendingSince = {};
  const context = {
    reviewTextsRoot: REVIEW_TEXTS_DIR, reviewsDoc, setAsideHandled: true,
    ...waitingContext(prev),
    onPending: (key, clock) => { pendingSince[key] = clock; },
  };

  // "scanned" reflects directories actually present on disk (mirrors
  // audit-flag-wipe-signature.js), not how many shows.json entries happen to
  // match one — a near-empty review-texts checkout with a single matching
  // dir would otherwise satisfy the zero-only corpus-scan guard below.
  const scanned = showArg
    ? (fs.existsSync(path.join(REVIEW_TEXTS_DIR, showArg)) ? 1 : 0)
    : listShowDirs(REVIEW_TEXTS_DIR, { silent: true }).length;

  const hits = [];
  let corroboratedWarnings = 0;
  // BRO-5437: files the check recognized as already handled by a documented
  // pipeline decision, by reason, so the snapshot shows what was set aside.
  const handled = {};
  for (const show of shows) {
    const result = cvWrongProductionUnhandled.run(show, context);
    for (const [k, n] of Object.entries((result.details && result.details.handledCounts) || {})) {
      handled[k] = (handled[k] || 0) + n;
    }
    // BRO-4427: corroborated temporal overrides are non-blocking warnings in the
    // check, but still standing debt: counted here so they never go invisible.
    corroboratedWarnings += ((result.details && result.details.warnings) || []).length;
    if (result.severity === 'error') {
      hits.push({
        showId: show.id,
        title: show.title || show.id,
        openingDate: show.openingDate || null,
        message: result.message,
        violations: (result.details && result.details.violations) || [],
      });
    }
  }

  try {
    assertCorpusScanned(scanned, { gate: !showArg, label: REVIEW_TEXTS_DIR });
  } catch (e) {
    if (!(e instanceof CorpusNotScannedError)) throw e;
    console.error(`\nFAIL: ${e.message}`);
    process.exit(1);
  }

  const totalViolations = hits.reduce((n, h) => n + h.violations.length, 0);
  const currentKeys = violationKeys(hits);

  let newSinceLastRun = currentKeys.size;
  let newViolationKeys = [...currentKeys];
  if (shouldWriteSnapshot(argv, showArg)) {
    // BRO-7894: new = neither the key nor the review url was in the last run (a show-id or
    // byline rename no longer re-lists a known violation as new).
    newViolationKeys = newViolationKeysSince(hits, prev);
    newSinceLastRun = newViolationKeys.length;

    try {
      fs.mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true });
      fs.writeFileSync(SNAPSHOT_PATH, JSON.stringify({
        updatedAt: new Date().toISOString(),
        scanned,
        showsWithViolations: hits.length,
        totalViolations,
        newSinceLastRun,
        handled,
        newViolationKeys: newViolationKeys.slice(0, 50),
        violationKeys: [...currentKeys],
        pendingSince,
        hits,
      }, null, 2) + '\n');
    } catch (e) {
      console.error(`::warning::could not write snapshot to ${SNAPSHOT_PATH}: ${e.message}`);
    }
  }

  if (json) {
    console.log(JSON.stringify({
      scanned,
      showsWithViolations: hits.length,
      totalViolations,
      newSinceLastRun,
      handled,
      corroboratedWarnings,
      hits,
    }, null, 2));
  } else {
    console.log(`cv-wrongproduction-unhandled lifetime sweep (#1731): ${scanned} show(s) with review-texts scanned, ${hits.length} show(s) with unhandled violations (${totalViolations} review(s), ${newSinceLastRun} new since last run). Downgraded to warnings (temporal override, review text names the show): ${corroboratedWarnings}.`);
    const handledTotal = Object.values(handled).reduce((a, b) => a + b, 0);
    if (handledTotal > 0) {
      console.log(`Already handled by a documented pipeline decision (not counted): ${handledTotal} — ${Object.entries(handled).map(([k, n]) => `${k}=${n}`).join(', ')}.`);
    }
    for (const h of hits) {
      console.log(`\n-- ${h.title} (${h.showId}), opened ${h.openingDate || 'unknown'} --`);
      console.log(`  ${h.message.split('\n').join('\n  ')}`);
    }
    if (hits.length > 0) {
      console.log('\nEach hit needs a manual re-verification against the outlet\'s current article — same remediation as task #1712\'s findings.');
    }
  }

  process.exit(totalViolations > 0 ? 1 : 0);
}

main();
