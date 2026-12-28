'use strict';

/**
 * Byte-identical art across unrelated shows (BRO-4393).
 *
 * BRO-4380 caught images.* PATHS under another show's folder. This is the
 * content-level cousin: two shows whose OWN files are byte-for-byte copies, so
 * one of them shows the other's poster (2026-09-29: 50 groups, e.g. Illinoise
 * carrying Hell's Kitchen art, Peter Pan Goes Wrong carrying The Play That
 * Goes Wrong's).
 *
 * Two shows may share a file when they are the same show: same title (accents,
 * case, punctuation and a trailing "(YYYY)" ignored), linked productions
 * (cross-show-images.js lineageIds: transfers and tours), a priorRuns[].id link
 * either way, an ALLOWED_SHARED_IMAGES pair, or a DUPLICATE_IMAGE_ALLOWLIST pair
 * below. Anything else is reported. Same-title productions sharing art (wrong
 * revival art) are checked by crossProductionPairs: makeRelated with
 * titleRelated:false, then only same-title pairs whose production years differ
 * by 3+ (BRO-9300: A View from the Bridge at La MaMa 2026 showed the 2015
 * Young Vic poster, hidden by the same-title rule). scripts/audit-duplicate-images.js
 * covers only byte-identical copies. The write-time guard findContentOwner (fetchers,
 * archive, city-season-sync) applies the same year gap at intake via
 * makeRelated's minTitleYearGap, so such art is refused before it is saved (BRO-9304).
 *
 * Byte-identical is not enough (BRO-6995): Rope (St. Clement's) served The Lost
 * Boys' poster as a re-encoded, re-cropped copy under a different source URL, so
 * md5 and the source-URL guard both missed it. findLookalikeImageGroups is the
 * same question asked of the picture itself (scripts/lib/image-phash.js), using
 * the same "may these two shows share art" rules.
 *
 * findDuplicateImageGroups and findLookalikeImageGroups are pure (CLAUDE.md §15);
 * hashShowImageFiles and signatureShowImageFiles do the file I/O. Callers:
 * scripts/validate-data.js (warning), the post-run audit in
 * scripts/fetch-show-images-auto.js, scripts/audit-lookalike-images.js.
 * Test: scripts/lib/duplicate-images.test.mjs.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { lineageIds, ALLOWED_SHARED_IMAGES } = require('./cross-show-images');
const imagePhash = require('./image-phash');

// Pairs whose identical files were looked at and judged to be one production's
// art. Only add a pair after viewing the image; never to hide a wrong poster.
const DUPLICATE_IMAGE_ALLOWLIST = [
  {
    ids: ['othello-bedlam-off-broadway-2026', 'bedlams-othello-off-broadway-2026'],
    reason: 'Bedlam\'s Othello at the West End Theatre (NYC): the May 2026 run and its November return; the shared "BEDLAM presents Othello" production photo is that company\'s art (viewed 2026-10-15)',
  },
  {
    ids: ['kinky-boots-tour-2025', 'kinky-boots-west-end-2015'],
    reason: 'Kinky Boots brand logo art, the licensor\'s one key art for every staging (viewed 2026-12-14, BRO-9304)',
  },
  {
    ids: ['peter-pan-goes-wrong-2023', 'peter-pan-goes-wrong-west-end-2015', 'peter-pan-goes-wrong-west-end-2023'],
    reason: 'Mischief Theatre\'s one Peter Pan Goes Wrong key art across the West End and Broadway runs (viewed 2026-12-14, BRO-9304)',
  },
  {
    ids: ['shrek-the-musical-2008', 'shrek-the-musical-west-end-2011'],
    reason: 'DreamWorks Shrek the Musical logo art, the licensor\'s key art for both stagings (viewed 2026-12-14, BRO-9304)',
  },
  {
    ids: ['white-christmas-west-end-2014', 'white-christmas-west-end-2019'],
    reason: 'Dominion Theatre White Christmas key art reused for the 2019 return of the same staging (viewed 2026-12-14, BRO-9304)',
  },
  {
    ids: ['dirty-dancing-west-end-2013', 'dirty-dancing-west-end-2027'],
    reason: 'Dirty Dancing brand logo art used by the West End stagings (viewed 2026-12-14, BRO-9304)',
  },
  {
    ids: ['showstopper-the-improvised-musical-crucible-regional-2025', 'showstopper-the-improvised-musical-west-end-2023'],
    reason: 'The Showstopper company\'s own key art for every run of the show (viewed 2026-12-14, BRO-9304)',
  },
  {
    ids: ['small-island-west-end-2019', 'small-island-west-end-2022'],
    reason: 'National Theatre Small Island: the 2022 Olivier revival of the 2019 production uses its key art (viewed 2026-12-14, BRO-9304)',
  },
  {
    ids: ['little-shop-of-horrors-hope-mill-regional-2026', 'little-shop-of-horrors-off-broadway-2019'],
    reason: 'Little Shop of Horrors licensed key art; Hope Mill\'s own ticketing app serves the same image (viewed 2026-12-14, BRO-9304)',
  },
  {
    ids: ['hamilton-uk-tour-regional-2023', 'hamilton-west-end-2021'],
    reason: 'Hamilton gold star logo art, the producer\'s one key art for the London run and its UK tour (viewed 2026-12-27, BRO-10073)',
  },
  {
    ids: ['the-very-hungry-caterpillar-show-off-broadway-2023', 'the-very-hungry-caterpillar-show-off-broadway-2026'],
    reason: 'The Very Hungry Caterpillar Show key art; the 2026 run is the same production back at DR2 Theatre (viewed 2026-12-27, BRO-10073)',
  },
];

/** Title key: lowercase, no accents, no trailing "(YYYY)", letters and digits only. */
function titleKey(title) {
  return String(title || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s*\(\d{4}\)\s*$/, '')
    .replace(/[^a-z0-9]/g, '');
}

