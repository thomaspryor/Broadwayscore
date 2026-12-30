/**
 * Remove what a wrong-production Show Score page put on a show (BRO-5866).
 *
 * One routine for the three places that find such a page: the scraper (on
 * scrape), merge-show-score-shards.js (applying a shard's finding) and
 * purge-wrong-production-show-score.js (the corpus sweep). Pure: mutates only
 * the objects passed in; callers load and save the files.
 */
'use strict';

const { removeSourceWithTombstone } = require('./reconcile-audience-buzz');
const { calculateCombinedScore, getDesignation } = require('./audience-weighting');
const { canonicalUrlsOf } = require('./show-score-canonical');
const { recordProductionMismatch } = require('./show-score-url-map');
const { foldDiacritics } = require('./title-match');
const { normalizeCacheValue } = require('./cache-collision');
const { checkShowScoreProduction, checkPageProductionWindow, extractPageDates, isExcusedRejection } = require('./show-score-production-window');

/**
 * BRO-10153: this show was once mapped to another production's page, and the archive is
 * still that page rather than the one mapped now. It says nothing about the mapped page
 * (A Chorus Line 2006 lost its correct page to its old archive minutes after being mapped)
 * and none of its reviews are this show's. The archive header names the URL fetched and
 * the canonical the page served; Show Score serves London's page at some US URLs, so a
 * mapped show's archive has to prove it IS the mapped page.
 */
function isSupersededArchive(html, showId, url, mismatches) {
  if (!mismatches || !mismatches[showId]) return false;
  const wrong = [].concat(mismatches[showId]).map((u) => normalizeCacheValue(u));
  const mapped = url ? normalizeCacheValue(url) : null;
  if (mapped && wrong.includes(mapped)) return false;
  const header = String(html || '').slice(0, 1000).match(/^\s*(?:URL|Source):\s*(\S+)/m);
  const named = [header && header[1], ...canonicalUrlsOf(html)].filter(Boolean).map((u) => normalizeCacheValue(u));
  return mapped ? !named.includes(mapped) : named.some((u) => wrong.includes(u));
}

/**
 * Every mapped show whose Show Score page is another production's.
 * Evidence, in order: the extractor's recorded rejection for this URL
 * (show-score.json _meta.wrongProduction), the page's critic dates in
 * show-score.json, then (when the private archive is present) the dates in
 * the archived page.
 * @param {{urlMap: object, showScoreData?: object, showsById: object, readArchive?: (id: string) => string|null, mismatches?: object}} args
 * @returns {{showId: string, url: string, reason: string, evidence: string}[]}
 */
function findWrongProductionMappings({ urlMap, showScoreData, showsById, readArchive, mismatches }) {
  const hits = [];
  const recorded = (showScoreData && showScoreData._meta && showScoreData._meta.wrongProduction) || {};
  const entries = (showScoreData && showScoreData.shows) || {};
  for (const [showId, url] of Object.entries(urlMap || {})) {
    const show = showsById[showId];
    if (!show || !url) continue;
    const rec = recorded[showId];
    if (rec && rec.url && normalizeCacheValue(rec.url) === normalizeCacheValue(url)) {
      if (!isExcusedRejection(rec.reason, show, url)) hits.push({ showId, url, reason: rec.reason, evidence: 'extractor rejection' });
      continue;
    }
    const entry = isReplacedPageEntry(entries[showId], showId, url, mismatches) ? null : entries[showId];
    let dates = ((entry && entry.criticReviews) || []).map((r) => r.date).filter(Boolean);
    let evidence = 'show-score.json critic dates';
    let check = null;
    if (dates.length < 3 && readArchive) {
      const html = readArchive(showId);
      if (html && !isSupersededArchive(html, showId, url, mismatches)) { dates = extractPageDates(html); evidence = 'archived page dates'; check = checkPageProductionWindow(html, show, url); }
    }
    if (!check) check = checkShowScoreProduction(dates, show, url);
    if (!check.ok) hits.push({ showId, url, reason: check.reason, evidence });
  }
  // show-score.json entries with no mapping (an old mapping since dropped):
  // extract-show-score-reviews.js rebuilds them from the archive, so judge
  // them by the same dates.
  for (const [showId, entry] of Object.entries(entries)) {
    const show = showsById[showId];
    if (!show || (urlMap && urlMap[showId]) || !entry) continue;
    const url = entry.showScoreUrl || null;
    const dates = (entry.criticReviews || []).map((r) => r.date).filter(Boolean);
    const check = checkShowScoreProduction(dates, show, url);
    if (!check.ok) hits.push({ showId, url, reason: check.reason, evidence: 'unmapped show-score.json entry' });
  }
  return hits;
}

