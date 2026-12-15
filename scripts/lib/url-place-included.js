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
 *                (the BRO-8440 thestage--matt-barton case)          -> listed, needs a look
 *   flagged      verdict says another production (the rebuild excludes it) -> not a leak
 *   acked        a reviewer judged it a transfer / same production  -> data/audit/url-place-judged.json
 *                (ack = { why, url }; an ack whose url differs from the file's is stale and ignored)
 *   held         the drain ran the verifier but would not store its verdict (low-confidence
 *                "another production", BRO-9323): urlPlaceHeld marker bound to url + text hash -> needs a look
 *   untextable   no verdict and too little stored text for the verifier to judge (BRO-8884) -> needs a look
 *   pending      no verdict yet, but ingested (or re-fetched) under URL_PLACE_GRACE_MS ago: the daily
 *                drain judges it, the alert waits (BRO-9323 root cause, see below)
 * Pure selectors take the loaded reviews; the file readers only join review-text files.
 * Rows carry file paths, outlet ids and place names, never review text.
 */
const fs = require('fs');
const path = require('path');
const { urlStagedElsewhere } = require('./census-other-place');
const { showMarket } = require('./other-production-signal');
const { computeCvIsStale } = require('./review-guards');

const ACK_FILE = path.join(__dirname, '..', '..', 'data', 'audit', 'url-place-judged.json');

/** reverify-stale-cv-promoted.js skips any file with less text than this ([NO TEXT]); the drain can never judge it. */
const URL_PLACE_MIN_TEXT = 200;

/**
 * BRO-9323 root cause: ingest paths (theatre-record, url-ingest, opening-night discovery) store text with no
 * content verdict, the drain ran weekly, and the audit alerts daily, so every new url-place ingest filed an
 * "unjudged" card days before the drain could see it (BRO-8553, BRO-8884, BRO-9277). The drain now also runs
 * daily (reverify-cv-promoted-weekly.yml, url-place only, before the 02:15 health check) and a row inside
 * this window since its first ingest/fetch stamp is "pending": queued for the drain, not alerted. A row
 * still unjudged after the window has survived at least one daily drain, so the alert is real.
 */
const URL_PLACE_GRACE_MS = 48 * 3600 * 1000;

/** EARLIEST ingest/fetch stamp on the file in ms (first observation; a re-fetch must not restart the window), or null (no stamp = no grace). */
function ingestedAtMs(d) {
  let best = null;
  for (const k of ['firstSeenAt', 'addedAt', 'textFetchedAt']) {
    const t = d && typeof d[k] === 'string' ? Date.parse(d[k]) : NaN;
    if (Number.isFinite(t) && (best === null || t < best)) best = t;
  }
  return best;
}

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
  if (urlPlaceMayStoreExclusion(result)) return false;
  if (result.wrongProduction === true) return true;
  // BRO-9323 cousin: a real LLM verdict held for another exclusion (not a review, wrong article, film/TV)
  // also left no trace and re-listed the row every drain. Heuristic fallbacks (LLM outage) still retry.
  const llm = typeof result.verifiedBy === 'string' && result.verifiedBy.startsWith('llm:');
  return llm && Boolean(!result.isValid || result.wrongArticle || result.isFilmTv);
}

/**
 * State of one review-text file against its show, or null when its url names no other place.
 * @param {number} [now] ms clock for the pending window (tests pin it)
 * @returns {{place:string, state:'unjudged'|'pending'|'untextable'|'held'|'contradicted'|'flagged'}|null}
 */
function classifyUrlPlaceFile(d, show, now = Date.now()) {
  if (!d || !show || !d.url) return null;
  const market = showMarket(show);
  if (!market) return null;
  const place = urlStagedElsewhere(d.url, show, market);
  if (!place) return null;
  // Already carries an exclusion flag: the rebuild drops it, nothing to judge or queue.
  if (d.wrongProduction === true || d.wrongShow === true || d.isNonReview === true) return { place, state: 'flagged' };
  const cv = d.contentVerification;
  if (!cv || computeCvIsStale(d)) {
    if (urlPlaceHeldIsCurrent(d)) return { place, state: 'held' };
    const at = ingestedAtMs(d);
    if (at !== null && now - at >= 0 && now - at < URL_PLACE_GRACE_MS) return { place, state: 'pending' };
    if (!d.fullText || String(d.fullText).length < URL_PLACE_MIN_TEXT) return { place, state: 'untextable' };
    return { place, state: 'unjudged' };
  }
  return { place, state: cv.wrongProduction === true ? 'flagged' : 'contradicted' };
}

/**
 * Join included reviews (data/reviews.json rows) to their review-text files and classify.
 * @param {{reviews: Array<{showId:string,url?:string}>, shows: object[], reviewTextsDir: string, acks?: object}} o
 * @returns {Array<{showId:string,file:string,outletId:string|null,place:string,state:string,acked:boolean,ackStale:boolean}>}
 */
function collectUrlPlaceHits({ reviews, shows, reviewTextsDir, acks = {}, now = Date.now() }) {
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

/** Hits still needing a verdict past the pending window (the daily check's "unjudged" count and card). */
const unjudged = (hits) => hits.filter((h) => h.state === 'unjudged' && !h.acked);
/** Newly ingested hits the drain has not had its daily chance at yet: queued, never alerted. */
const pending = (hits) => hits.filter((h) => h.state === 'pending' && !h.acked);
/** Needs a person: a fresh "right production" verdict against the url place, a verdict the drain held, or no text to judge. */
const NEEDS_A_LOOK = new Set(['contradicted', 'held', 'untextable']);
const contradicted = (hits) => hits.filter((h) => NEEDS_A_LOOK.has(h.state) && !h.acked);

/** The drain's queue (reverify --url-place): unjudged AND pending rows, in the shape --file mode takes. */
function selectUrlPlaceUnjudged(opts) {
  const hits = collectUrlPlaceHits(opts);
  return [...unjudged(hits), ...pending(hits)].map((h) => ({ showId: h.showId, file: h.file }));
}

/**
 * --url-place may store a verdict that newly excludes a live review only when the verifier says
 * "another production" at high confidence. The verdict's own isValid is false in that case, so it is
 * not part of the test (BRO-8449 did-it-work: requiring it blocked every real exclusion).
 */
function urlPlaceMayStoreExclusion(result) {
  return Boolean(result && result.wrongProduction === true && result.confidence === 'high' && !result.wrongArticle && !result.isFilmTv);
}

module.exports = { URL_PLACE_MIN_TEXT, URL_PLACE_GRACE_MS, ingestedAtMs, pending, shouldStampUrlPlaceHeld, buildUrlPlaceHeld, urlPlaceHeldIsCurrent, ackStatus, urlPlaceMayStoreExclusion, ACK_FILE, loadAcks, classifyUrlPlaceFile, collectUrlPlaceHits, unjudged, contradicted, selectUrlPlaceUnjudged };
