'use strict';
/**
 * reprint-adoption.js (BRO-9183): a link search gave one outlet's review the link of a reprint. In 2014 the Chicago Tribune
 * ran its own critic's Broadway reviews and, on other pages, Variety's. When the old links died, the search settled on the
 * Variety reprints, so Chris Jones was shown with Marilyn Stasio's words and score on eight shows and Variety counted twice.
 * Nothing noticed: the outlet and the show are right, and only the quote the roundup took from his review says otherwise.
 *
 * Pure decisions over one show's records; scripts/settle-cross-outlet-bylines.js puts the old link back.
 */
const { sameCritic } = require('./printed-byline-conflict');
const { EXCERPT_FIELDS } = require('./excerpt-fields');
const { markRescoreFlagged } = require('./rescore-lifecycle');
const { sixWordRuns } = require('./same-text-across-outlets');

const SERP_METHOD = /^(google-serp|scrapingdog|wrongUrl-serp)/;
const MIN_QUOTE_RUNS = 9; // a quote of about 14 words; anything shorter proves nothing by being absent
const QUOTE_MAX = 0.1; // share of the quote found in the stored text
const TWIN_MIN = 0.6; // share of the stored text found in the other outlet's review
const REGULAR_MIN = 5; // reviews by this critic at this outlet, so the credit itself is beyond doubt

const share = (a, b) => { let n = 0; for (const r of a) if (b.has(r)) n++; return a.size ? n / a.size : 0; };

/** The critic the roundups credited: the settler may since have put the reprint's writer there. */
const credited = (d) => (/settle-cross-outlet/.test(d.criticEnrichedFrom || '') && d.crossOutletOriginalCritic) || d.criticName;

/** Count reviews per `<outletId>|<critic>`. @param {Iterable<{outletId, criticName}>} reviews */
function creditCounts(reviews) {
  const m = new Map();
  for (const r of reviews || []) { const k = `${r.outletId}|${String(r.criticName).toLowerCase()}`; m.set(k, (m.get(k) || 0) + 1); }
  return (outletId, critic) => m.get(`${outletId}|${String(critic).toLowerCase()}`) || 0;
}

/** How many records hold a link. @param {object[]} records  @returns {(url: string) => number} */
function linkHolders(records) {
  const { canonicalReviewUrl } = require('./review-url-clusters');
  const m = new Map();
  for (const d of records) if (d.url) { const k = canonicalReviewUrl(d.url); m.set(k, (m.get(k) || 0) + 1); }
  return (url) => m.get(canonicalReviewUrl(url)) || 0;
}

/**
 * @param {Array<[string, object]>} files every record of one show
 * @param {(outletId: string, critic: string) => number} count creditCounts
 * @param {(url: string) => number} holders linkHolders: a link another record holds is that record's review (the Daily News
 *   review of the 2012 Death of a Salesman sat behind the 2026 one)
 * @returns {Array<{file: string, critic: string, url: string, twin: string}>} `url` is the link to put back
 */
function findReprintAdoptions(files, count, holders = () => 0) {
  const { urlCanonicallyChanged } = require('./url-change-invariant');
  const out = [];
  for (const [file, d] of files) {
    if (!d || !SERP_METHOD.test(d.urlDiscoveryMethod || '') || !d.previousUrl || d.serpDowngradeVerifiedUrl === d.url) continue;
    if (d.criticNameManual || d._locked === true || d.wrongProduction || d.wrongShow) continue;
    if (String(d.fullText || '').length < 1200 || !urlCanonicallyChanged(d.url, d.previousUrl) || holders(d.previousUrl)) continue;
    const critic = credited(d);
    if (!critic || count(d.outletId, critic) < REGULAR_MIN) continue;
    const text = sixWordRuns(d.fullText);
    const quotes = EXCERPT_FIELDS.map((k) => sixWordRuns(d[k])).filter((q) => q.size >= MIN_QUOTE_RUNS);
    if (!quotes.length || quotes.some((q) => share(q, text) > QUOTE_MAX)) continue;
    // The quote is from this critic's review for someone else, so it does not show that this outlet ran one of theirs
    // (Almost Famous, 2022: the "Daily News" quote is in Joe Dziemianowicz's New York Theatre Guide review).
    if (files.some(([, o]) => o && o !== d && o.outletId !== d.outletId && o.criticName && sameCritic(o.criticName, critic)
      && quotes.some((q) => ['fullText', ...EXCERPT_FIELDS].some((k) => o[k] && share(q, sixWordRuns(o[k])) >= 0.5)))) continue;
    const twin = files.find(([, o]) => o && o !== d && o.outletId !== d.outletId && o.fullText && o.criticName && !sameCritic(o.criticName, critic)
      // The other writer belongs to the other outlet. Otherwise the page may be this outlet's own review by its usual critic.
      && count(o.outletId, o.criticName) > count(d.outletId, o.criticName) && count(d.outletId, critic) > count(d.outletId, o.criticName)
      && share(text, sixWordRuns(o.fullText)) >= TWIN_MIN);
    if (twin) out.push({ file, critic, url: d.previousUrl, twin: twin[0] });
  }
  return out;
}

/**
 * Other files of the show hidden as copies of the reprint's words. Once those words are gone they are nobody's copy: left
 * pointing, Variety's own Rocky would stay off the site. @returns {Array<[string, object]>} the records to write
 */
function freedCopies(files, file) {
  return files.filter(([n, o]) => o && n !== file && !(o.criticNameManual || o._locked === true) && (o.duplicateTextOf === file || o.duplicateOf === file)).map(([n, o]) => {
    const { duplicateTextOf, duplicateOf, duplicateReason, ...rest } = o;
    return [n, { ...rest, ...(duplicateOf && duplicateOf !== file ? { duplicateOf, duplicateReason } : {}), ...(duplicateTextOf && duplicateTextOf !== file ? { duplicateTextOf } : {}),
      duplicateClearReason: `reprint-undone: ${file} held a reprint and no longer does` }];
  });
}

/** Said about the reprint's page or read off it, and not cleared by a change of link: its quote would stand under the restored critic. */
const SETTLER_FIELDS = ['crossOutletOriginalCritic', 'crossOutletVerified', 'crossOutletVerifiedNote', 'crossOutletPageRead', 'criticEnrichedFrom'];
const REPRINT_FIELDS = [...SETTLER_FIELDS, 'llmPullQuote', 'wordCount', 'tierReason', 'archivePath', 'truncationSignals', 'pageRatingCheck',
  'crossOutletDuplicate', 'crossOutletPrimaryFile', 'crossOutletSimilarity', 'crossOutletMethod', 'crossOutletFlaggedAt'];

/** The fields written with the restored link. */
function undoStamp(d, hit, now = new Date().toISOString()) {
  const stamp = {
    ...Object.fromEntries(REPRINT_FIELDS.filter((k) => k in d).map((k) => [k, undefined])),
    criticName: hit.critic,
    urlDiscoveryMethod: 'serp-rejected-reprint',
    serpRejectedUrls: [...new Set([...(d.serpRejectedUrls || []), d.url])],
    urlRevertedAt: now,
    urlRevertReason: `reprint of ${hit.twin}`,
    needsRescore: true,
    rescoreReason: 'reprint-undone',
  };
  return markRescoreFlagged(stamp, now);
}

module.exports = { undoStamp, findReprintAdoptions, creditCounts, linkHolders, credited, freedCopies };
