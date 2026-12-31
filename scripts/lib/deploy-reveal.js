'use strict';
/**
 * deploy-reveal.js (BRO-8236): does a commit range contain an opening-night
 * "reveal", i.e. something a visitor would see that must ship right now?
 *
 * Urgent deploy triggers (opening-night poller, rebuild-fast) used to ship on
 * every HEAD move, ~200 prod deploys/day, because every rebuild rewrites
 * public/data/shows/*.json with sub-integer score drift and quote churn. The
 * deploy gate now asks this module first: a reveal keeps "ship now"; anything
 * else is judged as a routine trigger (45-min min interval + deferred retry,
 * 3h backstop).
 *
 * A reveal is any of:
 *   - a CODE_PATHS change (site code), or a changed NYT Critic's Picks list
 *     (data/nyt-critics-picks.json `urls`; its _meta timestamp churns every run)
 *   - for a show in its opening window (public/opening-night-status.json
 *     `shows` + `upcoming`, either side of the range), a
 *     public/data/shows/<id>.json whose review projection changed: displayed
 *     (rounded) critic score, review count, bucket counts, or the set of reviews
 *     (keyed by URL) with their score and verdict. Quote text, sub-integer score
 *     drift and a regenerated critics' take summary (cn) are ignored: they ride
 *     the routine deploy (replay: 20 of 76 opening-window ranges in 48h were
 *     cn-text-only). An added or deleted file that has
 *     reviews counts.
 *
 * Catalog-wide score churn on shows outside the opening window is routine: the
 * owner allows other pages to lag up to the 3h backstop.
 *
 * Every uncertainty fails OPEN (reveal = true): unknown baseline, git errors,
 * unparsable JSON, a missing/unreadable opening-night status file (then every
 * show counts as opening), or more than MAX_SHOW_FILES changed show files (a full
 * regeneration is not worth reading file by file).
 */
const { spawnSync } = require('child_process');

const SHOW_DIR = 'public/data/shows/';
const NYT_PICKS = 'data/nyt-critics-picks.json';
const REVEAL_DATA_FILES = [NYT_PICKS];
const STATUS_FILE = 'public/opening-night-status.json';
const MAX_SHOW_FILES = 600;
// Hard cap on all changed show files read for the first-reviews check (the
// whole catalog is ~5000 files; a single cat-file batch reads it in seconds).
const MAX_ANY_SHOW_FILES = 8000;
// A status file older than this (vs the head commit) no longer describes the
// opening window: treat the window as unknown (fail open).
const STATUS_MAX_AGE_SEC = 26 * 3600;
const GIT_TIMEOUT_MS = 30000;

/** Pure: the visitor-visible review state of one public show JSON (string, comparable). */
function reviewProjection(json) {
  if (!json || typeof json !== 'object') return null;
  if (json.rv != null && !Array.isArray(json.rv)) return null; // unknown shape
  const rv = Array.isArray(json.rv) ? json.rv : [];
  const reviews = rv
    .map((r) => [String(r.u || `${r.o || ''}|${r.cn || ''}`), r.s ?? null, r.v ?? null])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return JSON.stringify({
    cs: typeof json.cs === 'number' ? Math.round(json.cs) : null,
    rc: json.rc ?? null,
    bd: json.bd ?? null,
    rv: reviews,
  });
}

/**
 * Pure: show ids in the opening window from opening-night-status.json text, or
 * null when unknown (unreadable, empty, or older than STATUS_MAX_AGE_SEC before
 * `refEpochSec`, when given). Null makes every show count (fail open).
 */
function openingIdsFrom(statusText, { refEpochSec = null, maxAgeSec = STATUS_MAX_AGE_SEC } = {}) {
  if (statusText == null) return null;
  try {
    const j = JSON.parse(statusText);
    if (!Array.isArray(j.shows)) return null;
    if (refEpochSec != null) {
      const gen = Date.parse(j.generatedAt) / 1000;
      if (!Number.isFinite(gen) || refEpochSec - gen > maxAgeSec) return null;
    }
    const ids = [...j.shows, ...(Array.isArray(j.upcoming) ? j.upcoming : [])].map((s) => s && s.id).filter(Boolean);
    return ids.length ? ids : null;
  } catch {
    return null;
  }
}

function hasReviews(json) {
  return !!json && Array.isArray(json.rv) && json.rv.length > 0;
}

