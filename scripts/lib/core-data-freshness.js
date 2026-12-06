'use strict';
// BRO-8524: a slow-market grade is only as fresh as the core data it was computed from. A cloud
// session copies core data (data/shows.json, data/reviews.json ...) from the private clone at start
// and stamps the commit in data/.core-data-sha; a stale copy graded "FAIL 0" while the live data
// still had a FAIL row. The grader prints the stamped commit and its age, and refuses a clean
// grade when the copy is older than the limit.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const DEFAULT_MAX_CORE_AGE_HOURS = 24;
// The core files the slow-market grader actually loads (scripts/slow-market-grade.js reads these two).
const GRADED_CORE_FILES = ['shows.json', 'reviews.json'];

function gitOut(args, opts = {}) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 20, ...opts }).trim();
}

/**
 * The stamp only says what a session meant to copy. This hashes the data files the grader will really read
 * against the clone's tracked copy at HEAD (git blob ids), so a partial or stale copy is caught whatever the
 * stamp says (BRO-8524: a 1287-show shows.json graded as "core data 4f4be3f, clone HEAD" while the live
 * file had 1432 shows). Returns { head, mismatched: [file...], missing: [file...] }; null when no clone.
 */
function checkLoadedFiles({ root, env = process.env, home = os.homedir(), files = GRADED_CORE_FILES } = {}) {
  for (const clone of candidateClones(env, home)) {
    const head = cloneHead(clone);
    if (!head) continue;
    const mismatched = [];
    const missing = [];
    for (const f of files) {
      let want;
      try { want = gitOut(['-C', clone, 'rev-parse', `HEAD:${f}`]); } catch { mismatched.push(f); continue; } // not tracked in the clone: cannot be verified, so it is not a match
      let got;
      try { got = gitOut(['hash-object', '--no-filters', path.join(root, 'data', f)]); } catch { missing.push(f); continue; }
      if (got !== want) mismatched.push(f);
    }
    return { head, mismatched, missing };
  }
  return null;
}

function cloneHead(clone) {
  try { return execFileSync('git', ['-C', clone, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
}

function candidateClones(env = process.env, home = os.homedir()) {
  return [env.CORE_DATA_DIR, path.join(home, 'broadway-scorecard-data'), '/home/user/broadway-scorecard-data'].filter(Boolean);
}

function gitCommitDate(clone, sha) {
  try {
    const out = execFileSync('git', ['-C', clone, 'log', '-1', '--format=%cI', sha], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const ms = Date.parse(out);
    return Number.isFinite(ms) ? ms : null;
  } catch { return null; }
}

/** { sha, committedAtMs } from the stamp file; null when the tree has no stamp (CI, Mac symlinks). */
function readCoreDataStamp({ root, env = process.env, home = os.homedir(), commitDate = gitCommitDate } = {}) {
  const stampFile = env.CORE_DATA_SHA_FILE || path.join(root, 'data', '.core-data-sha');
  let sha;
  try { sha = fs.readFileSync(stampFile, 'utf8').trim(); } catch { return null; }
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) return { sha: sha || '', committedAtMs: null };
  const files = checkLoadedFiles({ root, env, home });
  for (const clone of candidateClones(env, home)) {
    const ms = commitDate(clone, sha);
    if (ms !== null) return { sha, committedAtMs: ms, isCloneHead: cloneHead(clone) === sha || (cloneHead(clone) || '').startsWith(sha), files };
  }
  return { sha, committedAtMs: null, files };
}

/** Pure: { ok, line, problem } for a stamp (null stamp = nothing to check). */
function coreDataVerdict(stamp, nowMs, maxAgeHours = DEFAULT_MAX_CORE_AGE_HOURS) {
  if (!stamp) return { ok: true, line: 'core data: unstamped (not a cloud copy)', problem: null };
  const short = String(stamp.sha || '').slice(0, 7) || 'unknown';
  const f = stamp.files;
  if (f && (f.mismatched.length || f.missing.length)) {
    const bad = [...f.mismatched, ...f.missing].join(', ');
    return { ok: false, line: `core data ${short}, files differ from clone HEAD ${String(f.head).slice(0, 7)}: ${bad}`, problem: `${bad} in data/ differ from the core data clone at HEAD ${String(f.head).slice(0, 7)} (stamp says ${short}); re-copy them (scripts/lib/core-data-files.js plan) and grade again` };
  }
  if (stamp.committedAtMs === null || stamp.committedAtMs === undefined) {
    return { ok: false, line: `core data ${short}, age unknown`, problem: `core data commit ${short} cannot be dated (no clone has it), so this grade cannot be called fresh` };
  }
  const ageH = (nowMs - stamp.committedAtMs) / 3600000;
  const age = Math.round(ageH * 10) / 10;
  const verified = stamp.files ? `; ${stamp.files.head === stamp.sha || String(stamp.files.head).startsWith(stamp.sha) ? '' : 'files match clone HEAD ' + String(stamp.files.head).slice(0, 7) + '; '}file hashes match (${GRADED_CORE_FILES.join(', ')})` : '';
  const line = `core data ${short} committed ${new Date(stamp.committedAtMs).toISOString()} (${age}h old${stamp.isCloneHead ? ', clone HEAD' : ''})${verified}`;
  // A quiet core repo has an old HEAD commit: a copy of that very HEAD is current, whatever its age.
  if (ageH > maxAgeHours && !stamp.isCloneHead) {
    return { ok: false, line, problem: `core data ${short} is ${age}h old (limit ${maxAgeHours}h): refresh with scripts/setup-local-data.sh or re-copy from the core data clone, then grade again` };
  }
  return { ok: true, line, problem: null };
}

module.exports = { readCoreDataStamp, coreDataVerdict, checkLoadedFiles, DEFAULT_MAX_CORE_AGE_HOURS, GRADED_CORE_FILES };