function pairKey(a, b) {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

/**
 * Relatedness oracle over the show list: may a and b share a file?
 * Built once per call so lineage lookups are cached.
 */
function makeRelated(shows, { allowlist = DUPLICATE_IMAGE_ALLOWLIST, sharedAllowlist = ALLOWED_SHARED_IMAGES, titleRelated = true, minTitleYearGap = null } = {}) {
  // minTitleYearGap (BRO-9304): when a positive number, a same-title pair whose two production
  // years are both known and differ by that many years or more is NOT related by title alone
  // (a 2026 revival must not inherit the 2015 production's poster). Allowlist, priorRuns and
  // lineage links still relate them. null or 0 keeps the old rule, which the audits use.
  const gapRule = minTitleYearGap != null && minTitleYearGap > 0;
  const byId = new Map((shows || []).filter(Boolean).map((s) => [s.id, s]));
  const allowed = new Set();
  for (const e of allowlist || []) {
    const ids = (e && e.ids) || [];
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) allowed.add(pairKey(ids[i], ids[j]));
  }
  for (const [id, e] of Object.entries(sharedAllowlist || {})) if (e && e.owner) allowed.add(pairKey(id, e.owner));
  const priorLinks = new Set();
  for (const s of byId.values()) {
    for (const r of Array.isArray(s.priorRuns) ? s.priorRuns : []) {
      if (r && typeof r.id === 'string' && r.id !== s.id) priorLinks.add(pairKey(s.id, r.id));
    }
  }
  const lineageCache = new Map();
  const lineageOf = (id) => {
    if (!lineageCache.has(id)) lineageCache.set(id, lineageIds(id, shows));
    return lineageCache.get(id);
  };
  return (a, b) => {
    if (a === b) return true;
    const sa = byId.get(a);
    const sb = byId.get(b);
    if (titleRelated && sa && sb) {
      const ka = titleKey(sa.title);
      if (ka && ka === titleKey(sb.title)) {
        if (!gapRule) return true;
        const ya = productionYear(sa);
        const yb = productionYear(sb);
        if (ya == null || yb == null || Math.abs(ya - yb) < minTitleYearGap) return true;
      }
    }
    const k = pairKey(a, b);
    if (allowed.has(k) || priorLinks.has(k)) return true;
    return lineageOf(a).has(b);
  };
}

/**
 * Groups of byte-identical files used by shows that are not all related.
 * @param {Array<{showId, key, path, hash}>} files  one entry per images.<key> file
 * @param {Array<object>} shows
 * @returns {Array<{hash, ids: string[], files: Array<{showId, key, path}>}>}
 *   ids sorted; only groups whose shows split into 2+ unrelated clusters.
 */
