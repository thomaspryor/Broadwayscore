'use strict';
/**
 * BRO-7204: memory of (show, URL) pairs proven wrong for that show.
 *
 * clear-wrong-show-blockers.js deletes junk wrongShow files weekly so they stop
 * holding the outlet+critic slot. The deletion also erased the only record that
 * the URL was wrong for that show, so the next aggregator sweep re-created the
 * same file, it was re-flagged, deleted again, and so on: 2,386 re-creations of
 * 2,271 files between 2026-03 and 2026-11 (Cabaret West End / Independent
 * "Romeo + Juliet" seven times), each new copy re-tripping the slug-mismatch
 * lifetime sweep and filing a fresh daily card.
 *
 * The cleaner now writes a tombstone row per deleted file BEFORE deleting, and
 * safeWriteReview refuses to CREATE a file whose (showId, url) is tombstoned and
 * whose url names another show (shouldRefuseTombstonedCreate). Existing files
 * are never touched by this guard.
 *
 * Storage: <review-texts>/_wrong-show-tombstones/<run>.jsonl, one file per run,
 * never appended to after it is written (the push action rebases with -X ours,
 * so a shared append file would drop rows; same reason as merge-tombstones.js).
 * .jsonl, not .json, so the ~50 review scanners that read every *.json under
 * review-texts never parse a ledger as a review.
 *
 * Row: {showId, url, file?, at, reason} adds a tombstone;
 *      {showId, url, at, op:'retract', reason} removes one (a wrongShow flag
 *      later proven a false positive). Later rows win.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const TOMBSTONE_DIRNAME = '_wrong-show-tombstones';
const DEFAULT_REVIEW_TEXTS_DIR = path.join(__dirname, '..', '..', 'data', 'review-texts');

// Tracking params only. The rest of the query is identity: old NYT reviews are
// all theater.nytimes.com/mem/theater/treview.html?res=<id>, LSA is story.asp?ID=<id>.
const TRACKING_PARAM_RE = /^(?:utm_.*|fbclid|gclid|mc_eid|mc_cid|ref|_r|triedredirect|smid|smtyp|cmpid|ito|itm_.*)$/i;

/** Pure: normalized URL identity (scheme, www, tracking params, hash, trailing slash, case dropped). */
function normalizeTombstoneUrl(url) {
  const s = String(url || '').trim().replace(/&amp;/g, '&');
  if (!s) return '';
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    let p = u.pathname;
    try { p = decodeURIComponent(p); } catch { /* keep raw */ }
    const params = [...u.searchParams.entries()].filter(([k]) => !TRACKING_PARAM_RE.test(k));
    params.sort(([a], [b]) => a.localeCompare(b));
    const q = params.length ? `?${params.map(([k, v]) => `${k}=${v}`).join('&')}` : '';
    return `${host}${p.replace(/\/+$/, '')}${q}`.toLowerCase();
  } catch {
    return s.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/#.*$/, '').replace(/\/+$/, '');
  }
}

function tombstoneKey(showId, url) {
  const u = normalizeTombstoneUrl(url);
  if (!showId || !u) return '';
  return `${showId}|${u}`;
}

/** Pure: fold rows (in file/line order) into the live key set. */
function buildTombstoneSet(rows) {
  const ordered = [...rows].sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
  const set = new Set();
  for (const r of ordered) {
    const k = r && tombstoneKey(r.showId, r.url);
    if (!k) continue;
    if (r.op === 'retract') set.delete(k); else set.add(k);
  }
  return set;
}

function parseJsonl(text) {
  const rows = [];
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try { rows.push(JSON.parse(t)); } catch { /* skip a torn line, keep the rest */ }
  }
  return rows;
}

/**
 * Read every ledger file. A sparse checkout (opening-night lane, press-night
 * probe) omits the directory from the working tree, but the blobs are in the
 * repo: fall back to git so the guard stays on there.
 */
function readTombstoneRows(reviewTextsDir = DEFAULT_REVIEW_TEXTS_DIR) {
  const dir = path.join(reviewTextsDir, TOMBSTONE_DIRNAME);
  let names = null;
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { names = null; }
  if (names) {
    const rows = [];
    for (const f of names.sort()) {
      try { rows.push(...parseJsonl(fs.readFileSync(path.join(dir, f), 'utf8'))); } catch { /* unreadable file: skip */ }
    }
    return rows;
  }
  try {
    const git = (args) => execFileSync('git', args, { cwd: reviewTextsDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 27 });
    // ls-tree prints cwd-relative paths; HEAD:./<path> resolves them the same way.
    const listed = git(['ls-tree', '--name-only', 'HEAD', `${TOMBSTONE_DIRNAME}/`]).split('\n').filter((f) => f.endsWith('.jsonl'));
    const rows = [];
    for (const f of listed.sort()) rows.push(...parseJsonl(git(['show', `HEAD:./${f}`])));
    return rows;
  } catch {
    return [];
  }
}

