'use strict';

/**
 * Written audience reviews, one file per source and show, for the Audience
 * Take (BRO-9266). The text is copyrighted user content, so it lives only in
 * the PRIVATE core-data repo at audience-text/<source>/<showId>.json (repo
 * root, beside audience-history/). In CI that is
 * /tmp/core-data-checkout/audience-text, which
 * push-core-data commits with `git add -A` (the snapshot-audience-history.yml
 * pattern). One file per source keeps the four weekly writers off each
 * other's files, so push-core-data's rebase never has to pick a side.
 *
 * Stored per review: id, rating (0-100 or null), date, text, title, tags.
 * Never a username, member id or profile link (normalizeReview drops them).
 */

const fs = require('fs');
const path = require('path');

const SOURCES = ['show-score', 'theatr', 'mezzanine', 'broadway-com'];
const DEFAULT_CAP = 300;
const MIN_TEXT_CHARS = 3;
const CI_CHECKOUT = '/tmp/core-data-checkout';

/**
 * Where review text is written, or null to skip collection.
 * AUDIENCE_TEXT_DISABLED=1 turns it off; AUDIENCE_TEXT_DIR overrides; in CI
 * the private core-data checkout is used when it exists. Local runs without
 * either get null, so nothing lands in the public repo by accident.
 */
function resolveTextDir(env = process.env, exists = fs.existsSync) {
  if (env.AUDIENCE_TEXT_DISABLED === '1') return null;
  if (env.AUDIENCE_TEXT_DIR) return env.AUDIENCE_TEXT_DIR;
  if (exists(path.join(CI_CHECKOUT, '.git'))) return path.join(CI_CHECKOUT, 'audience-text');
  return null;
}

function cleanText(s) {
  if (typeof s !== 'string') return null;
  const t = s.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return t.length >= MIN_TEXT_CHARS ? t : null;
}

