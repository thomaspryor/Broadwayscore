'use strict';
/**
 * BRO-8449 class fix: included reviews whose url path stages the show somewhere else.
 *
 * verifiedPlaceSignal (other-production-signal.js) only fires when the content verifier
 * said "another production". A review with NO verdict, or a verdict on an older copy of
 * the body, never reaches it, so a tour or regional review sat in the corpus unjudged
 * (15 on the card, 46 on 2026-11-28). This module finds every INCLUDED review whose url
 * names another place (census-other-place's matcher) and says whether anything has
 * judged it:
 *   unjudged     no verdict, or a verdict on an older body (stale)  -> re-verify queue
 *   contradicted a fresh verdict says "right production" but the url names another place
 *                (the BRO-8440 thestage--matt-barton case)          -> the three-model vote (BRO-9606), listed until it rules
 *   awaiting-vote the same, inside VOTE_HOURS of the verdict         -> not a finding yet
 *   settled      the vote or a person has ruled on this url + body, or the page declares that run -> done
 *   flagged      verdict says another production (the rebuild excludes it) -> not a leak
 *   acked        a reviewer judged it a transfer / same production  -> data/audit/url-place-judged.json
 *                (ack = { why, url }; an ack whose url differs from the file's is stale and ignored)
 *   held         the weekly drain ran the verifier but would not store its verdict (low-confidence
 *                "another production", BRO-9323): urlPlaceHeld marker bound to url + text hash -> needs a look
 * Pure selectors take the loaded reviews; the file readers only join review-text files.
 * Rows carry file paths, outlet ids and place names, never review text.
 */
const fs = require('fs');
const path = require('path');
const { urlStagedElsewhere } = require('./census-other-place');
const { showMarket } = require('./other-production-signal');
const { computeCvIsStale } = require('./review-guards');
const { venueQuestionSettled, inDeclaredRun } = require('./live-wrong-production-settlement');

const ACK_FILE = path.join(__dirname, '..', '..', 'data', 'audit', 'url-place-judged.json');

/**
 * An ack value is `{ why, url }` (BRO-8461: url = the article url that was judged) or, for legacy
 * entries, a bare reason string. Legacy acks carry no url, so they stay honoured (they were all
 * judged on the file that exists today; collectUrlPlaceHits cannot tell otherwise). New acks MUST
 * carry the url: a re-scrape that puts a different article under the same file then stops matching
 * and the row is unjudged again.
 * @returns {'none'|'acked'|'stale'}
 */
function ackStatus(acks, key, fileUrl) {
  if (!acks || !Object.prototype.hasOwnProperty.call(acks, key)) return 'none';
  const v = acks[key];
  const judgedUrl = v && typeof v === 'object' ? v.url : null;
  if (!judgedUrl) return 'acked'; // legacy, no url recorded
  return judgedUrl === fileUrl ? 'acked' : 'stale';
}

function loadAcks(file = ACK_FILE) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).judged || {}; } catch { return {}; }
}

/**
 * BRO-9323: a drain that holds a verdict (printed, not written) used to leave NO trace, so the row stayed
 * "unjudged" and the daily audit re-filed the card every time (3 cards in 30 days). The drain now stamps
 * `urlPlaceHeld = { url, contentHash, reason, at }` on the file. The marker only counts while the url and
 * the stored text still match what was judged; a re-scrape re-opens the row.
 */
const fullHash = (t) => require('crypto').createHash('sha256').update(String(t)).digest('hex');

function buildUrlPlaceHeld(d, reason, now = new Date()) {
  return {
    url: d.url || null,
    contentHash: d.fullText ? fullHash(d.fullText) : null, // whole body: content-verifier's contentHash covers only the first 2,500 chars
    reason: String(reason || '').slice(0, 300),
    at: now.toISOString(),
  };
}

