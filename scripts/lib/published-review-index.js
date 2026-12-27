'use strict';
/**
 * published-review-index.js (BRO-9329) — what the site actually publishes
 * (data/reviews.json), indexed per show, so the text-gap engine can tell a
 * review-text file that IS a published review (its missing text is a real gap)
 * from one whose review is already published under another file (a duplicate
 * stub, a byline spelling variant, a misattributed copy: nothing to recover).
 *
 * Matching follows the rebuild's within-show dedup (within-show-dedup.js):
 * outlet = normalizeOutlet, person = outlet + critic, url = canonicalizeUrlForDedup.
 *
 *   published   same outlet + same critic, and the urls do not contradict:
 *               this file is the published review (keep it open if incomplete)
 *   superseded  the review is on the site under another file:
 *                 same_critic_other_file    same outlet + critic, different url
 *                 same_url                  another published row has this url
 *                 unknown_beside_published  unnamed stub, outlet already published
 *                 critic_spelling_variant   same outlet, a near-identical byline
 *                 critic_under_other_outlet same show + same named critic at another outlet,
 *                                           and this file has no url of its own (a misfiled stub)
 *   absent      nothing on the site for it
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_REVIEWS_JSON = path.join(__dirname, '..', '..', 'data', 'reviews.json');

// "No score yet": the rebuild would publish it once it has text or a score.
// Only these off-site reviews may go to the owner's write-off batch.
const NO_SCORE_YET_RULES = new Set(['noTextOrScoreSignal', 'scoreStatusToBeCalculated']);

// Same test as the rebuild's dedup (within-show-dedup.isUnknownCritic): a missing name counts as unknown.
const isUnknown = (name) => /^(unknown|unnamed)?$/i.test(String(name || '').trim());
const personName = (name) => String(name || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z]/g, '');

function outletKey(id) {
  return require('./review-normalization').normalizeOutlet(String(id || '')).toLowerCase();
}

function urlKey(url) {
  if (!url) return null;
  try { return require('./review-guards').canonicalizeUrlForDedup(url) || null; } catch { return null; }
}

/**
 * @param {Array<object>} reviews reviews.json rows
 * @returns {{byShow: Map<string, Array<{outlet:string, person:string, unknown:boolean, criticName:string, url:string|null}>>}}
 */
function buildPublishedIndex(reviews) {
  const byShow = new Map();
  for (const r of Array.isArray(reviews) ? reviews : []) {
    if (!r || !r.showId) continue;
    if (!byShow.has(r.showId)) byShow.set(r.showId, []);
    byShow.get(r.showId).push({
      outlet: outletKey(r.outletId || r.outlet), person: personName(r.criticName), unknown: isUnknown(r.criticName),
      criticName: r.criticName || '', url: urlKey(r.url),
    });
  }
  return { byShow };
}

/** Index of data/reviews.json, or null when it cannot be read (callers then skip the superseded pass). */
function loadPublishedIndex(file = process.env.PUBLISHED_REVIEWS_JSON || DEFAULT_REVIEWS_JSON) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return buildPublishedIndex(Array.isArray(raw) ? raw : raw.reviews);
  } catch (e) {
    // Not silent: without the index the superseded pass and the owner-batch filter are off.
    process.stderr.write(`[published-review-index] ${file} unreadable (${e.code || e.message}); superseded-by-published pass and owner-batch filter OFF\n`);
    return null;
  }
}

/**
 * @param {{byShow: Map}} index
 * @param {string} showId
 * @param {object} review review-text record (outletId, criticName, url)
 * @param {{siblingUrls?:Set<string>}} [opts] canonical urls of the show's OTHER review-text files.
 *   same_critic_other_file needs the published url to belong to one of them: a url this file
 *   was just corrected to (URL_FIND) leaves reviews.json on the old one until the next rebuild.
 * @returns {{status:'published'|'superseded'|'absent', how:string|null}}
 */
