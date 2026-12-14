'use strict';

/**
 * BRO-9291: should a run that just finished a rebuild save the row cache?
 *
 * The poller restores the cache rebuild-fast saves (every ~4h). Any commit to a
 * file in the rebuild's read graph makes that cache's global key miss, so the
 * next poller rebuild ran cold (~17 min) and so did every one after it until
 * rebuild-fast next saved. A cold run is detectable from the file it wrote:
 * rebuild-row-cache.save() stamps bornAt = now when nothing was replayed, and
 * keeps the loaded (older) bornAt when something was. So "bornAt is recent" =
 * this run built the cache from scratch = worth saving; a warm run replayed
 * entries, kept an old bornAt, and saving it again would only churn the
 * actions-cache budget. The cache still validates itself on load (stale = cold,
 * never wrong), so saving it from here adds no correctness risk.
 */

const fs = require('fs');

const DEFAULT_COLD_WINDOW_MS = 45 * 60 * 1000;

function shouldSaveRowCache({ cachePath, now = Date.now(), coldWindowMs = DEFAULT_COLD_WINDOW_MS, ref = 'refs/heads/main' }) {
  if (ref !== 'refs/heads/main') return { save: false, reason: `ref ${ref} is not main` };
  let raw;
  try { raw = JSON.parse(fs.readFileSync(cachePath, 'utf8')); } catch (e) { return { save: false, reason: `no readable cache (${e.code || e.message})` }; }
  if (!raw || typeof raw.bornAt !== 'number') return { save: false, reason: 'cache has no bornAt' };
  const age = now - raw.bornAt;
  if (age < 0 || age > coldWindowMs) return { save: false, reason: `warm run (cache born ${Math.round(age / 60000)} min ago)` };
  return { save: true, reason: `cold run (cache born ${Math.round(age / 60000)} min ago)` };
}

if (require.main === module) {
  const cachePath = process.argv[2] || '.cache/rebuild-row-cache.json';
  const d = shouldSaveRowCache({ cachePath, ref: process.env.RUN_REF });
  console.log(`[row-cache-save] ${d.save ? 'save' : 'skip'}: ${d.reason}`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `save=${d.save}\n`);
}

module.exports = { shouldSaveRowCache, DEFAULT_COLD_WINDOW_MS };