function findDuplicateImageGroups(files, shows, opts = {}) {
  const related = makeRelated(shows, opts);
  const byHash = new Map();
  for (const f of files || []) {
    if (!f || !f.hash || !f.showId) continue;
    if (!byHash.has(f.hash)) byHash.set(f.hash, []);
    byHash.get(f.hash).push(f);
  }
  const groups = [];
  for (const [hash, list] of byHash) {
    const ids = [...new Set(list.map((f) => f.showId))].sort();
    if (ids.length < 2) continue;
    // Connected components under "related"; one component = all one show.
    const comp = new Map(ids.map((id) => [id, id]));
    const find = (x) => (comp.get(x) === x ? x : find(comp.get(x)));
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        if (find(ids[i]) !== find(ids[j]) && related(ids[i], ids[j])) comp.set(find(ids[j]), find(ids[i]));
      }
    }
    if (new Set(ids.map(find)).size < 2) continue;
    groups.push({ hash, ids, files: list.map(({ showId, key, path: p }) => ({ showId, key, path: p })) });
  }
  return groups.sort((a, b) => a.ids[0].localeCompare(b.ids[0]) || a.hash.localeCompare(b.hash));
}

/**
 * Hash every local images.<key> file the shows reference (keys starting "_"
 * and non-/images/ values skipped). Files with a size no other file has are
 * not read, since they cannot be byte-identical to anything.
 * @returns {{files: Array<{showId, key, path, hash}>, missing: Array<{showId, key, path}>}}
 */
function hashShowImageFiles(shows, publicDir) {
  const refs = [];
  const missing = [];
  for (const s of shows || []) {
    if (!s || !s.images || typeof s.images !== 'object') continue;
    for (const [key, p] of Object.entries(s.images)) {
      if (typeof p !== 'string' || key.startsWith('_') || !p.startsWith('/images/')) continue;
      const full = path.join(publicDir, p);
      let size;
      try { size = fs.statSync(full).size; } catch { missing.push({ showId: s.id, key, path: p }); continue; }
      refs.push({ showId: s.id, key, path: p, full, size });
    }
  }
  const sizeCount = new Map();
  for (const r of refs) sizeCount.set(r.size, (sizeCount.get(r.size) || 0) + 1);
  const hashCache = new Map();
  const files = [];
  for (const r of refs) {
    if (sizeCount.get(r.size) < 2) continue;
    if (!hashCache.has(r.full)) {
      try { hashCache.set(r.full, crypto.createHash('md5').update(fs.readFileSync(r.full)).digest('hex')); } catch { continue; }
    }
    files.push({ showId: r.showId, key: r.key, path: r.path, hash: hashCache.get(r.full) });
  }
  return { files, missing };
}

/**
 * Write-time guard (BRO-7390): which unrelated show already serves these exact
 * bytes? The audit above only reports after the fact, so every new case reached
 * data/shows.json and turned the live-data test red. The fetcher calls this
 * before it persists a candidate and refuses the match.
 * @param {string} showId  show about to receive the candidate
 * @param {Buffer} bytes   candidate file contents
 * @returns {string|null}  id of an unrelated show serving byte-identical art, else null
 */
function findContentOwner(showId, bytes, shows, publicDir, opts = {}) {
  if (!showId || !bytes || !bytes.length) return null;
  // The write-time guard also refuses same-title art from a production 3+ years apart (BRO-9304).
  const related = makeRelated(shows, { minTitleYearGap: CROSS_PRODUCTION_MIN_YEAR_GAP, ...opts });
  const size = bytes.length;
  let hash = null;
  for (const s of shows || []) {
    if (!s || s.id === showId || !s.images || typeof s.images !== 'object') continue;
    for (const [key, p] of Object.entries(s.images)) {
      if (typeof p !== 'string' || key.startsWith('_') || !p.startsWith('/images/')) continue;
      const full = path.join(publicDir, p);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (st.size !== size) continue;
      if (hash === null) hash = crypto.createHash('md5').update(bytes).digest('hex');
      let other;
      try { other = crypto.createHash('md5').update(fs.readFileSync(full)).digest('hex'); } catch { continue; }
      if (other === hash && !related(showId, s.id)) return s.id;
    }
  }
  return null;
}

const REPO_ROOT = path.join(__dirname, '..', '..');
let showsCache = null;
/** data/shows.json's shows, re-read only when the file changes (a writer may save mid-run). */
function loadRepoShows() {
  const file = path.join(REPO_ROOT, 'data', 'shows.json');
  let st;
  try { st = fs.statSync(file); } catch { return []; }
  if (!showsCache || showsCache.mtimeMs !== st.mtimeMs || showsCache.size !== st.size) {
    showsCache = { mtimeMs: st.mtimeMs, size: st.size, shows: JSON.parse(fs.readFileSync(file, 'utf8')).shows || [] };
  }
  return showsCache.shows;
}

