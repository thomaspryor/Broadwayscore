'use strict';

const fs = require('fs');
const path = require('path');
const { isBlockedReviewUrl } = require('./domain-filters');
const { extractArticleTextFromUrl, extractPublishDate } = require('./article-extractor');
const { classifyContentTier, verifyFullTextContent } = require('./content-quality');
const { checkUrlContentMismatch } = require('./url-content-mismatch');
const { isArticleOutsideProductionWindow } = require('./date-guard');
const { createRunBudget } = require('./run-budget');
const { leaseSkipReason } = require('./opening-night-lane/lease-guard');
const { safeWriteReview } = require('./review-write-guard');
const { recoverScoreFromHtml, existingHasScoreSignal } = require('./ingest-html-score');
const { setExtractedScore } = require('./score-routing');
const { isPlaceholderByline } = require('./placeholder-byline');

function needsEmptyBodyRetry(review) {
  return !!review && (!review.fullText || (typeof review.fullText === 'string' && !review.fullText.trim()))
    && review.contentTier === 'stub' && typeof review.url === 'string' && !!review.url.trim()
    && !review.wrongProduction && !review.wrongShow && !review.isNonReview
    && !review.duplicateOf && !review.duplicateTextOf && !review.isRoundupArticle
    && !review._locked && !review.manualContentTier && review.textStatus !== 'garbage_cleared'
    && !review.rssIdentityRejected && !review.promoteSkippedReason
    && !isBlockedReviewUrl(review.url);
}

// Called at the promotion writer, before an empty stub leaves _pending.
function markEmptyBodyForRetry(review) {
  if (needsEmptyBodyRetry(review)) review.needsTextRetry = true;
  return review;
}

function recoveryPatch(review, result, show, now = new Date().toISOString()) {
  if (!show?.title || typeof result?.content !== 'string' || result.format === 'markdown') return null;
  const fullText = extractArticleTextFromUrl(result.content, review.url, review.criticName);
  if (!fullText || fullText.trim().length < 300) return null;
  // Same URL→content decision as collect-review-texts.js (BRO-7060).
  const match = checkUrlContentMismatch({
    result: { text: fullText, html: result.content }, showTitle: show.title, showId: show.id, url: review.url, outletId: review.outletId,
  });
  const verdict = verifyFullTextContent(fullText, show).verdict;
  if (!match.valid || ['probable_mismatch', 'confident_mismatch'].includes(verdict)) return null;
  const publishDate = extractPublishDate(result.content, review.url) || review.publishDate;
  if (publishDate && isArticleOutsideProductionWindow(show, publishDate)) return null;
  const tier = classifyContentTier({ ...review, fullText });
  if (!['complete', 'truncated'].includes(tier.contentTier)) return null;
  return {
    fullText,
    contentTier: tier.contentTier,
    contentTierReason: tier.tierReason,
    isFullReview: tier.contentTier === 'complete',
    wordCount: tier.wordCount,
    textStatus: 'success',
    fetchMethod: result.source,
    textFetchedAt: now,
    ...(publishDate && !review.publishDate ? { publishDate } : {}),
    ...publishedStarPatch(review, result.content, fullText, show),
  };
}

// The same page names the critic. An unnamed record ("Unknown", outlet
// placeholder) recovered here used to keep its placeholder until the
// 4x/day backfill-unknown-critics run re-fetched the page, so an opening-night
// TheaterMania review showed as "TheaterMania Staff" for hours (BRO-9035).
// Same reader and cast/creative veto as collect-review-texts' 1B-iii
// enrichment; never replaces a real name or a manual one. Called by the sweep
// only: recoveryPatch stays body-only because replay-pending-bylines judges the
// byline itself before rebuilding a pending stub from that patch.
function pageBylinePatch(review, html, fullText, show) {
  if (review.criticNameManual || review._locked) return {};
  if (!isPlaceholderByline(review.criticName || '', review.outlet || review.outletId)) return {};
  let name = null;
  try {
    const { readPageBylineForShow } = require('./page-byline-for-show');
    const excludeNames = [...(show.cast || []), ...(show.creativeTeam || [])].map(c => c && c.name).filter(Boolean);
    const outletId = review.outletId && review.outletId !== 'unknown' ? review.outletId : undefined;
    name = readPageBylineForShow({ html, text: fullText, url: review.url, outletId, excludeNames,
      publishDate: review.publishDate }).criticName;
  } catch { name = null; }
  if (!name || isPlaceholderByline(name, review.outlet || review.outletId)) return {};
  const { isNotACriticName } = require('./byline-extraction');
  if (isNotACriticName(name)) return {};
  // As 1B-iii does: a byline mismatch judged against "Unknown" is stale.
  return { criticName: name, criticEnrichedFrom: 'text-retry-html',
    misattributedFullText: undefined, extractedByline: undefined, expectedCritic: undefined };
}