const showIdOf = (f) => f.slice(SHOW_DIR.length, -'.json'.length);
// BRO-8261: only public/data/shows/<id>.json is a show file. Show ids have no
// dot, so this skips siblings such as <id>.social.json (no reviews, but they
// counted toward the show-file caps) and anything in a subfolder.
const SHOW_FILE_RE = /^public\/data\/shows\/[^/.]+\.json$/;
const isShowFile = (f) => SHOW_FILE_RE.test(f);

/** Pure: NYT picks changed in a visible way (the url list), fail open on bad JSON. */
function nytPicksChanged(pair) {
  if (!pair) return true;
  try {
    const urls = (t) => (t == null ? null : JSON.stringify(JSON.parse(t).urls ?? null));
    return urls(pair.before) !== urls(pair.after);
  } catch {
    return true;
  }
}

// BRO-8281: owner rule (2026-11-25): Broadway openings are found in the first 30-60 min, anything else within
// 6-8h. Only a change to a show whose public `cat` is in this list keeps ship-now; every other known category
// rides the routine path (45-min interval, deferred retry, 3h backstop). null = every category counts (old behavior).
const { DEFAULT_REVEAL_CATEGORIES, NON_BROADWAY_CATEGORIES, NON_BROADWAY_ID_RE, revealCategoriesFromEnv, isNonBroadwayShowEntry } = require('./non-broadway-shows.js');

/**
 * Pure: may this changed show file be ignored for the reveal decision? Only when a policy is set and every side
 * that exists has a top-level `cat` that is a KNOWN non-reveal category, and the id also looks non-Broadway.
 * Missing/unknown/mixed cat, or an id with no market hint, fails open (counts).
 */
function skipForCategory(showId, before, after, revealCategories) {
  if (!revealCategories) return false;
  if (!NON_BROADWAY_ID_RE.test(String(showId || ''))) return false;
  const sides = [before, after].filter((j) => j != null);
  if (!sides.length) return false;
  return sides.every((j) => typeof j.cat === 'string' && NON_BROADWAY_CATEGORIES.includes(j.cat) && !revealCategories.includes(j.cat));
}

/**
 * Pure: classify changed files. `read(path) -> {before, after}` returns raw
 * file text (null when absent on that side). `openingIds` is the list of show
 * ids in the opening window, or null (unknown: every show counts). Returns
 * { reveal: boolean, reason: string, file: string|null }.
 */
function classifyReveal(files, read, { codePaths = [], maxShowFiles = MAX_SHOW_FILES, openingIds = null, revealCategories = null } = {}) {
  // BRO-9192: a data reveal (reviews, nyt picks, fail-open reasons) outranks a code change, so
  // the 'code' reason means code ONLY and resolveUrgency can hold it to the code floor without
  // ever delaying a real review reveal.
  const isCode = (f) => codePaths.some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p));
  const codeFile = files.find(isCode);
  const r = classifyDataReveal(files, read, { maxShowFiles, openingIds, revealCategories });
  if (r.reveal || !codeFile) return r;
  return { reveal: true, reason: 'code', file: codeFile };
}