function toIsoDate(v) {
  if (!v) return null;
  if (typeof v === 'object' && v.iso) v = v.iso; // Parse Date objects
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function clampRating(n) {
  if (n == null || n === '') return null;
  const x = Number(n);
  if (!Number.isFinite(x)) return null;
  return Math.max(0, Math.min(100, Math.round(x)));
}

/** The one shape every source is stored in. Anything else is dropped. */
function normalizeReview({ id, rating = null, date = null, text = null, title = null, tags = null }) {
  if (id == null || id === '') return null;
  const body = cleanText(text);
  const head = cleanText(title);
  if (!body && !head) return null; // a rating with no words is no use to the Take
  const out = { id: String(id), rating: clampRating(rating), date: toIsoDate(date), text: body, title: head };
  const tagList = Array.isArray(tags) ? tags.map(t => cleanText(String(t))).filter(Boolean) : [];
  if (tagList.length) out.tags = tagList;
  return out;
}

/** Show Score /api/v2/trusted_reviews row. score is already 0-100. */
function normalizeShowScore(r) {
  if (!r) return null;
  const raw = r.adjectives;
  const tags = Array.isArray(raw) ? raw.map(a => (typeof a === 'string' ? a : a && a.name)).filter(Boolean)
    : typeof raw === 'string' && raw.trim() ? raw.split(',').map(a => a.trim()).filter(Boolean) : null;
  return normalizeReview({ id: r.id, rating: r.score, date: r.showtimeDate || r.createdAt, text: r.comment, tags });
}

/** Broadway.com JSON-LD Review. ratingValue is 0.5-5 stars. */
function normalizeBroadwayCom(r) {
  if (!r || r['@type'] !== 'Review') return null;
  const rawStars = r.reviewRating ? r.reviewRating.ratingValue : null;
  const stars = rawStars == null || rawStars === '' ? NaN : Number(rawStars);
  const best = (r.reviewRating && Number(r.reviewRating.bestRating)) || 5;
  const date = r.datePublished ? String(r.datePublished).replace(' ', 'T').replace(/(\.\d{3})\d*/, '$1') : null;
  // JSON-LD reviews carry no id; the publish timestamp plus title is unique per show.
  const id = r.datePublished ? `${r.datePublished}|${(r.name || '').slice(0, 40)}` : null;
  return normalizeReview({ id, rating: Number.isFinite(stars) ? (stars / best) * 100 : null, date, text: r.reviewBody, title: r.name });
}

/** Theatr /comments/query record. Comments carry no rating of their own. */
function normalizeTheatr(c) {
  if (!c || c.deleted || c.status !== 'active' || c.rootId) return null; // replies and removed comments are not reviews
  if (c.reported && c.state) return null;
  return normalizeReview({ id: c.id, rating: null, date: c.uploadedAt || c.createdAt, text: c.text });
}

/**
 * Mezzanine Parse row. The text field name is not confirmed yet (BRO-9266
 * probe), so the candidates are listed; a row marked private is skipped.
 */
const MEZZANINE_TEXT_FIELDS = ['review', 'reviewText', 'notes', 'note', 'text', 'comment', 'body'];
const MEZZANINE_RATING_FIELDS = ['rating', 'stars', 'starRating'];
const MEZZANINE_PRIVATE_FIELDS = ['isPrivate', 'private', 'hidden'];
function normalizeMezzanine(row) {
  if (!row) return null;
  if (MEZZANINE_PRIVATE_FIELDS.some(f => row[f] === true)) return null;
  if (row.isPublic === false) return null;
  const textField = MEZZANINE_TEXT_FIELDS.find(f => typeof row[f] === 'string' && row[f].trim());
  const ratingField = MEZZANINE_RATING_FIELDS.find(f => typeof row[f] === 'number' ? Number.isFinite(row[f]) : typeof row[f] === 'string' && row[f].trim() !== '' && Number.isFinite(Number(row[f])));
  const stars = ratingField ? Number(row[ratingField]) : null;
  return normalizeReview({ id: row.objectId, rating: stars == null ? null : (stars / 5) * 100, date: row.date || row.watchedAt || row.createdAt, text: textField ? row[textField] : null });
}

/** Every Review object in a page's JSON-LD blocks (Broadway.com lists the newest 10). */
function extractJsonLdReviews(html) {
  const out = [];
  const re = /<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html || '')) !== null) {
    let data;
    try { data = JSON.parse(m[1]); } catch { continue; }
    const items = Array.isArray(data) ? data : [data];
    for (const it of items) {
      if (it && Array.isArray(it.review)) out.push(...it.review);
      else if (it && it['@type'] === 'Review') out.push(it);
    }
  }
  return out;
}

/** Show Score's numeric show id from a show page (needed for its reviews API). */
function extractShowScoreId(html) {
  const m = /show-id=['"](\d+)['"]/.exec(html || '');
  return m ? Number(m[1]) : null;
}

const NORMALIZERS = { 'show-score': normalizeShowScore, 'broadway-com': normalizeBroadwayCom, theatr: normalizeTheatr, mezzanine: normalizeMezzanine };

/** Dedupe by id (incoming wins), newest first, keep `cap`. Paged sources skip ids already stored, so later edits or deletions on the source are not picked up. */
function mergeReviews(existing, incoming, cap = DEFAULT_CAP) {
  const byId = new Map();
  for (const r of existing || []) if (r && r.id) byId.set(r.id, r);
  for (const r of incoming || []) if (r && r.id) byId.set(r.id, r);
  return [...byId.values()]
    .sort((a, b) => (b.date || '').localeCompare(a.date || '') || a.id.localeCompare(b.id))
    .slice(0, cap);
}

function textFilePath(dir, source, showId) {
  if (!SOURCES.includes(source)) throw new Error(`unknown audience text source: ${source}`);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(showId)) throw new Error(`bad show id: ${showId}`);
  return path.join(dir, source, `${showId}.json`);
}

