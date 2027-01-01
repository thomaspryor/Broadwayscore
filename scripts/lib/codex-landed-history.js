'use strict';
/**
 * Which cards the Codex runner has landed on main (BRO-10454).
 *
 * The runner read this from `git log origin/main` alone. A cloud container's clone is shallow and reaches back minutes,
 * so a run saw almost none of the earlier landings: its 04:41Z summary on 2027-01-01 said 1 card in 24 h when there
 * were 13, and a card whose landing outlasted its run stayed In Progress after its change was live. GitHub is asked
 * whenever the clone is shallow; the two answers are joined, since local history has commits GitHub's read may trail.
 */
const RUNNER_AUTHOR = 'Codex runner';
const RUNNER_EMAIL = 'codex-runner@broadwayscorecard.com';
const PER_PAGE = 100;
const MAX_PAGES = 5; // about 60 commits in four days (Jan 2027); five pages is a month of them

const isShallow = (git) => git(['rev-parse', '--is-shallow-repository']).trim() !== 'false';

/** Card ids in runner commit subjects, which read `fix(BRO-N): ...`. */
function landedIds(subjects) {
  return [...new Set((subjects || []).map((s) => (String(s).match(/^fix\((BRO-\d+)\):/) || [])[1]).filter(Boolean))];
}

/**
 * Subjects of the runner's commits on main since a time. git(args) -> stdout (throws on failure); gh(args) ->
 * { code, stdout }. -> { subjects, complete }; complete is false when a shallow clone could not be topped up from
 * GitHub, so a missing card then means "unknown", never "not landed".
 */
function runnerSubjectsSince(sinceMs, { git, gh, repo }) {
  const since = new Date(sinceMs).toISOString();
  const local = git(['log', 'origin/main', `--since=${since}`, `--author=${RUNNER_AUTHOR}`, '--format=%s']).split('\n').filter(Boolean);
  if (!isShallow(git)) return { subjects: local, complete: true };
  const remote = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = gh(['api', '-X', 'GET', `repos/${repo}/commits`, '-f', 'sha=main', '-f', `author=${RUNNER_EMAIL}`, '-f', `since=${since}`,
      '-f', `per_page=${PER_PAGE}`, '-f', `page=${page}`, '--jq', '[.[].commit.message | split("\\n")[0]]']);
    let rows = null;
    try { rows = r && r.code === 0 ? JSON.parse(r.stdout) : null; } catch { /* unreadable: incomplete */ }
    if (!Array.isArray(rows)) return { subjects: [...new Set([...local, ...remote])], complete: false };
    remote.push(...rows);
    if (rows.length < PER_PAGE) return { subjects: [...new Set([...local, ...remote])], complete: true };
  }
  return { subjects: [...new Set([...local, ...remote])], complete: false };
}

/**
 * "author<TAB>subject" of the last commit on main to touch a file. In a shallow clone git names the oldest commit it
 * holds for every file untouched since, so GitHub answers there. Throws when it cannot be read.
 */
function lastCommitTo(file, { git, gh, repo }) {
  if (!isShallow(git)) return git(['log', '-1', '--format=%an%x09%s', 'origin/main', '--', file]).trim();
  const r = gh(['api', '-X', 'GET', `repos/${repo}/commits`, '-f', 'sha=main', '-f', `path=${file}`, '-f', 'per_page=1',
    '--jq', '.[0] | .commit.author.name + "\t" + (.commit.message | split("\n")[0])']);
  if (!r || r.code !== 0 || !r.stdout.trim()) throw new Error(`could not read the last commit to ${file} from GitHub`);
  return r.stdout.trim();
}

/**
 * Should a card whose landing outlasted its run be settled now? Only when the runner's own newest note says the landing
 * did not finish, and nobody has claimed the card since: that session is working on it. comments: newest first.
 */
function awaitsReconcile(comments) {
  for (const c of comments || []) {
    const body = String((c && c.body) || '');
    if (/^Claimed by\b/.test(body)) return { settle: false, note: null };
    if (body.startsWith('## Codex runner')) {
      return body.startsWith('## Codex runner: landing did not finish') ? { settle: true, note: body } : { settle: false, note: null };
    }
  }
  return { settle: false, note: null };
}

module.exports = { RUNNER_AUTHOR, RUNNER_EMAIL, isShallow, landedIds, runnerSubjectsSince, lastCommitTo, awaitsReconcile };