/** Fails closed: a marker that cannot prove url AND text still match is not current. */
function urlPlaceHeldIsCurrent(d) {
  const h = d && d.urlPlaceHeld;
  if (!h || !h.url || h.url !== d.url) return false;
  if (!h.contentHash || !d.fullText) return false;
  return h.contentHash === fullHash(d.fullText);
}

/**
 * Only a verdict the drain refused to store because it says "another production" without enough
 * confidence is a durable hold. Rows already flagged, invalid or error-shaped verdicts retry next run.
 */
function shouldStampUrlPlaceHeld({ data, result }) {
  if (!data || !result) return false;
  if (data.wrongProduction === true || data.wrongShow === true || data.isNonReview === true) return false;
  return result.wrongProduction === true && !urlPlaceMayStoreExclusion(result);
}

/**
 * BRO-9323 root cause: reviews are ingested every day but the drain that judges them ran weekly, so every
 * new tour/regional review sat "unjudged" for up to 7 days and the daily audit filed a card for it (3 cards
 * in 30 days). The drain now also runs daily (reverify-cv-promoted-weekly.yml, url-place only), and a row
 * ingested less than GRACE_HOURS ago is `pending` (waiting for that drain), not `unjudged`.
 * The grace is measured from the freshest ingest stamp; a row with no stamp gets no grace.
 */
const GRACE_HOURS = 48;
// First-ingest stamps only: a re-fetch (textFetchedAt) must not give an old row a new grace window,
// and a row with neither stamp gets no grace at all (Codex review: a daily re-fetch would hide it forever).
const INGEST_STAMPS = ['addedAt', 'firstSeenAt'];
function ingestedAt(d) {
  const first = (keys) => {
    let best = null;
    for (const k of keys) {
      const t = Date.parse(d && d[k]);
      if (Number.isFinite(t) && (best === null || t < best)) best = t; // earliest = first ingest
    }
    return best;
  };
  return first(INGEST_STAMPS);
}
function withinGrace(d, now) {
  const t = ingestedAt(d);
  const n = now instanceof Date ? now.getTime() : Number(now);
  return t !== null && n - t >= 0 && n - t < GRACE_HOURS * 3600 * 1000;
}

// BRO-9606: a contradicted or held row goes to the vote in settle-live-wrong-production.js (every 6 h), so it is a
// finding only once the vote has had this long. Before that nothing answered these and each new one filed a card.
const VOTE_HOURS = 36;
function awaitingVote(stamp, now) {
  const age = (now instanceof Date ? now.getTime() : Number(now)) - Date.parse(stamp || '');
  return age >= 0 && age < VOTE_HOURS * 3600 * 1000;
}

/** The place to ask the three-model vote about (contradicted or held, no reviewer ack, no ruling yet), or null. */
function needsUrlPlaceVote(d, show, acks, key, now = new Date()) {
  const c = classifyUrlPlaceFile(d, show, now);
  if (!c || !['contradicted', 'held', 'awaiting-vote'].includes(c.state)) return null;
  return ackStatus(acks, key, d.url) === 'acked' ? null : c.place;
}

/**
 * State of one review-text file against its show, or null when its url names no other place.
 * @returns {{place:string, state:'unjudged'|'pending'|'held'|'contradicted'|'awaiting-vote'|'settled'|'flagged'}|null}
 */
function classifyUrlPlaceFile(d, show, now = new Date()) {
  if (!d || !show || !d.url) return null;
  const market = showMarket(show);
  if (!market) return null;
  const place = urlStagedElsewhere(d.url, show, market);
  if (!place) return null;
  // Already carries an exclusion flag: the rebuild drops it, nothing to judge or queue.
  if (d.wrongProduction === true || d.wrongShow === true || d.isNonReview === true) return { place, state: 'flagged' };
  if (venueQuestionSettled(d, now instanceof Date ? now.getTime() : Number(now)) || inDeclaredRun(d, show)) return { place, state: 'settled' };
  const cv = d.contentVerification;
  if (!cv || computeCvIsStale(d)) {
    if (urlPlaceHeldIsCurrent(d)) return { place, state: awaitingVote(d.urlPlaceHeld.at, now) ? 'awaiting-vote' : 'held' };
    return { place, state: withinGrace(d, now) ? 'pending' : 'unjudged' };
  }
  if (cv.wrongProduction === true) return { place, state: 'flagged' };
  return { place, state: awaitingVote(cv.verifiedAt, now) ? 'awaiting-vote' : 'contradicted' };
}