// A record named by the patch moves from outlet--unknown.json to
// outlet--<critic>.json, as backfill-unknown-critics does. Taken target: keep
// the file where it is (the rebuild reads criticName, not the file name).
function renameForNamedCritic(filepath, record) {
  const { normalizeOutlet, normalizeCritic } = require('./review-normalization');
  const { safeRenameReview } = require('./review-write-guard');
  const next = path.join(path.dirname(filepath), `${normalizeOutlet(record.outletId || 'unknown')}--${normalizeCritic(record.criticName)}.json`);
  if (next === filepath) return filepath;
  if (fs.existsSync(next)) {
    console.log(`[text-retry] ${path.basename(next)} already exists; ${path.basename(filepath)} keeps its name (criticName is set)`);
    return filepath;
  }
  const r = safeRenameReview(filepath, next, { newData: record });
  return r && r.wrote ? next : filepath;
}

// The page this patch was built from also carries the critic's printed star
// (DM "Rating: Four out of five stars", a star widget). Read it here: nothing
// downstream re-reads the HTML, so a rating missed now leaves the review scored
// from prose alone, unanchored (BRO-6900: Murder in the Cathedral, Marmion 4/5
// scored 62). Same gates as a url ingest: outlet extractors only, never over an
// existing score or a deliberate clear.
const PUBLISHED_STAR_FIELDS = ['originalScore', 'originalScoreNormalized', 'originalScoreSource', 'scoreExtractedFrom'];

function publishedStarPatch(review, html, fullText, show) {
  if (existingHasScoreSignal(review) || review.originalScoreCleared === true) return {};
  const rec = recoverScoreFromHtml(html, fullText, review.outletId, show.title);
  if (!rec) return {};
  // Route on the record's own scoreSource (an aggregator-sourced file keeps a
  // rating in aggregatorStars), then hand back only the fields routing wrote.
  const routed = setExtractedScore({ scoreSource: review.scoreSource },
    { value: rec.originalScore, normalizedValue: rec.normalizedScore, source: rec.source });
  if (routed.field !== 'originalScore') return {};
  return {
    originalScore: rec.originalScore,
    ...(rec.normalizedScore != null ? { originalScoreNormalized: rec.normalizedScore } : {}),
    originalScoreSource: rec.source,
    scoreExtractedFrom: 'scraped-html',
  };
}