/**
 * BRO-7390 class guard: THE check every writer of show art runs before bytes
 * land in public/images/shows/<id>/. The duplicate-art live-data test kept
 * going red (BRO-6892/7020/7070, then BRO-8635) because the byte check lived
 * only in the writer that last failed: a regional adder saved a theatre's
 * venue photo, then a site-wide banner, as art for two unrelated shows.
 * Every art writer now calls this; sharedArtGuardCoverage (unit test) fails a
 * script that writes into public/images/shows with neither this call nor a
 * `shared-art-guard-ok: <reason>` marker (re-encoders of the show's own bytes,
 * deleters, JSON-only writers).
 * @param {string} showId  show about to receive the art
 * @param {Buffer|string|Array<Buffer|string>} candidates  bytes, or absolute paths of staged files
 * @param {object} [opts]  shows (in-memory rows, so art written earlier in this run counts; default
 *   data/shows.json), candidate (the receiving row when it is not in shows yet), publicDir (default
 *   repo public/), plus makeRelated's allowlist options
 * @returns {string|null}  refusal reason naming the unrelated show, or null when the art is safe to write
 */
function sharedArtRefusal(showId, candidates, opts = {}) {
  let shows = opts.shows || loadRepoShows();
  // A row not saved yet (a new staged show) must be in the list, or same-title/lineage relatedness cannot apply.
  if (opts.candidate && !shows.some((s) => s && s.id === showId)) shows = [...shows, opts.candidate];
  const publicDir = opts.publicDir || path.join(REPO_ROOT, 'public');
  for (const c of [].concat(candidates || [])) {
    let bytes = c;
    if (typeof c === 'string') { try { bytes = fs.readFileSync(c); } catch { continue; } }
    if (!Buffer.isBuffer(bytes)) continue;
    const owner = findContentOwner(showId, bytes, shows, publicDir, opts);
    if (owner) return `${showId}: art is byte-identical to ${owner}'s (an unrelated show), refused (BRO-7390)`;
  }
  return null;
}

/** Convenience: hash then group. */
function auditDuplicateImages(shows, publicDir, opts = {}) {
  const { files, missing } = hashShowImageFiles(shows, publicDir);
  return { groups: findDuplicateImageGroups(files, shows, opts), hashed: files.length, missing };
}

// Correlation at or above which two images by unrelated shows are the same
// picture. Chosen from a whole-library sweep on 2026-11-05 (BRO-6995): 0.9 gave
// 283 pairs and 0.8 hundreds more, mostly dark posters with centred title text.
// 0.97 gives 45 pairs, which includes real wrong art (Edwin Drood's poster is
// Titanique's) next to same-production variants. It is a shortlist for a person
// or the vision audit to judge, not a gate: Rope vs The Lost Boys correlates at
// only 0.80 because the two layouts differ.
const LOOKALIKE_MIN_SIMILARITY = 0.97;

/**
 * Pairs of unrelated shows whose image files look like the same picture.
 * @param {Array<{showId, key, path, sig}>} entries  sig from image-phash signatureOf (null = skip)
 * @param {Array<object>} shows
 * @param {{minSimilarity?: number, allowlist?, sharedAllowlist?}} [opts]
 * @returns {Array<{ids: string[], similarity: number, files: Array<{showId, key, path}>}>}
 *   one row per show pair (its best-matching file pair), most alike first.
 */
function findLookalikeImageGroups(entries, shows, opts = {}) {
  const minSimilarity = opts.minSimilarity == null ? LOOKALIKE_MIN_SIMILARITY : opts.minSimilarity;
  const related = makeRelated(shows, opts);
  const items = (entries || []).filter((e) => e && e.sig && e.showId);
  const relatedCache = new Map();
  const isRelated = (a, b) => {
    const k = pairKey(a, b);
    if (!relatedCache.has(k)) relatedCache.set(k, related(a, b));
    return relatedCache.get(k);
  };
  const best = new Map();
  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j];
      if (a.showId === b.showId) continue;
      const sim = imagePhash.similarity(a.sig, b.sig);
      if (sim < minSimilarity) continue;
      if (isRelated(a.showId, b.showId)) continue;
      const k = pairKey(a.showId, b.showId);
      const cur = best.get(k);
      if (!cur || sim > cur.similarity) {
        const [x, y] = a.showId < b.showId ? [a, b] : [b, a];
        best.set(k, {
          ids: [x.showId, y.showId],
          similarity: Math.round(sim * 1000) / 1000,
          files: [x, y].map(({ showId, key, path: p }) => ({ showId, key, path: p })),
        });
      }
    }
  }
  return [...best.values()].sort((a, b) => b.similarity - a.similarity || a.ids[0].localeCompare(b.ids[0]));
}

