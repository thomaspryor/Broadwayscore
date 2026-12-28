'use strict';
/**
 * BRO-9345: which sibling-title misroutes may be moved with no person looking.
 *
 * classifyMarketRouting runs when a review is written. Two things make its answer change later: a plan adds an
 * earlier or later run of the same title (403 London runs were queued on 2026-12-24, about 200 more on 12-27), and the
 * collector learns a publish date for a review that was filed undated. Nothing looked again, so
 * audit-sibling-title-misroute.js alarmed after every batch and a person moved the files by hand.
 *
 * The router's date votes can be wrong, so a "reroute" is only acted on with proof that does not depend on which
 * opening is nearer. Everything else stays in the audit for a person or a session.
 */
const { parseDate, DAY } = require('./orphan-production-clusters');
const { venuePhrases } = require('./market-routing');
const { EXCERPT_FIELDS } = require('./excerpt-fields');
const { foldDiacritics } = require('./title-match');
const { laneBypasses } = require('./opening-night-lane/trust-model');
const { isFallbackPublishDate } = require('./fallback-date-source');
const { shouldSkipWrongProductionAudit } = require('./review-guards');

const BEFORE_FIRST_NIGHT_DAYS = 3;
const AFTER_CLOSE_DAYS = 45; // the slack listed-rehome.js and the orphan definition use
const HOST_BEFORE_DAYS = 14;

const start = (s) => parseDate(s.previewsStartDate || s.openingDate);

const slug = (t) => `-${foldDiacritics(String(t || '')).toLowerCase().replace(/[‘’′']/g, '').replace(/[^a-z0-9]+/g, '-')}-`;
const names = (text, show) => venuePhrases(show.venue).some((p) => text.includes(`-${p}-`));

/**
 * What the review's own text allows. Text naming this run's house is left for a person: it may be a late review of
 * this run, or a transfer review recalling it. When the URL's house is the whole proof, any text we hold, even an
 * excerpt, must name the target's house too; a file with no text yet has nothing to contradict the URL.
 */
function textAllows(review, host, target, { needsTargetHouse }) {
  const held = [review.fullText, review.excerpt, ...EXCERPT_FIELDS.map((f) => review[f])].filter(Boolean).join(' ');
  const text = slug(held);
  if (names(text, host)) return false;
  return !needsTargetHouse || !held.trim() || names(text, target);
}

/**
 * @param {{type:string, reason:string}} hit  one audit-sibling-title-misroute.js --json hit
 * @returns {'venue-in-url'|'outside-host-run'|null} the proof, or null to leave it for a person
 */
function healProof(hit, review, host, target) {
  if (!hit || hit.type !== 'reroute' || !review || !host || !target) return null;
  if (review._locked || review.duplicateOf || review.isRoundupArticle || review.isCombinedReview) return null;
  if (laneBypasses(review, 'wrongProduction')) return null; // an aggregator placed it on this page on opening night
  if (shouldSkipWrongProductionAudit(review)) return null; // a person cleared or overrode this one
  const ms = trustedDate(review);
  if (/^sibling-venue-in-url:/.test(hit.reason || '')) {
    return textAllows(review, host, target, { needsTargetHouse: true }) ? 'venue-in-url' : null;
  }
  const hostStart = start(host);
  const hostEnd = parseDate(host.closingDate);
  const targetStart = start(target);
  const targetEnd = parseDate(target.closingDate);
  if (!ms || !hostStart || !targetStart || !targetEnd) return null;
  const outsideHost = ms < hostStart - HOST_BEFORE_DAYS * DAY || (hostEnd && ms > hostEnd + AFTER_CLOSE_DAYS * DAY);
  const insideTarget = ms >= targetStart - BEFORE_FIRST_NIGHT_DAYS * DAY && ms <= targetEnd + AFTER_CLOSE_DAYS * DAY;
  return outsideHost && insideTarget && textAllows(review, host, target, { needsTargetHouse: false }) ? 'outside-host-run' : null;
}

/** The stored publish date, or null when it was read off the URL or stands in for a missing one (a listing or capture date). */
function trustedDate(review) {
  return /url/i.test(String(review.dateSource || '')) || isFallbackPublishDate(review) ? null : parseDate(review.publishDate);
}

/** A review with no date to trust whose URL names a house that staged the title more than once: the URL cannot say which run. */
function houseHadAnotherRun(review, target, shows) {
  if (trustedDate(review)) return false;
  const house = new Set(venuePhrases(target.venue));
  return shows.some((s) => s.id !== target.id && slug(s.title) === slug(target.title) && venuePhrases(s.venue).some((p) => house.has(p)));
}

module.exports = { healProof, houseHadAnotherRun };
