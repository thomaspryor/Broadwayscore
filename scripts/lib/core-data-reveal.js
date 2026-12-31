'use strict';
/**
 * core-data-reveal.js (BRO-10386): does the PRIVATE review data waiting to ship hold a new review reveal?
 *
 * deploy-reveal.js reads only the public commit range. Reviews reach the site through reviews.json in the private
 * core-data repo, and some opening-night jobs push that file with no public commit at all (Opening Night Express, the
 * broadcast job) or push the two apart. Those reveals read as "no-visible-change" or "code". They reached the site
 * early only by riding a code landing, because pending core data switched the code floor off. The same exemption let
 * every code landing build at once: 75 to 92 production deploys a day against a limit of 60.
 *
 * This asks the data itself, so the code floor can hold a landing without ever holding a review.
 * Policy as in deploy-reveal.js: Broadway only (BRO-8281), a show in its opening window with any review added,
 * removed or re-scored, or any show getting its FIRST reviews.
 */
const { DEFAULT_REVEAL_CATEGORIES } = require('./non-broadway-shows.js');

const DATA_REPO = 'thomaspryor/broadway-scorecard-data';
const SITE_REPO = 'thomaspryor/Broadwayscore';
const STATUS_FILE = 'public/opening-night-status.json';
const FETCH_TIMEOUT_MS = 60000;
// Stricter than non-broadway-shows.js NON_BROADWAY_ID_RE: reviews.json has no category to cross-check, so the market segment must
// sit at the end of the id or right before its year (london-assurance-1974 is Broadway). A miss only ships early.
const NON_BROADWAY_ID_END_RE = /-(off-broadway|west-end|off-west-end|regional|uk-tour|us-tour|tour)(-\d{4}(-|$)|$)/;

/** Pure: reviews.json text -> Map(showId -> Map(review key -> score)). Throws on an unknown shape. */
function reviewsByShow(text, { revealCategories = DEFAULT_REVEAL_CATEGORIES } = {}) {
  const doc = JSON.parse(text);
  const rows = Array.isArray(doc) ? doc : doc && doc.reviews;
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('reviews.json has no reviews');
  const out = new Map();
  for (const r of rows) {
    if (!r || !r.showId) continue;
    if (revealCategories && NON_BROADWAY_ID_END_RE.test(r.showId)) continue;
    if (!out.has(r.showId)) out.set(r.showId, new Map());
    out.get(r.showId).set(String(r.url || `${r.outletId || ''}|${r.criticName || ''}`), r.assignedScore ?? null);
  }
  return out;
}

const sameReviews = (a, b) => a.size === b.size && [...a].every(([k, v]) => b.has(k) && b.get(k) === v);

/**
 * Pure. openingIds null = the opening window is unknown, so any change counts (as in deploy-reveal.js).
 * @returns {{reveal: boolean, reason: string, showId: string|null}}
 */
function classifyCoreReveal(before, after, openingIds) {
  const opening = openingIds ? new Set(openingIds) : null;
  const none = new Map();
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const b = before.get(id) || none;
    const a = after.get(id) || none;
    if (b.size === 0 && a.size > 0) return { reveal: true, reason: 'core-first-reviews', showId: id };
    if ((!opening || opening.has(id)) && !sameReviews(b, a)) return { reveal: true, reason: 'core-reviews-changed', showId: id };
  }
  return { reveal: false, reason: 'core-no-visible-change', showId: null };
}

async function fetchRaw(url, token, fetchImpl) {
  const res = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github.raw+json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  // GitHub refuses blobs over 100 MB (reviews.json was 62 MB on 2026-12-31): past that every answer is "unknown".
  if (!res.ok) throw new Error(`GitHub API ${res.status} for ${url.split('/').slice(-3, -1).join('/')} (blobs over 100 MB are refused)`);
  return res.text();
}

/**
 * reveal: true | false | null (unknown: the caller must behave as if pending data may matter).
 * Never throws. Equal blobs are a proven "no reveal" with no download.
 */
async function coreReviewReveal({ baseSha, nowSha, headSha, token, revealCategories = DEFAULT_REVEAL_CATEGORIES, openingIdsFrom, refEpochSec = Date.now() / 1000, fetchImpl = fetch }) {
  if (!baseSha || !nowSha) return { reveal: null, reason: 'core-blob-unknown', showId: null };
  if (baseSha === nowSha) return { reveal: false, reason: 'core-reviews-same', showId: null };
  if (!token) return { reveal: null, reason: 'core-no-token', showId: null };
  try {
    const blob = (sha) => fetchRaw(`https://api.github.com/repos/${DATA_REPO}/git/blobs/${sha}`, token, fetchImpl);
    const [before, after, status] = await Promise.all([
      blob(baseSha), blob(nowSha),
      fetchRaw(`https://api.github.com/repos/${SITE_REPO}/contents/${STATUS_FILE}?ref=${headSha || 'main'}`, token, fetchImpl).catch(() => null),
    ]);
    return classifyCoreReveal(reviewsByShow(before, { revealCategories }), reviewsByShow(after, { revealCategories }), openingIdsFrom(status, { refEpochSec }));
  } catch (e) {
    console.log(`::warning::[content-gate] review reveal check failed (${String(e.message).split('\n')[0]}); pending reviews treated as unknown`);
    return { reveal: null, reason: 'core-check-failed', showId: null };
  }
}

module.exports = { reviewsByShow, classifyCoreReveal, coreReviewReveal, NON_BROADWAY_ID_END_RE };