/**
 * @param {object} args
 * @param {string} args.showId
 * @param {string|null} args.url       the wrong page (null: an unmapped entry that kept no URL)
 * @param {object} [args.urlData]      show-score-urls.json
 * @param {object} [args.showScoreData] show-score.json
 * @param {object} [args.audienceBuzz] audience-buzz.json
 * @param {object} [args.show]         shows.json row (for the recompute)
 * @returns {{mappingRemoved: boolean, criticsRemoved: boolean, audienceRemoved: boolean, combinedScore?: number|null}}
 */
function removeWrongProductionShowScore({ showId, url, urlData, showScoreData, audienceBuzz, show, leftover = false }) {
  const out = { mappingRemoved: false, criticsRemoved: false, audienceRemoved: false };
  if (leftover) {
    // The mapping is right now; only the entry its replaced page left goes (findReplacedPageLeftovers).
    delete showScoreData.shows[showId];
    return { ...out, criticsRemoved: true };
  }
  const current = urlData && urlData.shows && urlData.shows[showId];
  // A different page mapped since (the right one, found later) keeps its data.
  const stillWrong = !current || normalizeCacheValue(current) === normalizeCacheValue(url);
  if (urlData) {
    recordProductionMismatch(urlData, showId, url);
    if (current && stillWrong) {
      delete urlData.shows[showId];
      out.mappingRemoved = true;
    }
  }
  if (!stillWrong) return out;

  if (showScoreData && showScoreData.shows && showScoreData.shows[showId]) {
    delete showScoreData.shows[showId];
    out.criticsRemoved = true;
  }

  const rec = audienceBuzz && audienceBuzz.shows && audienceBuzz.shows[showId];
  if (rec && rec.sources && rec.sources.showScore) {
    removeSourceWithTombstone(rec, 'showScore', `Show Score page ${url || '(unmapped)'} is another production's page (BRO-5866)`);
    const info = show ? { status: show.status, closingDate: show.closingDate, category: show.category, previewsStartDate: show.previewsStartDate, openingDate: show.openingDate, transferOf: show.transferOf } : undefined;
    const { score } = calculateCombinedScore(rec.sources, info);
    rec.combinedScore = score ?? null;
    rec.designation = score == null ? null : getDesignation(score);
    out.audienceRemoved = true;
    out.combinedScore = rec.combinedScore;
  }
  return out;
}

/**
 * BRO-10185: is this show-score.json entry one fetched from a recorded wrong page, while the show is
 * mapped to a different page now? Its critic dates say nothing about the mapped page: three 2014 dates
 * left from The Last Ship's Broadway page would unmap and block its right London one.
 */
function isReplacedPageEntry(entry, showId, url, mismatches) {
  const recorded = mismatches && mismatches[showId];
  if (!entry || !entry.showScoreUrl || !recorded || !url) return false;
  const wrong = [].concat(recorded).map((u) => normalizeCacheValue(u));
  return !wrong.includes(normalizeCacheValue(url)) && wrong.includes(normalizeCacheValue(entry.showScoreUrl));
}

