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

function readBornAt(cachePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    return raw && typeof raw.bornAt === 'number' ? raw.bornAt : null;
  } catch { return null; }
}

/**
 * `bornBefore` is the bornAt of the cache file restored BEFORE the rebuild (null
 * when nothing was restored). A warm run replays entries and keeps that bornAt;
 * a cold run stamps bornAt = now, so it differs. Comparing against the restored
 * value (not an age window) keeps polls that restore a fresh cache from re-saving it.
 */
function shouldSaveRowCache({ cachePath, bornBefore = null, ref }) {
  if (ref !== 'refs/heads/main') return { save: false, reason: `ref ${ref} is not main` };
  const after = readBornAt(cachePath);
  if (after === null) return { save: false, reason: 'no readable cache with bornAt' };
  if (after === bornBefore) return { save: false, reason: 'warm run (bornAt unchanged since restore)' };
  return { save: true, reason: `cold run (bornAt ${bornBefore === null ? 'was none' : 'changed'})` };
}

if (require.main === module) {
  const [cmd, cachePath = '.cache/rebuild-row-cache.json'] = process.argv.slice(2);
  const out = (l) => process.env.GITHUB_OUTPUT && fs.appendFileSync(process.env.GITHUB_OUTPUT, l + '\n');
  if (cmd === 'snapshot') {
    const b = readBornAt(cachePath);
    console.log(`[row-cache-save] restored bornAt=${b}`);
    if (b !== null) out(`born=${b}`);
  } else {
    const born = process.env.BORN_BEFORE;
    const d = shouldSaveRowCache({ cachePath, bornBefore: born ? Number(born) : null, ref: process.env.RUN_REF });
    console.log(`[row-cache-save] ${d.save ? 'save' : 'skip'}: ${d.reason}`);
    out(`save=${d.save}`);
  }
}

module.exports = { shouldSaveRowCache, readBornAt };
