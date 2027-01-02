'use strict';
/**
 * flag-copies-after-naming.js (BRO-9183): a review given its critic's name can turn out to be a copy of one the same
 * critic has on that show at another outlet. Only the full rebuild looked for such copies, so until it ran the site
 * counted the review twice (Home, I'm Darling in Chicago: credited to Frank Meccia, really Paul Lisnek's own review).
 * Every job that names critics calls this once, with the shows it touched. Free: no fetch, no model, a few seconds.
 */
const path = require('path');
const { spawnSync } = require('child_process');

const DETECTOR = path.join(__dirname, '..', 'detect-syndicated-duplicates.js');
const runDetector = (ids) => spawnSync(process.execPath, [DETECTOR, `--show=${ids.join(',')}`], { encoding: 'utf8', maxBuffer: 1 << 26, timeout: 120000 });

/** @returns {number|null} copies flagged, or null when the check could not run (the full rebuild still looks) */
function flagCopiesAfterNaming(showIds, run = runDetector) {
  const ids = [...new Set(showIds)];
  if (!ids.length) return 0;
  const r = run(ids);
  const m = r && r.status === 0 && /New syndicated duplicates found: (\d+)/.exec(String(r.stdout));
  if (!m) {
    console.log(`::warning::[copies-after-naming] could not check ${ids.length} show(s): ${String((r && (r.stderr || r.error)) || 'no result').slice(0, 200)}`);
    return null;
  }
  console.log(`[copies-after-naming] ${ids.length} show(s) with a new critic name checked, ${m[1]} copy(ies) flagged`);
  return Number(m[1]);
}

module.exports = { flagCopiesAfterNaming };