/**
 * Entries isReplacedPageEntry finds, for removal. The audience rating is NOT touched: the re-read queue
 * (findUnsettledClosedRatings) and the weekly run replace it, and a delete here could undo a fresh read
 * landing at the same time.
 * @returns {{showId: string, url: string, reason: string, evidence: string, leftover: true}[]}
 */
function findReplacedPageLeftovers({ urlData, showScoreData }) {
  const { shows = {}, _productionMismatch: mismatches } = urlData || {};
  return Object.entries((showScoreData && showScoreData.shows) || {})
    .filter(([showId, entry]) => isReplacedPageEntry(entry, showId, shows[showId], mismatches))
    .map(([showId, entry]) => ({ showId, url: entry.showScoreUrl, reason: 'entry read from the page this mapping replaced', evidence: 'show-score.json URL', leftover: true }));
}

// A return engagement of the same production shares one Show Score page (Waitress 2016 and 2021).
const RETURN_ENGAGEMENT_MS = 3 * 365 * 24 * 60 * 60 * 1000;
// Small counts match by chance (82% from 100 and 83% from 105 can be two real pages).
const MIN_COPY_RATINGS = 100;

/**
 * BRO-10023: shows with no Show Score page of their own that display a same-title production's rating
 * (Cats in London 2026 showed Broadway 2016's 3,442 ratings). Nothing re-reads a show without a page,
 * so the copy stayed for good. Evidence: the numbers match a sibling that does have its own page. The
 * sibling is re-read and keeps growing, so the copy may trail it by up to a tenth.
 * @returns {{showId: string, url: null, reason: string, evidence: string}[]}
 */
function findCopiedSiblingRatings({ urlMap, audienceBuzz, showsById }) {
  const buzz = (audienceBuzz && audienceBuzz.shows) || {};
  const ratingOf = (id) => buzz[id] && buzz[id].sources && buzz[id].sources.showScore;
  const titleKey = (t) => foldDiacritics(String(t || '')).toLowerCase().replace(/[^a-z0-9]/g, '');
  const owners = new Map();
  for (const s of Object.values(showsById || {})) {
    const r = ratingOf(s.id);
    if (!r || !(urlMap || {})[s.id] || !titleKey(s.title)) continue;
    const k = titleKey(s.title);
    owners.set(k, [...(owners.get(k) || []), s]);
  }
  const start = (s) => Date.parse(s.openingDate || s.previewsStartDate);
  const returns = (a, b) => {
    if (a.category !== b.category) return false;
    const [first, second] = start(a) <= start(b) ? [a, b] : [b, a];
    // An unknown date is no proof of two productions: this list deletes ratings, so it needs proof.
    return !(start(second) - Date.parse(first.closingDate) >= RETURN_ENGAGEMENT_MS);
  };
  const hits = [];
  for (const s of Object.values(showsById || {})) {
    const mine = ratingOf(s.id);
    if (!mine || (urlMap || {})[s.id] || !(mine.reviewCount >= MIN_COPY_RATINGS)) continue;
    const owner = (owners.get(titleKey(s.title)) || []).find((o) => {
      const theirs = ratingOf(o.id);
      return Math.abs(theirs.score - mine.score) <= 2 && mine.reviewCount <= theirs.reviewCount
        && mine.reviewCount >= 0.9 * theirs.reviewCount && !returns(s, o);
    });
    if (owner) hits.push({ showId: s.id, url: null, reason: `shows ${owner.id}'s rating (${mine.score}% from ${mine.reviewCount}) and has no page of its own`, evidence: 'same numbers as sibling' });
  }
  return hits;
}

/**
 * Pure planner: [{showId, url, reason, evidence}] for the sweep's hits plus
 * every recorded mismatch whose show still has something to remove.
 */
