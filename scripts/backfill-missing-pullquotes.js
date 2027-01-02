#!/usr/bin/env node
/**
 * backfill-missing-pullquotes.js (BRO-767)
 *
 * Scoped, narrow alternative to a full rebuild-all-reviews.js run. A full
 * rebuild recomputes every field on every review (score, critic-name
 * normalization, quote-wrapping) — a 20,000+ review diff for a bug that is
 * only about one field on ~40 reviews. This script touches ONLY the
 * `pullQuote` field, and ONLY on reviews that currently have none, using the
 * same finalizePullQuote() the rebuild uses (BRO-5798) so the two never disagree.
 *
 * Scope (matches the BRO-767 audit query): T1/T2 reviews, critic-level dedup
 * winner, assignedScore >= 70, pullQuote null/empty/<30 chars.
 *
 * --all widens scope to every review missing a pullQuote regardless of tier/
 * score (found via a /what-else pass on this same fix: the wiring gap the fix
 * closes isn't specific to T1/T2>=70, it's just where the BRO-767 audit query
 * happened to look. 17 reviews corpus-wide are recoverable; 4 are the T1/T2
 * ones the default scope already covers).
 *
 * Run:
 *   node scripts/backfill-missing-pullquotes.js            # apply (BRO-767 scope)
 *   node scripts/backfill-missing-pullquotes.js --all       # apply (every tier/score)
 *   node scripts/backfill-missing-pullquotes.js --dry-run   # report only
 */

'use strict';

const fs = require('fs');
const path = require('path');

const { finalizePullQuote } = require('./rebuild-all-reviews.js');
const { isIncludableForRebuild } = require('./lib/review-guards');
const { decodeHtmlEntities } = require('./lib/text-cleaning');
const { fileForReview, loadShowTexts } = require('./audit-pull-quotes.js');

const ROOT = path.join(__dirname, '..');
const REVIEWS_FILE = process.env.REVIEWS_FILE || path.join(ROOT, 'data', 'reviews.json');
const SHOWS_FILE = process.env.SHOWS_FILE || path.join(ROOT, 'data', 'shows.json');
const REVIEW_TEXTS_DIR = process.env.REVIEW_TEXTS_DIR || path.join(ROOT, 'data', 'review-texts');
const OUTLET_REGISTRY_FILE = process.env.OUTLET_REGISTRY_FILE || path.join(ROOT, 'data', 'outlet-registry.json');

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

/** Same dedup-winner selection the BRO-767 audit query uses. */
function findTargetReviews(reviews, outlets) {
  const tierByOutlet = {};
  for (const id of Object.keys(outlets)) tierByOutlet[id] = outlets[id].tier;

  const byCritic = new Map();
  for (const r of reviews) {
    if ((tierByOutlet[r.outletId] || 3) > 2) continue;
    if (!(r.assignedScore >= 70)) continue;
    const key = `${r.showId}|${r.outletId}|${(r.criticName || '__unk__').toLowerCase()}`;
    const existing = byCritic.get(key);
    if (!existing || (r.publishDate || '') > (existing.publishDate || '')) byCritic.set(key, r);
  }

  return [...byCritic.values()].filter(r => !r.pullQuote || r.pullQuote.length < 30);
}

/** Every review missing a pullQuote, regardless of tier/score (--all mode). */
function findAllMissingPullQuoteReviews(reviews) {
  return reviews.filter(r => !r.pullQuote || r.pullQuote.length < 30);
}

/**
 * The pullQuote the rebuild would ship for this review-texts file, or null.
 * Goes through finalizePullQuote (BRO-5798), not selectBestExcerpt alone, so
 * "recoverable" means what the rebuild means: an excerpt it would then discard
 * as junk is not recoverable, and filling it here would be wiped next rebuild.
 */