function classifyDataReveal(files, read, { maxShowFiles, openingIds, revealCategories }) {
  let skipped = 0;
  if (files.includes(NYT_PICKS)) {
    let pair;
    try { pair = read(NYT_PICKS); } catch { pair = null; }
    if (nytPicksChanged(pair)) return { reveal: true, reason: 'nyt-picks', file: NYT_PICKS };
  }
  const opening = openingIds ? new Set(openingIds) : null;
  const allShows = files.filter(isShowFile);
  const shows = opening ? allShows.filter((f) => opening.has(showIdOf(f))) : allShows;
  if (shows.length > maxShowFiles) return { reveal: true, reason: `too-many-show-files(${shows.length})`, file: null };
  // A show outside the window that gets its FIRST reviews is an opening the
  // status file missed (e.g. a stuck preview with no opening date, which the
  // poller still polls): a reveal. Later reviews of other shows ride routine.
  if (opening) {
    // BRO-8261: cap on ALL show files, the same bound classifyRange uses to
    // decide whether to load blobs. Capping only `others` let 8000 others plus
    // an opening show pass here with no blobs loaded, reading as unchanged.
    if (allShows.length > MAX_ANY_SHOW_FILES) return { reveal: true, reason: `too-many-show-files(${allShows.length})`, file: null };
    const others = allShows.filter((f) => !opening.has(showIdOf(f)));
    for (const f of others) {
      let pair;
      try { pair = read(f); } catch { return { reveal: true, reason: 'read-error', file: f }; }
      if (!pair) return { reveal: true, reason: 'read-error', file: f };
      let before; let after;
      try {
        before = pair.before == null ? null : JSON.parse(pair.before);
        after = pair.after == null ? null : JSON.parse(pair.after);
      } catch {
        return { reveal: true, reason: 'parse-error', file: f };
      }
      if (skipForCategory(showIdOf(f), before, after, revealCategories)) { skipped++; continue; }
      if (!hasReviews(before) && hasReviews(after)) return { reveal: true, reason: 'first-reviews', file: f };
    }
  }
  for (const f of shows) {
    let pair;
    try { pair = read(f); } catch { return { reveal: true, reason: 'read-error', file: f }; }
    if (!pair) return { reveal: true, reason: 'read-error', file: f };
    let before = null;
    let after = null;
    try {
      before = pair.before == null ? null : JSON.parse(pair.before);
      after = pair.after == null ? null : JSON.parse(pair.after);
    } catch {
      return { reveal: true, reason: 'parse-error', file: f };
    }
    if (skipForCategory(showIdOf(f), before, after, revealCategories)) { skipped++; continue; }
    if (before == null || after == null) {
      if (hasReviews(before) || hasReviews(after)) return { reveal: true, reason: before == null ? 'show-added' : 'show-deleted', file: f };
      continue;
    }
    const pb = reviewProjection(before);
    const pa = reviewProjection(after);
    if (pb == null || pa == null || before._v !== after._v) return { reveal: true, reason: 'schema-changed', file: f };
    if (pb !== pa) return { reveal: true, reason: 'reviews-changed', file: f };
  }
  const scope = opening ? `${shows.length}/${allShows.length} opening` : `${shows.length}`;
  const skipNote = skipped ? `,${skipped} non-broadway skipped` : '';
  return { reveal: false, reason: allShows.length ? `no-visible-change(${scope} show files${skipNote})` : 'no-reveal-paths', file: null };
}

/** Pure (BRO-9192): is the live deploy younger than the code floor? Unknown age or floor 0 = no. */
function codeFloorApplies(ageSec, floorSec) {
  return floorSec > 0 && typeof ageSec === 'number' && Number.isFinite(ageSec) && ageSec < floorSec;
}

/**
 * Pure: should this trigger keep ship-now semantics?
 * - not urgent -> routine
 * - always-ship source (urgent, press-night lane/watchdog) -> urgent
 * - baseline unknown or == HEAD -> unchanged (urgent); the existing data-dirty
 *   handling in decide() covers a private-only data advance
 * - otherwise urgent only on a reveal (classification error = reveal)
 */
function resolveUrgency({ urgent, alwaysShip, baselineSha, headSha, reveal, baselineAgeSec = null, codeMinIntervalSec = 0 }) {
  if (!urgent) return { urgent: false, why: 'routine-trigger' };
  if (alwaysShip) return { urgent: true, why: 'always-ship-source' };
  if (!baselineSha || baselineSha === headSha) return { urgent: true, why: 'no-range' };
  // BRO-9192: a range whose ONLY reveal is code rides the code floor like any routine landing.
  // Unknown age or a disabled floor keeps ship-now.
  // BRO-10386: past the floor it is routine too. decide() still ships it then, but as an urgent run it could never be
  // stopped when another deploy overtook it, so each burst after the floor published several times.
  if (reveal && reveal.reveal && reveal.reason === 'code' && codeMinIntervalSec > 0 && typeof baselineAgeSec === 'number' && Number.isFinite(baselineAgeSec)) {
    return { urgent: false, why: codeFloorApplies(baselineAgeSec, codeMinIntervalSec) ? 'code-floor' : 'code-only' };
  }
  if (!reveal || reveal.reveal) return { urgent: true, why: `reveal:${reveal ? reveal.reason : 'unknown'}` };
  return { urgent: false, why: `no-reveal:${reveal.reason}` };
}

// ---- git side (not pure) ----