// Cached per root and re-read when the ledger dir changes (a new run file or a
// retraction pulled in by a long-lived poller bumps the dir mtime).
const _cache = new Map();
function _dirStamp(reviewTextsDir) {
  try { return String(fs.statSync(path.join(reviewTextsDir, TOMBSTONE_DIRNAME)).mtimeMs); } catch { return 'missing'; }
}
function loadTombstoneSet(reviewTextsDir = DEFAULT_REVIEW_TEXTS_DIR) {
  const key = path.resolve(reviewTextsDir);
  const stamp = _dirStamp(reviewTextsDir);
  const hit = _cache.get(key);
  if (hit && hit.stamp === stamp) return hit.set;
  const set = buildTombstoneSet(readTombstoneRows(reviewTextsDir));
  _cache.set(key, { stamp, set });
  return set;
}
function _resetTombstoneCacheForTest() { _cache.clear(); }

/**
 * Pure decision for safeWriteReview: refuse creating a review file when BOTH
 *   1. its (show, url) is tombstoned (the cleaner deleted it as wrongShow), and
 *   2. the url names a different show (namesOtherShow(): the canonical
 *      url-names-other-show.js matcher, the same rule the slug-mismatch sweep
 *      treats as contamination evidence).
 * A tombstone alone is not enough: replayed over the weekly cleaner's real
 * deletions, 22 of 966 deleted pairs (2.3%) came back as correct, published
 * reviews; with the url signal added, 0 of 14 did (after the url-names-other-show
 * diacritic fix, which removed 9 "La Bête"-style false hits).
 * Passes: an explicit wrongShow clear (review-guards wrongShowExplicitlyCleared:
 * manual clear or override, e.g. a verified joint review), or incoming text
 * that names this show (textNamesOwnShow), the corroboration the slug-mismatch
 * sweep also accepts. A wrong tombstone is undone with a {op:'retract'} row.
 * @param {() => ({showId:string,title:string}|null)} namesOtherShow lazily evaluated
 * @param {() => boolean} [textNamesOwnShow] lazily evaluated
 * @returns {{showId:string,title:string}|null} the other show, when refused
 */
function shouldRefuseTombstonedCreate({ fileExists, showId, data, tombstones, namesOtherShow, textNamesOwnShow }) {
  if (fileExists) return null;
  if (!showId || showId.startsWith('_') || showId.startsWith('.')) return null;
  if (!data || !data.url) return null;
  if (require('./review-guards').wrongShowExplicitlyCleared(data)) return null;
  if (!tombstones || !tombstones.has(tombstoneKey(showId, data.url))) return null;
  const other = typeof namesOtherShow === 'function' ? namesOtherShow() : null;
  if (!other) return null;
  if (typeof textNamesOwnShow === 'function' && textNamesOwnShow()) return null;
  return other;
}

/** Write one run's rows as a new ledger file. Returns the path, or null when rows is empty. */
function writeTombstoneRun(rows, { reviewTextsDir = DEFAULT_REVIEW_TEXTS_DIR, runLabel, now = new Date() } = {}) {
  const good = (rows || []).filter((r) => tombstoneKey(r.showId, r.url));
  if (good.length === 0) return null;
  const dir = path.join(reviewTextsDir, TOMBSTONE_DIRNAME);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const label = String(runLabel || process.env.GITHUB_RUN_ID || process.pid).replace(/[^A-Za-z0-9_-]/g, '');
  const file = path.join(dir, `${stamp}-${label}.jsonl`);
  fs.writeFileSync(file, good.map((r) => JSON.stringify({ at: now.toISOString(), ...r })).join('\n') + '\n');
  _cache.delete(path.resolve(reviewTextsDir));
  return file;
}

module.exports = {
  TOMBSTONE_DIRNAME,
  normalizeTombstoneUrl,
  tombstoneKey,
  buildTombstoneSet,
  parseJsonl,
  readTombstoneRows,
  loadTombstoneSet,
  shouldRefuseTombstonedCreate,
  writeTombstoneRun,
  _resetTombstoneCacheForTest,
};