/**
 * Join included reviews (data/reviews.json rows) to their review-text files and classify.
 * @param {{reviews: Array<{showId:string,url?:string}>, shows: object[], reviewTextsDir: string, acks?: object}} o
 * @returns {Array<{showId:string,file:string,outletId:string|null,place:string,state:string,acked:boolean,ackStale:boolean}>}
 */
function collectUrlPlaceHits({ reviews, shows, reviewTextsDir, acks = {}, now = new Date() }) {
  const showById = new Map(shows.map((s) => [s.id, s]));
  const includedUrls = new Map();
  for (const r of reviews) {
    if (!r || !r.showId || !r.url) continue;
    if (!includedUrls.has(r.showId)) includedUrls.set(r.showId, new Set());
    includedUrls.get(r.showId).add(r.url);
  }
  const out = [];
  for (const [showId, urls] of includedUrls) {
    const show = showById.get(showId);
    if (!show || !showMarket(show)) continue;
    let files;
    try { files = fs.readdirSync(path.join(reviewTextsDir, showId)).filter((f) => f.endsWith('.json')).sort(); } catch { continue; }
    for (const file of files) {
      let d;
      try { d = JSON.parse(fs.readFileSync(path.join(reviewTextsDir, showId, file), 'utf8')); } catch { continue; }
      if (!d.url || !urls.has(d.url)) continue;
      const c = classifyUrlPlaceFile(d, show, now);
      if (!c) continue;
      const ack = ackStatus(acks, `${showId}/${file}`, d.url);
      out.push({ showId, file, outletId: d.outletId || null, place: c.place, state: c.state, acked: ack === 'acked', ackStale: ack === 'stale' });
    }
  }
  return out;
}

/** Hits still needing a verdict (the daily check's "unjudged" count). */
const unjudged = (hits) => hits.filter((h) => h.state === 'unjudged' && !h.acked);
/** Still open after the vote's normal hours: a fresh "right production" verdict that disagrees with the url place, or a verdict the drain held. */
const contradicted = (hits) => hits.filter((h) => (h.state === 'contradicted' || h.state === 'held') && !h.acked);

/** Findings in the shape reverify-stale-cv-promoted.js's --file mode takes. */
function selectUrlPlaceUnjudged(opts) {
  // pending rows (inside the audit's grace) are exactly what the daily drain must judge
  return collectUrlPlaceHits(opts).filter((h) => (h.state === 'unjudged' || h.state === 'pending') && !h.acked).map((h) => ({ showId: h.showId, file: h.file }));
}

/**
 * --url-place may store a verdict that newly excludes a live review only when the verifier says
 * "another production" at high confidence. The verdict's own isValid is false in that case, so it is
 * not part of the test (BRO-8449 did-it-work: requiring it blocked every real exclusion).
 */
function urlPlaceMayStoreExclusion(result) {
  return Boolean(result && result.wrongProduction === true && result.confidence === 'high' && !result.wrongArticle && !result.isFilmTv);
}

module.exports = { GRACE_HOURS, VOTE_HOURS, needsUrlPlaceVote, ingestedAt, withinGrace, shouldStampUrlPlaceHeld, buildUrlPlaceHeld, urlPlaceHeldIsCurrent, ackStatus, urlPlaceMayStoreExclusion, ACK_FILE, loadAcks, classifyUrlPlaceFile, collectUrlPlaceHits, unjudged, contradicted, selectUrlPlaceUnjudged };