/** Bounded, cookie-aware via fetchPage, and safe to import without fetching. */
async function retryEmptyBodyReviews({ root, shows, showIds, dryRun = false, limit = 10,
  cooldownHours = 6, budget = createRunBudget(2), now = Date.now,
  fetchPage = (...args) => require('./scraper').fetchPage(...args),
  isLeased = leaseSkipReason, log = console.log } = {}) {
  if (!fs.existsSync(root)) throw new Error(`Review texts directory missing: ${root}`);
  const showById = new Map(shows.map(show => [show.id, show]));
  const ids = showIds || fs.readdirSync(root, { withFileTypes: true })
    .filter(dir => dir.isDirectory() && !dir.name.startsWith('.') && !dir.name.startsWith('_'))
    .map(dir => dir.name);
  const candidates = [];
  for (const id of ids) {
    if (!showById.has(id) || isLeased(id)) continue;
    const dir = path.join(root, id);
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir).filter(file => file.endsWith('.json'))) {
      const filepath = path.join(dir, file);
      let review;
      try { review = JSON.parse(fs.readFileSync(filepath, 'utf8')); }
      catch { log(`[text-retry] unreadable JSON: ${id}/${file}`); continue; }
      if (!needsEmptyBodyRetry(review)) continue;
      const lastAttempt = Date.parse(review.textRetryAttemptedAt) || 0;
      if (lastAttempt && now() - lastAttempt < cooldownHours * 3600000) continue;
      candidates.push({ id, file, filepath, review, lastAttempt });
    }
  }
  // Failed attempts go to the back so persistent paywalls cannot starve the backlog.
  candidates.sort((a, b) => a.lastAttempt - b.lastAttempt
    || Number(!!b.review.needsTextRetry) - Number(!!a.review.needsTextRetry)
    || a.filepath.localeCompare(b.filepath));
  const summary = { candidates: candidates.length, attempted: 0, recovered: 0, failed: 0, deferred: 0 };
  for (const candidate of candidates) {
    if (summary.attempted >= limit || budget.exceeded()) break;
    const { id, file, filepath } = candidate;
    // Another writer or the opening-night lane may have changed it during the scan.
    if (isLeased(id)) continue;
    let review = JSON.parse(fs.readFileSync(filepath, 'utf8'));
    if (!needsEmptyBodyRetry(review)) continue;
    summary.attempted++;
    if (dryRun) {
      log(`[text-retry] DRY: ${id}/${file}`);
      continue;
    }
    const attemptedAt = new Date(now()).toISOString();
    // Checkpoint before fetch, including failures interrupted by the workflow timeout.
    review = { ...review, needsTextRetry: true, textRetryAttemptedAt: attemptedAt };
    if (!safeWriteReview(filepath, review).wrote) {
      summary.failed++;
      continue;
    }
    review = JSON.parse(fs.readFileSync(filepath, 'utf8'));
    if (!needsEmptyBodyRetry(review)) continue;
    let patch = null;
    try {
      const result = await fetchPage(review.url);
      patch = recoveryPatch(review, result, showById.get(id), attemptedAt);
      if (patch) Object.assign(patch, pageBylinePatch(review, result.content, patch.fullText, showById.get(id)));
    } catch {
      // Do not log provider errors: they can contain credential-bearing request URLs.
    }
    // Re-read after the await; never overwrite a concurrent recovery or a new verdict.
    const current = JSON.parse(fs.readFileSync(filepath, 'utf8'));
    if (isLeased(id) || current.url !== review.url || !needsEmptyBodyRetry(current)) continue;
    if (patch) {
      // The star was gated on the record read before the fetch; a score or a
      // clear that landed meanwhile wins over the page's star.
      if (existingHasScoreSignal(current) || current.originalScoreCleared === true) {
        for (const k of PUBLISHED_STAR_FIELDS) delete patch[k];
      }
      // Likewise a name another writer gave the record meanwhile wins.
      if (patch.criticName && (current.criticNameManual || current._locked
        || !isPlaceholderByline(current.criticName || '', current.outlet || current.outletId))) {
        for (const k of ['criticName', 'criticEnrichedFrom', 'misattributedFullText', 'extractedByline', 'expectedCritic']) delete patch[k];
      }
      const recovered = { ...current, ...patch, needsTextRetry: false };
      for (const k of Object.keys(recovered)) if (recovered[k] === undefined) delete recovered[k];
      const result = safeWriteReview(filepath, recovered);
      if (result.wrote && !result.autoFlaggedWrongProduction) {
        summary.recovered++;
        let named = '';
        if (patch.criticName) {
          const moved = renameForNamedCritic(filepath, JSON.parse(fs.readFileSync(filepath, 'utf8')));
          named = `, critic ${patch.criticName}${moved !== filepath ? ` (now ${path.basename(moved)})` : ''}`;
        }
        log(`[text-retry] recovered ${id}/${file}: ${patch.fullText.length} chars, ${patch.contentTier}${named}`);
      } else {
        summary.failed++;
        log(`[text-retry] recovery refused by write guard: ${id}/${file}`);
      }
    } else {
      summary.failed++;
      log(`[text-retry] still empty or unusable: ${id}/${file}`);
    }
  }
  summary.deferred = candidates.length - summary.attempted;
  log(`[text-retry] ${JSON.stringify(summary)}`);
  return summary;
}

module.exports = { needsEmptyBodyRetry, markEmptyBodyForRetry, recoveryPatch, pageBylinePatch, retryEmptyBodyReviews };