function recoverableQuote(data, showTitle, showStatus, exclusion, score) {
  // A file the rebuild leaves out (duplicate, wrong production, non-review) can never ship a quote,
  // so its excerpt is not "recoverable" however clean it looks (BRO-5798, Fiddler / Time Out London).
  if (exclusion && exclusion.show && !isIncludableForRebuild(data, exclusion.show, exclusion.filePath)) return null;
  // BRO-7505: finalizePullQuote applies the rebuild's pre-quote migrations itself; add no inline steps here.
  // BRO-10473: judge the quote against the score the row ships with, as the rebuild does.
  const q = finalizePullQuote(data, showTitle, showStatus, { score });
  return q ? decodeHtmlEntities(q) : null;
}

// BRO-6201: a file ingested, scored or rewritten after the rebuild's
// review-texts scan is lag the next rebuild fills, not the BRO-5798 wiring gap
// the live-data test exists to catch.
//
// BRO-7505: this used to be a hand-kept list of 5 stamp fields (scoredAt,
// textFetchedAt, firstSeenAt, addedAt, scoreRecoveredAt). Every writer that
// stamped a different field turned rebuild lag into a red live-data test and a
// new card: the walled-page meta collector (walledPageMetaAt, the 2026-11-24
// Little Mermaid / The Stage case) and the multi-show re-trim
// (multiShowSplitProcessed / rescoreFlaggedAt, the 2026-11-25 Meteor Shower /
// Theater Life case). So any full ISO datetime anywhere in the file counts. A
// date-only value (publishDate "2026-11-30") does not, and a stamp later than
// now is ignored. Keys that record a check, a retry schedule, an attempt or a
// rejection (walledPageMetaCheckedAt, fetchRetryAfter, llmPullQuoteRejectedAt)
// are not content changes: a poller re-stamping them every run would otherwise
// hold a real wiring gap exempt forever, and a retry deadline would turn into a
// "change" just by the clock passing it.
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const NON_CHANGE_KEY_RE = /checked|retry|attempt|rejected|asked|queued|after$|publi(?:sh|cation)date/i;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
// A stamp shortly BEFORE the scan is still lag. The gather job stamps a file, then pushes it 10+ minutes later, and a
// roundup merge can add an excerpt to that file after the scan without a new stamp (falsettos-off-west-end-2019 /
// times-uk, 2026-12-26: stamped 03:24, pushed 03:37, excerpt pushed 03:48, red until the 04:28 scan). A real wiring gap
// outlives this window, so it still turns red, 90 minutes later.
const PUSH_LAG_MS = 90 * 60 * 1000;

function latestFileStamp(data, nowMs) {
  let latest = -Infinity;
  const ceiling = nowMs + CLOCK_SKEW_MS;
  (function walk(v, key, depth) {
    if (depth > 6 || v == null) return;
    if (typeof v === 'string') {
      if (!ISO_DATETIME_RE.test(v) || NON_CHANGE_KEY_RE.test(key)) return;
      const t = Date.parse(v);
      if (Number.isFinite(t) && t <= ceiling && t > latest) latest = t;
      return;
    }
    if (typeof v !== 'object') return;
    if (Array.isArray(v)) for (const child of v) walk(child, key, depth + 1);
    else for (const [k, child] of Object.entries(v)) walk(child, k, depth + 1);
  })(data, '', 0);
  return latest;
}

/**
 * True when this review-texts file changed after (or up to PUSH_LAG_MS before)
 * the rebuild that produced reviews.json scanned review-texts
 * (`_meta.reviewTextsScannedAt`). A missing
 * or unparseable scan time returns false, so the check never goes quiet on a
 * reviews.json that lacks the stamp.
 */
function changedSinceRebuildScan(data, reviewTextsScannedAt, nowMs = Date.now()) {
  const scanned = Date.parse(reviewTextsScannedAt || '');
  if (!data || !Number.isFinite(scanned)) return false;
  return latestFileStamp(data, nowMs) > scanned - PUSH_LAG_MS;
}