/**
 * Production year of a show: openingDate, else previewsStartDate, else a
 * trailing -YYYY in the id. null when none is known.
 */
function productionYear(show) {
  if (!show) return null;
  for (const d of [show.openingDate, show.previewsStartDate]) {
    const m = typeof d === 'string' && d.match(/^(\d{4})/);
    if (m) return Number(m[1]);
  }
  const m = typeof show.id === 'string' && show.id.match(/-(\d{4})$/);
  return m ? Number(m[1]) : null;
}

const CROSS_PRODUCTION_MIN_YEAR_GAP = 3;

/**
 * Wrong-revival-art candidates (BRO-9300). Takes the rows of
 * findLookalikeImageGroups run with titleRelated:false and keeps the pairs
 * whose two shows share a title (titleKey) and whose production years differ
 * by minYearGap or more. Closer years are usually one production moving
 * (a West End to Broadway transfer) and are not reported. A pair with an
 * unknown year goes to unknownYear rather than being dropped.
 * Known miss: titleKey only strips a trailing "(YYYY)", so a revival with a
 * subtitle does not match its original.
 * @returns {{flagged: Array, unknownYear: Array}} rows gain years:[ya,yb]
 */
function crossProductionPairs(pairs, shows, { minYearGap = CROSS_PRODUCTION_MIN_YEAR_GAP } = {}) {
  const byId = new Map((shows || []).filter(Boolean).map((s) => [s.id, s]));
  const flagged = [];
  const unknownYear = [];
  for (const p of pairs || []) {
    const [sa, sb] = (p.ids || []).map((id) => byId.get(id));
    if (!sa || !sb) continue;
    const ka = titleKey(sa.title);
    if (!ka || ka !== titleKey(sb.title)) continue;
    const years = [productionYear(sa), productionYear(sb)];
    const row = { ...p, years };
    if (years[0] == null || years[1] == null) unknownYear.push(row);
    else if (Math.abs(years[0] - years[1]) >= minYearGap) flagged.push(row);
  }
  return { flagged, unknownYear };
}

/**
 * Signature every local images.<key> file the shows reference (same file
 * selection as hashShowImageFiles; one decode per file, run `concurrency`
 * at a time). Unreadable or flat files get sig null and are skipped by
 * findLookalikeImageGroups.
 * @param {{keys?: string[], concurrency?: number, onlyIds?: Set<string>}} [opts]
 * @returns {Promise<{entries: Array<{showId, key, path, sig}>, missing: Array<{showId, key, path}>}>}
 */
async function signatureShowImageFiles(shows, publicDir, opts = {}) {
  const keys = opts.keys || null;
  const concurrency = opts.concurrency || 8;
  const refs = [];
  const missing = [];
  for (const s of shows || []) {
    if (!s || !s.images || typeof s.images !== 'object') continue;
    if (opts.onlyIds && !opts.onlyIds.has(s.id)) continue;
    for (const [key, p] of Object.entries(s.images)) {
      if (typeof p !== 'string' || key.startsWith('_') || !p.startsWith('/images/')) continue;
      if (keys && !keys.includes(key)) continue;
      const full = path.join(publicDir, p);
      if (!fs.existsSync(full)) { missing.push({ showId: s.id, key, path: p }); continue; }
      refs.push({ showId: s.id, key, path: p, full });
    }
  }
  const sigByFile = new Map();
  let next = 0;
  async function worker() {
    while (next < refs.length) {
      const r = refs[next++];
      if (!sigByFile.has(r.full)) sigByFile.set(r.full, await imagePhash.signatureOf(r.full));
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, refs.length) }, worker));
  return {
    entries: refs.map((r) => ({ showId: r.showId, key: r.key, path: r.path, sig: sigByFile.get(r.full) || null })),
    missing,
  };
}

module.exports = {
  LOOKALIKE_MIN_SIMILARITY,
  CROSS_PRODUCTION_MIN_YEAR_GAP,
  crossProductionPairs,
  productionYear,
  findLookalikeImageGroups,
  signatureShowImageFiles,
  DUPLICATE_IMAGE_ALLOWLIST,
  titleKey,
  makeRelated,
  findDuplicateImageGroups,
  findContentOwner,
  sharedArtRefusal,
  loadRepoShows,
  hashShowImageFiles,
  auditDuplicateImages,
};