function gitOut(args, opts = {}) {
  const r = require('./git-proc-guard.js').runGit('git', args, { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, timeout: GIT_TIMEOUT_MS, ...opts });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || '').trim().slice(0, 200)}`);
  return r.stdout;
}

/** Read many blobs in one `git cat-file --batch` call. Returns Map spec -> text|null. */
function catFileBatch(specs) {
  const out = new Map();
  if (!specs.length) return out;
  const r = spawnSync('git', ['cat-file', '--batch'], { input: specs.join('\n') + '\n', maxBuffer: 1024 * 1024 * 1024, timeout: GIT_TIMEOUT_MS });
  if (r.status !== 0) throw new Error('git cat-file --batch failed');
  const buf = r.stdout;
  let pos = 0;
  for (const spec of specs) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) throw new Error('cat-file: truncated output');
    const header = buf.slice(pos, nl).toString('utf8');
    pos = nl + 1;
    if (header.endsWith(' missing')) { out.set(spec, null); continue; }
    const size = Number(header.split(' ')[2]);
    if (!Number.isFinite(size)) throw new Error(`cat-file: bad header ${header}`);
    out.set(spec, buf.slice(pos, pos + size).toString('utf8'));
    pos += size + 1;
  }
  return out;
}

/** Classify base..head in the current repo. Never throws: errors fail open. */
function classifyRange(base, head, { codePaths = [], revealCategories = DEFAULT_REVEAL_CATEGORIES } = {}) {
  try {
    const files = gitOut(['diff', '--name-only', '--no-renames', base, head]).split('\n').filter(Boolean);
    // Status + NYT picks always read (small), so the show-file cap below never hides them.
    const status = catFileBatch([STATUS_FILE, NYT_PICKS].flatMap((f) => [`${base}:${f}`, `${head}:${f}`]));
    // Staleness is judged against the head commit's time (works for replays too).
    const refEpochSec = Number(gitOut(['log', '-1', '--format=%ct', head]).trim()) || null;
    const idsBase = openingIdsFrom(status.get(`${base}:${STATUS_FILE}`), { refEpochSec });
    const idsHead = openingIdsFrom(status.get(`${head}:${STATUS_FILE}`), { refEpochSec });
    // Head side unknown -> every show counts (fail open). The base side only
    // adds shows that just left the window.
    const openingIds = idsHead ? [...(idsBase || []), ...idsHead] : null;
    const opening = openingIds ? new Set(openingIds) : null;
    const allShows = files.filter(isShowFile);
    const openingCount = opening ? allShows.filter((f) => opening.has(showIdOf(f))).length : allShows.length;
    // With a known window every changed show file is read (first-reviews check);
    // without one, only up to MAX_SHOW_FILES (beyond that classifyReveal fails open).
    const wanted = allShows;
    let blobs = status;
    if (wanted.length && openingCount <= MAX_SHOW_FILES && wanted.length <= MAX_ANY_SHOW_FILES) {
      blobs = new Map([...status, ...catFileBatch(wanted.flatMap((f) => [`${base}:${f}`, `${head}:${f}`]))]);
    }
    const read = (f) => ({ before: blobs.get(`${base}:${f}`) ?? null, after: blobs.get(`${head}:${f}`) ?? null });
    return { ...classifyReveal(files, read, { codePaths, openingIds, revealCategories }), changed: files.length };
  } catch (e) {
    return { reveal: true, reason: `classify-error: ${String(e.message || e).slice(0, 120)}`, file: null, changed: null };
  }
}

module.exports = { NYT_PICKS, codeFloorApplies, isNonBroadwayShowEntry, NON_BROADWAY_ID_RE, DEFAULT_REVEAL_CATEGORIES, NON_BROADWAY_CATEGORIES, revealCategoriesFromEnv, skipForCategory, reviewProjection, classifyReveal, isShowFile, openingIdsFrom, nytPicksChanged, resolveUrgency, classifyRange, catFileBatch, MAX_SHOW_FILES, MAX_ANY_SHOW_FILES, STATUS_MAX_AGE_SEC, REVEAL_DATA_FILES };

// CLI: `node scripts/lib/deploy-reveal.js <base> <head>` prints reveal=true|false
// and reason=..., one per line (GITHUB_OUTPUT-ready). Used by the opening-night
// poller to classify its own commit. Always exits 0; errors print reveal=true.
if (require.main === module) {
  const [base, head] = process.argv.slice(2);
  let r;
  if (!base || !head) r = { reveal: true, reason: 'usage: <base> <head>', file: null };
  else r = classifyRange(base, head, { codePaths: require('./should-deploy-gate.js').CODE_PATHS, revealCategories: revealCategoriesFromEnv() });
  const reason = `${r.reason}${r.file ? ' ' + r.file : ''}`.replace(/[\r\n]/g, ' ');
  process.stdout.write(`reveal=${r.reveal}\nreason=${reason}\n`);
}
