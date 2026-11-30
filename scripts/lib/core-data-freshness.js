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
  for (const clone of candidateClones(env, home)) {
    const ms = commitDate(clone, sha);
    if (ms !== null) return { sha, committedAtMs: ms, isCloneHead: cloneHead(clone) === sha || (cloneHead(clone) || '').startsWith(sha) };
  }
  return { sha, committedAtMs: null };
}

/** Pure: { ok, line, problem } for a stamp (null stamp = nothing to check). */
function coreDataVerdict(stamp, nowMs, maxAgeHours = DEFAULT_MAX_CORE_AGE_HOURS) {
  if (!stamp) return { ok: true, line: 'core data: unstamped (not a cloud copy)', problem: null };
  const short = String(stamp.sha || '').slice(0, 7) || 'unknown';
  if (stamp.committedAtMs === null || stamp.committedAtMs === undefined) {
    return { ok: false, line: `core data ${short}, age unknown`, problem: `core data commit ${short} cannot be dated (no clone has it), so this grade cannot be called fresh` };
  }
  const ageH = (nowMs - stamp.committedAtMs) / 3600000;
  const age = Math.round(ageH * 10) / 10;
  const line = `core data ${short} committed ${new Date(stamp.committedAtMs).toISOString()} (${age}h old${stamp.isCloneHead ? ', clone HEAD' : ''})`;
  // A quiet core repo has an old HEAD commit: a copy of that very HEAD is current, whatever its age.
  if (ageH > maxAgeHours && !stamp.isCloneHead) {
    return { ok: false, line, problem: `core data ${short} is ${age}h old (limit ${maxAgeHours}h): refresh with scripts/setup-local-data.sh or re-copy from the core data clone, then grade again` };
  }
  return { ok: true, line, problem: null };
}

module.exports = { readCoreDataStamp, coreDataVerdict, DEFAULT_MAX_CORE_AGE_HOURS };
