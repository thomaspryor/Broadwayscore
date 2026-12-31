'use strict';
/**
 * cross-outlet-byline.js (BRO-10359): decide what the review's own page says about a doubtful critic credit.
 *
 * audit-cross-outlet-attributions.js finds reviews credited to another outlet's critic (roundups mix names up). It only
 * reported them, so the "cross-outlet attribution drift" row waited for a session each time (8 mornings of 40). Replayed
 * on the 140 cases settled by hand in Aug 2026: where the page could be read, its printed name was the right answer in
 * all 8 corrections, and it contradicted 5 "verified" credits that had been checked by web search only.
 *
 * Pure decisions; IO in scripts/settle-cross-outlet-bylines.js.
 */
const { sameCritic } = require('./printed-byline-conflict');

const STAMP = 'crossOutletPageRead';
const RETRY_MS = 20 * 3_600_000;

/** A credit verified by hand or web search whose page nobody has read yet: worth one free read. */
function verifiedUnread(d) {
  return !!(d && d.crossOutletVerified === true && d.url && !d[STAMP] && !d.duplicateOf && d.criticName && d.criticName !== 'Unknown');
}

/** Does the page carry this review? By its stored text; with none stored, the page's text must name the show. */
function isThisReview(d, pageText, showTitle) {
  const { sharedWordShare } = require('./page-critic-mismatch');
  if (String(d.fullText || '').length >= 500) return sharedWordShare(pageText, d.fullText) >= 0.6;
  const flat = (s) => ` ${String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
  const title = flat(String(showTitle || '').split(/[:(]/)[0]);
  return title.trim().length > 1 && flat(pageText).includes(title);
}

/** Tried within the last 20 h: the next run must be another day's page, not the same failure again. */
function tooSoon(d, nowMs) {
  const at = d && d[STAMP] ? Date.parse(d[STAMP].at) : NaN;
  return Number.isFinite(at) && d[STAMP].url === d.url && nowMs - at < RETRY_MS;
}

/**
 * @param {object} d the review record
 * @param {string|null} pageName the person the page names as author, null when it was unreadable or names nobody
 * @param {boolean} suspect false for a credit that already counts as verified
 * @returns {'confirm'|'correct'|'retry'|'unname'|'keep'}
 *   unname: two separate days could not confirm a doubtful name. The review stays, without the name; the Unknown-critic
 *   backfill keeps looking for the real one.
 */
function decide(d, pageName, suspect) {
  if (pageName) return sameCritic(pageName, d.criticName) ? 'confirm' : 'correct';
  if (!suspect) return 'keep';
  const before = d[STAMP];
  return before && before.url === d.url && before.result === 'unconfirmed' ? 'unname' : 'retry';
}

const stamp = (d, result, now) => ({ ...d, [STAMP]: { at: now, result, url: d.url } });

/** The record after a decision that keeps its file name. */
function apply(d, decision, now = new Date().toISOString()) {
  if (decision === 'confirm') {
    return { ...stamp(d, 'confirmed', now), crossOutletVerified: true, crossOutletVerifiedNote: `BRO-10359: the review's own page names ${d.criticName}` };
  }
  return stamp(d, 'unconfirmed', now);
}

/** The record credited to the person its page names (applyPageByline then sets the name and moves the file). */
function corrected(d, pageName, now = new Date().toISOString()) {
  return {
    ...stamp(d, 'corrected', now),
    crossOutletOriginalCritic: d.crossOutletOriginalCritic || d.criticName,
    crossOutletVerified: true,
    crossOutletVerifiedNote: `BRO-10359: the review's own page names ${pageName}, not ${d.criticName}`,
  };
}

/** The record without its unconfirmed name. */
function unnamed(d, now = new Date().toISOString()) {
  return { ...stamp(d, 'unnamed', now), crossOutletOriginalCritic: d.crossOutletOriginalCritic || d.criticName, criticName: 'Unknown' };
}

/** The same outlet's file for the same article already credited to the person the page names: this one is its copy. */
function copyOf(d, pageName, siblings) {
  const { canonicalReviewUrl } = require('./review-url-clusters');
  const url = canonicalReviewUrl(d.url);
  const hit = (siblings || []).find(([, s]) => s && s !== d && s.outletId === d.outletId && s.url && canonicalReviewUrl(s.url) === url
    && !s.duplicateOf && !s.wrongProduction && !s.wrongShow && sameCritic(s.criticName, pageName));
  return hit ? hit[0] : null;
}

module.exports = { STAMP, RETRY_MS, verifiedUnread, isThisReview, tooSoon, decide, apply, corrected, unnamed, copyOf };