function publishedStatus(index, showId, review, { siblingUrls = null } = {}) {
  const rows = (index && index.byShow.get(showId)) || [];
  if (!rows.length) return { status: 'absent', how: null };
  const outlet = outletKey(review.outletId || review.outlet);
  const unknown = isUnknown(review.criticName);
  const person = personName(review.criticName);
  const url = urlKey(review.url);
  const samePerson = rows.filter((e) => e.outlet === outlet && (unknown ? e.unknown : (!e.unknown && e.person === person)));
  // The file is the published row unless every same-person row carries a different url.
  if (samePerson.length) {
    if (!url || samePerson.some((e) => !e.url || e.url === url)) return { status: 'published', how: null };
    if (siblingUrls && samePerson.some((e) => siblingUrls.has(e.url))) return { status: 'superseded', how: 'same_critic_other_file' };
    return { status: 'published', how: null };
  }
  // Same url as a published row: that row is THIS file (the rebuild may blank or rename a byline such as
  // "Uncredited" or the outlet's own name) unless another file of the show holds the url too.
  if (url && rows.some((e) => e.url === url)) {
    return siblingUrls && siblingUrls.has(url) ? { status: 'superseded', how: 'same_url' } : { status: 'published', how: null };
  }
  if (unknown) {
    // The rebuild drops an unnamed stub only beside a NAMED critic at the outlet (within-show-dedup namedOutlets).
    return rows.some((e) => e.outlet === outlet && !e.unknown) ? { status: 'superseded', how: 'unknown_beside_published' } : { status: 'absent', how: null };
  }
  const { sameCritic } = require('./cloned-excerpt-guard');
  if (rows.some((e) => e.outlet === outlet && !e.unknown && sameCritic({ criticName: review.criticName }, { criticName: e.criticName }))) {
    return { status: 'superseded', how: 'critic_spelling_variant' };
  }
  // Exact byline only across outlets, and only for a file with no url of its own: a freelancer's
  // separate review at a second outlet has its own link (the rebuild keeps both; personKey includes the outlet).
  if (!url && person.length >= 6 && rows.some((e) => e.outlet !== outlet && !e.unknown && e.person === person)) {
    return { status: 'superseded', how: 'critic_under_other_outlet' };
  }
  return { status: 'absent', how: null };
}

/**
 * BRO-9329: why an off-site review must not go to the owner's yes/no batch, or
 * null when it may. Askable: on the site, or absent only for want of a score
 * (an includable file with no score signal, or a no-text/placeholder rule).
 * A row with no onSite field (an older plan) is askable.
 * @param {{onSite?:string, exclusionRule?:string|null, hasScore?:boolean}} row
 */
function ownerBatchSkipReason(row) {
  if (!row || row.onSite == null || row.onSite === 'published') return null;
  if (row.onSite === 'superseded') return 'off_site:superseded_by_published';
  const rule = row.exclusionRule == null ? null : row.exclusionRule;
  if (rule === null) return row.hasScore ? 'off_site:scored_but_unpublished' : null;
  if (NO_SCORE_YET_RULES.has(rule)) return null;
  return `off_site:${rule}`;
}

/**
 * The rebuild had an LLM (or human) score for this file and still did not publish
 * it, on a historic show it did publish other reviews for: it was dropped by a
 * rule the per-file predicate cannot see (cross-market guard, LLM-reasoning or
 * dedup passes; review-guards explainExclusion "Known limitations"). More text
 * would not change that. Recent shows are left open: a fresh score may simply be
 * waiting for the next rebuild. An aggregator star alone is not enough (the
 * rebuild can distrust it, and a full text then scores the review).
 */
function unpublishedDespiteScore(index, showId, review, { status, exclusionRule, recency, dateKnown }) {
  if (status !== 'absent' || exclusionRule !== null || recency !== 'historic' || dateKnown === false) return false;
  if (!index || !(index.byShow.get(showId) || []).length) return false;
  if (!review) return false;
  // An ensemble score (the rebuild blocks a single-model one, rebuild-helpers blockedSingleModel) or a human score.
  const ensembleScored = require('./clear-failure-flags').hasLlmScore(review) && !!review.ensembleData;
  return ensembleScored || typeof review.humanReviewScore === 'number';
}

/** The file carries a score the rebuild could publish (rebuild's getBestScore inputs, coarse). */
function hasScoreSignal(review) {
  return !!(review && (require('./clear-failure-flags').hasLlmScore(review) || review.originalScore != null || review.aggregatorStars
    || typeof review.humanReviewScore === 'number' || review.assignedScore != null));
}

module.exports = { buildPublishedIndex, loadPublishedIndex, publishedStatus, ownerBatchSkipReason, unpublishedDespiteScore, hasScoreSignal, NO_SCORE_YET_RULES };