function readShowText(dir, source, showId) {
  if (!dir) return null;
  const p = textFilePath(dir, source, showId);
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

/**
 * Merge `incoming` (already normalized) into the stored file and write it.
 * meta: { sourceRef, totalOnSource, complete, resumePage }.
 * Returns { added, total }.
 */
function writeShowText(dir, source, showId, incoming, meta = {}, { cap = DEFAULT_CAP, now = new Date(), replace = false } = {}) {
  const p = textFilePath(dir, source, showId);
  // replace: the source page changed (e.g. a corrected production URL), so the old reviews are not this show's.
  const prev = replace ? null : readShowText(dir, source, showId);
  const before = new Set((prev && prev.reviews || []).map(r => r.id));
  const reviews = mergeReviews(prev && prev.reviews, incoming, cap);
  const added = reviews.filter(r => !before.has(r.id)).length;
  // A key given in meta wins even when null (null = cleared); a missing key keeps the stored value.
  const pick = (k) => (k in meta ? meta[k] : (prev ? prev[k] : null));
  const doc = {
    showId,
    source,
    sourceRef: pick('sourceRef') ?? null,
    totalOnSource: pick('totalOnSource') ?? null,
    complete: !!pick('complete'),
    resumePage: pick('resumePage') ?? null,
    fetchedAt: now.toISOString(),
    count: reviews.length,
    reviews,
  };
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 1) + '\n');
  fs.renameSync(tmp, p);
  return { added, total: reviews.length };
}

/**
 * Paged collection for sources that list newest first (Show Score, Theatr).
 * Walks page 1.. until a page holds an id we already have; then, if the
 * stored set is not complete, jumps to resumePage and keeps going toward the
 * cap. Stops at the deadline and records where to resume next run.
 *
 * fetchPage(n) -> { rows: normalized[], total?: number, more: boolean }
 *   `more` is false only when the source returned no rows at all (the end).
 *   A page whose rows all normalized away (rating-only reviews, replies) has
 *   more: true and rows: [], so it is neither the end nor counted toward the cap.
 * A page error after page 1 keeps what was collected (error is returned);
 * an error on page 1 is thrown, since nothing was learned.
 */
async function collectPaged({ fetchPage, knownIds, storedCount = 0, complete = false, resumePage = null, cap = DEFAULT_CAP, deadline = Infinity, maxPages = 200, now = Date.now }) {
  const got = [];
  const seen = new Set(knownIds || []);
  let total = null;
  let page = 1;
  let phase = 'new';
  let done = false;
  let pages = 0;
  let error = null;
  let lastSig = null;
  while (pages < maxPages) {
    if (now() > deadline) break;
    let res;
    try {
      res = await fetchPage(page);
    } catch (e) {
      if (pages === 0) throw e;
      error = e;
      break;
    }
    pages++;
    const rows = (res && res.rows) || [];
    const more = res && res.more !== undefined ? !!res.more : rows.length > 0;
    if (res && res.total != null) total = res.total;
    if (!more) { done = true; break; }
    // A source that ignores the page number returns the same rows forever.
    const sig = rows.map(r => r.id).join(',');
    if (rows.length && sig === lastSig) { done = true; break; }
    lastSig = sig;
    const fresh = rows.filter(r => r && !seen.has(r.id));
    for (const r of fresh) { seen.add(r.id); got.push(r); }
    // A full set of new rows (or a backfill that reached the cap) ends the run.
    if (got.length >= cap || (phase === 'backfill' && storedCount + got.length >= cap)) { done = true; break; }
    if (phase === 'new' && fresh.length < rows.length) {
      if (complete) { done = true; break; }
      phase = 'backfill';
      page = resumePage && resumePage > page ? resumePage : page + 1;
      continue;
    }
    page++;
  }
  // Mid-"new" stops (deadline/error) restart at page 1 next run anyway; keep the old backfill point.
  const firstWalk = !(knownIds || []).length;
  const nextResume = done ? null : (phase === 'backfill' || firstWalk) ? page : resumePage;
  return { rows: got, total, complete: done || complete, resumePage: nextResume, pages, error };
}

module.exports = {
  SOURCES,
  DEFAULT_CAP,
  NORMALIZERS,
  resolveTextDir,
  normalizeReview,
  normalizeShowScore,
  normalizeBroadwayCom,
  normalizeTheatr,
  normalizeMezzanine,
  extractJsonLdReviews,
  extractShowScoreId,
  mergeReviews,
  textFilePath,
  readShowText,
  writeShowText,
  collectPaged,
};
