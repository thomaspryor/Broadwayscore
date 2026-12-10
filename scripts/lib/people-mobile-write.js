'use strict';
/**
 * people-mobile-write.js — writes the app's person files for
 * scripts/generate-people-mobile.js (BRO-9111) with a shrink floor.
 *
 * The shards come from data/cast-manifest.json and the show data. When the
 * private data is missing (a fresh checkout, a failed restore) the builders
 * return no people at all, and a plain "write the new set, delete the rest"
 * would wipe every person page the app links to and still exit 0. So a kind
 * (cast / creative) whose new file set is empty, or under MIN_KEEP_RATIO of
 * the files already on disk, writes nothing and deletes nothing: the previous
 * files stay and the caller prints a ::warning::.
 */
const fs = require('fs');
const path = require('path');

const MIN_KEEP_RATIO = 0.5;
const SHARD_FILE = /^(cast|creative)-[0-9a-f]{3}\.json$/;

/**
 * Pure: why a kind's new shard set must not replace the existing one, or null.
 * @param {number} newCount files the new run would produce
 * @param {number} existingCount files of that kind on disk now
 */
function shrinkFloorReason(newCount, existingCount, minRatio = MIN_KEEP_RATIO) {
  if (existingCount === 0) return null;
  if (newCount === 0) return `0 files built, ${existingCount} on disk`;
  if (newCount < existingCount * minRatio) {
    return `${newCount} files built, ${existingCount} on disk (under ${Math.round(minRatio * 100)}%)`;
  }
  return null;
}

/**
 * Write { cast: { <bucket>: map }, creative: {...} } to outDir as
 * <kind>-<bucket>.json. Unchanged files are not rewritten; files no longer
 * produced are removed, unless any kind trips the shrink floor, in which case
 * nothing at all is written or removed.
 * @returns {{ kept: string[]|null, written: number, removed: number, files: number, persons: number, largest: number, total: number }}
 *   kept = floor reasons when the previous files were kept, else null.
 */
function writePeopleShards(outDir, shardsByKind, { minRatio = MIN_KEEP_RATIO } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const onDisk = fs.readdirSync(outDir);
  const kept = [];
  for (const [kind, shards] of Object.entries(shardsByKind)) {
    const existing = onDisk.filter(f => SHARD_FILE.test(f) && f.startsWith(`${kind}-`)).length;
    const reason = shrinkFloorReason(Object.keys(shards || {}).length, existing, minRatio);
    if (reason) kept.push(`${kind}: ${reason}`);
  }
  const res = { kept: kept.length ? kept : null, written: 0, removed: 0, files: 0, persons: 0, largest: 0, total: 0 };
  if (res.kept) return res;

  const keep = new Set();
  for (const [kind, shards] of Object.entries(shardsByKind)) {
    for (const [bucket, map] of Object.entries(shards || {})) {
      const name = `${kind}-${bucket}.json`;
      keep.add(name);
      const json = JSON.stringify(map);
      const file = path.join(outDir, name);
      res.persons += Object.keys(map).length;
      res.largest = Math.max(res.largest, json.length);
      res.total += json.length;
      res.files++;
      if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === json) continue;
      fs.writeFileSync(file, json);
      res.written++;
    }
  }
  for (const f of onDisk) {
    if (!keep.has(f)) { fs.unlinkSync(path.join(outDir, f)); res.removed++; }
  }
  return res;
}

module.exports = { MIN_KEEP_RATIO, shrinkFloorReason, writePeopleShards };