function planWrongProductionPurge({ urlData, showScoreData, audienceBuzz, showsById, readArchive }) {
  const plan = findWrongProductionMappings({ urlMap: (urlData && urlData.shows) || {}, showScoreData, showsById, readArchive, mismatches: urlData && urlData._productionMismatch });
  const seen = new Set(plan.map((p) => p.showId));
  for (const [showId, recorded] of Object.entries((urlData && urlData._productionMismatch) || {})) {
    if (seen.has(showId)) continue;
    // A mapped show is the sweep's call above: a page that passes the date
    // check now (a remount reviewed since) keeps its data.
    if (urlData.shows && urlData.shows[showId]) continue;
    const urls = [].concat(recorded);
    const hasData = !!((showScoreData && showScoreData.shows && showScoreData.shows[showId])
      || (audienceBuzz && audienceBuzz.shows && audienceBuzz.shows[showId] && audienceBuzz.shows[showId].sources && audienceBuzz.shows[showId].sources.showScore));
    if (!hasData) continue;
    plan.push({ showId, url: urls[urls.length - 1], reason: 'recorded as another production\'s page', evidence: '_productionMismatch' });
    seen.add(showId);
  }
  for (const hit of findReplacedPageLeftovers({ urlData, showScoreData })) if (!seen.has(hit.showId)) { plan.push(hit); seen.add(hit.showId); }
  for (const hit of findCopiedSiblingRatings({ urlMap: urlData && urlData.shows, audienceBuzz, showsById })) if (!seen.has(hit.showId)) plan.push(hit);
  return plan.sort((a, b) => a.showId.localeCompare(b.showId));
}

function applyWrongProductionPurge(plan, { urlData, showScoreData, audienceBuzz, showsById }) {
  return plan.map((p) => ({ ...p, ...removeWrongProductionShowScore({ showId: p.showId, url: p.url, urlData, showScoreData, audienceBuzz, show: showsById[p.showId], leftover: p.leftover }) }));
}

/**
 * BRO-7655: unmap every page the extractor just rejected as another
 * production's (show-score.json _meta.wrongProduction[showId].url still equal
 * to the live mapping), and record it under _productionMismatch so no writer
 * maps it straight back.
 *
 * Before this, the extractor only RECORDED the finding in show-score.json and
 * left the mapping in show-score-urls.json. audit-show-score-urls.js --strict
 * then failed ("ANOTHER PRODUCTION'S PAGE") until someone ran
 * purge-wrong-production-show-score.js by hand, which is why the corpus-drift
 * card "one Show Score URL mapped to 2+ showIds" was filed 3 times in 30 days
 * (BRO-6434, BRO-6825, BRO-7610; miles-for-mary-off-broadway-2026 was the
 * live case on 2026-11-18). Only the public url map is touched: the extractor
 * already wrote no show-score.json entry for the page, and the private
 * audience-buzz.json is left to the purge script, which picks the show up
 * from _productionMismatch (planWrongProductionPurge).
 *
 * Pure: mutates only urlData.
 * @returns {{showId: string, url: string, reason: string}[]} the mappings removed
 */
function unmapRecordedWrongProduction({ urlData, showScoreData, showsById = {}, now = Date.now() }) {
  const recorded = (showScoreData && showScoreData._meta && showScoreData._meta.wrongProduction) || {};
  const healed = [];
  if (!urlData || !urlData.shows) return healed;
  for (const [showId, rec] of Object.entries(recorded)) {
    if (!rec || !rec.url) continue;
    const current = urlData.shows[showId];
    if (!current || normalizeCacheValue(current) !== normalizeCacheValue(rec.url)) continue;
    const show = showsById[showId];
    if (show && isExcusedRejection(rec.reason, show, current)) continue;
    recordProductionMismatch(urlData, showId, current, now);
    delete urlData.shows[showId];
    healed.push({ showId, url: current, reason: rec.reason || 'recorded as another production\'s page' });
  }
  return healed;
}

module.exports = { isSupersededArchive, findCopiedSiblingRatings, removeWrongProductionShowScore, findWrongProductionMappings, planWrongProductionPurge, applyWrongProductionPurge, unmapRecordedWrongProduction };
