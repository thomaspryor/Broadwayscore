'use strict';
/**
 * Stale entries in scripts/lib/live-art-reviewed.json (BRO-8762).
 *
 * The allowlist is keyed by show id then file md5, so when the image bot
 * replaces a show's art the old md5 no longer matches any served file. That is
 * harmless for the audit (the new art is audited again) but the entry lingers,
 * and live-art-audit.test.mjs fails main until someone deletes it by hand.
 * That broke main four times (BRO-8701, BRO-8723, BRO-6130, BRO-8762), three
 * of them after fetch-all-image-formats.yml replaced the art. The image
 * workflow now prunes stale entries in the same commit that replaces the art.
 */

const fs = require('fs'); // shared-art-guard-ok: reads show art to hash it, never writes art
const path = require('path');
const crypto = require('crypto');

const ART_FILE_RE = /^(thumbnail|poster|hero)\./;

function md5File(file) {
  return crypto.createHash('md5').update(fs.readFileSync(file)).digest('hex');
}

/** md5s of the thumbnail/poster/hero files served for one show (empty when the dir is gone). */
function servedArtMd5s(root, showId, hash = md5File) {
  const dir = path.join(root, 'public', 'images', 'shows', showId);
  if (!fs.existsSync(dir)) return new Set();
  return new Set(fs.readdirSync(dir).filter((f) => ART_FILE_RE.test(f)).map((f) => hash(path.join(dir, f))));
}

/**
 * Every reviewed entry whose md5 matches no served file.
 * Returns { stale: [{ id, md5 }], checked } where checked counts entries looked at.
 */
function findStaleReviewedArt(reviewed, root, hash = md5File) {
  const stale = [];
  let checked = 0;
  for (const [id, md5s] of Object.entries(reviewed || {})) {
    if (id.startsWith('_')) continue;
    const have = servedArtMd5s(root, id, hash);
    for (const m of Object.keys(md5s || {})) {
      checked++;
      if (!have.has(m)) stale.push({ id, md5: m });
    }
  }
  return { stale, checked };
}

/** A copy of `reviewed` without the stale entries; a show left with none is dropped. `_` keys are kept. */
function pruneReviewedArt(reviewed, stale) {
  const drop = new Set(stale.map((s) => `${s.id}\u0000${s.md5}`));
  const out = {};
  for (const [id, md5s] of Object.entries(reviewed)) {
    if (id.startsWith('_')) { out[id] = md5s; continue; }
    const kept = {};
    for (const [m, role] of Object.entries(md5s || {})) if (!drop.has(`${id}\u0000${m}`)) kept[m] = role;
    if (Object.keys(kept).length > 0) out[id] = kept;
  }
  return out;
}

/**
 * Show ids whose served art (thumbnail/poster/hero at the top of the show dir)
 * appears in a list of changed repo paths, e.g. `git diff --cached --name-only`.
 */
function showIdsWithChangedArt(paths) {
  const ids = new Set();
  for (const p of paths || []) {
    const m = /^public\/images\/shows\/([^/]+)\/(thumbnail|poster|hero)\./.exec(p);
    if (m) ids.add(m[1]);
  }
  return ids;
}

/** Only the stale entries for shows in `ids` (the art this commit replaced). */
function staleForShows(stale, ids) {
  return stale.filter((s) => ids.has(s.id));
}

/**
 * Refuse a prune that would remove most of the list: that means the images are
 * not on disk (sparse checkout, wrong cwd), not that the art was replaced.
 */
function pruneLooksSafe({ stale, checked }, { root, maxFraction = 0.5 } = {}) {
  if (root && !fs.existsSync(path.join(root, 'public', 'images', 'shows'))) return false;
  if (checked === 0) return true;
  return stale.length / checked <= maxFraction;
}

module.exports = { showIdsWithChangedArt, staleForShows, findStaleReviewedArt, pruneReviewedArt, pruneLooksSafe, servedArtMd5s, md5File };