function main() {
  const dryRun = process.argv.includes('--dry-run');
  const allScope = process.argv.includes('--all');

  const reviewsData = readJson(REVIEWS_FILE);
  const shows = readJson(SHOWS_FILE).shows || [];
  const outlets = readJson(OUTLET_REGISTRY_FILE).outlets || {};
  const titleById = new Map(shows.map(s => [s.id, s.title]));
  const statusById = new Map(shows.map(s => [s.id, s.status]));
  const showById = new Map(shows.map(s => [s.id, s]));

  const targets = allScope
    ? findAllMissingPullQuoteReviews(reviewsData.reviews)
    : findTargetReviews(reviewsData.reviews, outlets);
  console.log(`backfill-missing-pullquotes: ${targets.length} target review(s) missing pullQuote`);

  const textsByShow = new Map();
  function textsFor(showId) {
    if (!textsByShow.has(showId)) textsByShow.set(showId, loadShowTexts(showId, REVIEW_TEXTS_DIR));
    return textsByShow.get(showId);
  }

  let filled = 0;
  let noFile = 0;
  let noExcerpt = 0;
  const stillMissing = [];

  for (const target of targets) {
    const entry = fileForReview(textsFor(target.showId), target);
    if (!entry) {
      noFile++;
      stillMissing.push({ showId: target.showId, outletId: target.outletId, criticName: target.criticName, reason: 'no-source-file' });
      continue;
    }

    let excerpt;
    try {
      excerpt = recoverableQuote(entry.data, titleById.get(target.showId), statusById.get(target.showId), { show: showById.get(target.showId), filePath: path.join(REVIEW_TEXTS_DIR, target.showId, entry.file) }, target.assignedScore);
    } catch (e) {
      stillMissing.push({ showId: target.showId, outletId: target.outletId, criticName: target.criticName, reason: `error: ${e.message}` });
      continue;
    }

    if (!excerpt) {
      noExcerpt++;
      stillMissing.push({ showId: target.showId, outletId: target.outletId, criticName: target.criticName, reason: 'no-usable-excerpt' });
      continue;
    }

    console.log(`  [FILL] ${target.showId} / ${target.outletId} / ${target.criticName}: ${JSON.stringify(excerpt.slice(0, 100))}`);
    // Mutate the actual record in reviewsData.reviews (target IS that object —
    // findTargetReviews returns references from reviewsData.reviews, not copies).
    target.pullQuote = excerpt;
    filled++;
  }

  console.log(`\nfilled: ${filled}, no-source-file: ${noFile}, no-usable-excerpt: ${noExcerpt}`);
  if (stillMissing.length) {
    console.log(`\nStill missing (${stillMissing.length}) — needs a source excerpt added to review-texts:`);
    for (const m of stillMissing) console.log(`  ${m.showId} / ${m.outletId} / ${m.criticName} (${m.reason})`);
  }

  if (dryRun) {
    console.log('\n--dry-run: not writing reviews.json');
    return stillMissing.length ? 1 : 0;
  }

  if (filled === 0) {
    console.log('\nNothing to write.');
    return stillMissing.length ? 1 : 0;
  }

  // Atomic write, following symlinks (see rebuild-all-reviews.js) so a local
  // dev checkout with data/reviews.json symlinked into the private repo
  // writes through to the private repo's working tree, not the symlink itself.
  const realReviewsPath = fs.existsSync(REVIEWS_FILE) ? fs.realpathSync(REVIEWS_FILE) : REVIEWS_FILE;
  const tmpPath = realReviewsPath + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(reviewsData, null, 2));
  JSON.parse(fs.readFileSync(tmpPath, 'utf8')); // validate before rename
  fs.renameSync(tmpPath, realReviewsPath);
  console.log(`\nwrote ${realReviewsPath}`);

  return stillMissing.length ? 1 : 0;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = { findTargetReviews, findAllMissingPullQuoteReviews, recoverableQuote, changedSinceRebuildScan };
