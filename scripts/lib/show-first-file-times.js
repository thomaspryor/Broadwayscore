'use strict';

// BRO-8618: read by scripts/grade-openings.js (late-added show detection, scripts/lib/opening-grade.js showArrivedLateAt).
const { execFileSync } = require('child_process');

function git(rtDir, args) {
  return execFileSync('git', ['-C', rtDir, ...args], { encoding: 'utf8', timeout: 180000, maxBuffer: 256 * 1024 * 1024 });
}

/**
 * BRO-8618: when each show's review-texts folder got its first file (Map showId -> ms; absent = unknown or
 * not late-born). One git log pass and one tree listing for every show (a per-show walk cost ~2.4s each).
 * A folder already present at the window start (sinceIso) existed before the window, so it is left out.
 * A first add at or before the shallow boundary is the boundary commit listing every file as added, not a
 * real birth, so it is left out too. Never throws: without it a show is simply not judged late.
 */
function showFirstFileTimes(rtDir, showIds, historyFromMs, sinceIso) {
  const out = new Map();
  try {
    const want = new Set(showIds);
    if (!want.size) return out;
    const base = git(rtDir, ['rev-list', '-1', `--before=${sinceIso}`, 'HEAD']).trim();
    // No commit before the window and no shallow boundary to filter on: folder ages are unknowable.
    if (!base && historyFromMs == null) return out;
    const older = new Set(base ? git(rtDir, ['-c', 'core.quotepath=false', 'ls-tree', '--name-only', base]).split('\n').filter(Boolean) : []);
    const log = git(rtDir, ['-c', 'core.quotepath=false', 'log', 'HEAD', `--since=${sinceIso}`, '--diff-filter=A', '--no-renames', '--format=>%cI', '--name-only']);
    let at = null;
    for (const line of log.split('\n')) {
      if (line.startsWith('>')) { at = Date.parse(line.slice(1)); continue; }
      const id = line.split('/')[0];
      if (!line.includes('/') || !want.has(id) || older.has(id) || !Number.isFinite(at)) continue;
      // Earliest add wins (git log order is not strictly by committer time).
      if (!out.has(id) || at < out.get(id)) out.set(id, at);
    }
    for (const [id, t] of out) if (historyFromMs != null && t <= historyFromMs) out.delete(id);
  } catch (e) {
    console.error(`grade-openings: show first-file times skipped (${String(e.message).split('\n')[0]})`);
    out.clear();
  }
  return out;
}

module.exports = { showFirstFileTimes };
