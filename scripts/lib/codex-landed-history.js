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

/** Card ids in runner commits ([{ at, subject }]), whose subjects read `fix(BRO-N): ...`. */
function landedIds(commits) {
  return [...new Set((commits || []).map((c) => (String(c.subject).match(/^fix\((BRO-\d+)\):/) || [])[1]).filter(Boolean))];
}

/** Did this card land at or after a time? A landing from before the card's current claim belongs to an earlier attempt. */
function landedAfter(commits, id, sinceMs) {
  return (commits || []).some((c) => c.at >= sinceMs && String(c.subject).startsWith(`fix(${id}):`));
}

/**
 * The runner's commits on main since a time. git(args) -> stdout (throws on failure); gh(args) -> { code, stdout }.
 * -> { commits: [{ at, subject }], complete }; complete is false when a shallow clone could not be topped up from
 * GitHub, so a missing card then means "unknown", never "not landed".
 */
function runnerCommitsSince(sinceMs, { git, gh, repo }) {
  const since = new Date(sinceMs).toISOString();
  const row = (at, subject) => ({ at: Date.parse(at), subject });
  const commits = git(['log', 'origin/main', `--since=${since}`, `--author=${RUNNER_AUTHOR}`, '--format=%cI%x09%s']).split('\n').filter(Boolean)
    .map((l) => row(l.slice(0, l.indexOf('\t')), l.slice(l.indexOf('\t') + 1)));
  if (!isShallow(git)) return { commits, complete: true };
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = gh(['api', '-X', 'GET', `repos/${repo}/commits`, '-f', 'sha=main', '-f', `author=${RUNNER_EMAIL}`, '-f', `since=${since}`,
      '-f', `per_page=${PER_PAGE}`, '-f', `page=${page}`, '--jq', '[.[].commit | [.committer.date, (.message | split("\\n")[0])]]']);
    let rows = null;
    try { rows = r && r.code === 0 ? JSON.parse(r.stdout) : null; } catch { /* unreadable: incomplete */ }
    if (!Array.isArray(rows)) return { commits, complete: false };
    commits.push(...rows.map(([at, subject]) => row(at, subject)));
    if (rows.length < PER_PAGE) return { commits, complete: true };
  }
  return { commits, complete: false };
}

/**
 * Should a card whose landing outlasted its run be settled now? Only when the runner's own newest note says the landing
 * did not finish, and nobody has taken the card since: that session is working on it. comments: newest first.
 */
function awaitsReconcile(comments) {
  for (const c of comments || []) {
    const body = String((c && c.body) || '');
    if (/^(?:Claimed by |Dispatched\b)/.test(body)) return { settle: false, note: null };
    if (body.startsWith('## Codex runner')) {
      return body.startsWith('## Codex runner: landing did not finish') ? { settle: true, note: body } : { settle: false, note: null };
    }
  }
  return { settle: false, note: null };
}

/**
 * An earlier run's landed card with a data-fix plan, seen from a shallow clone. Whether the plan was applied is told by
 * who last touched its file, and git answers that wrongly there, so the card is left, with a note, to the lane that has
 * the full history. -> 'no' (settle it here), 'deferred', or 'unknown' (main or the card could not be used: leave it).
 */
async function deferPlanCard(id, { git, log, note, heading, cardPlanFiles, comment }) {
  if (!isShallow(git)) return 'no';
  let files;
  try {
    // GitHub may have named a landing this clone has not fetched yet.
    git(['fetch', '-q', 'origin', 'main']);
    files = cardPlanFiles(git(['ls-tree', '--name-only', 'origin/main', 'data/pending-fixes/']).split('\n').filter(Boolean), id);
  } catch (e) { log(`${id}: could not list its data-fix plans (${String(e.message).split('\n')[0]}); left as it is`); return 'unknown'; }
  if (!files.length) return 'no';
  if (!String(note || '').startsWith(heading)
    && !await comment(`${heading}\n\nThe change is on main. This runner's git history is too short to tell whether the plan was applied; the GHA Codex lane checks and closes the card.`)) {
    log(`${id}: could not note that its data-fix plan is left to the GHA lane`);
    return 'unknown';
  }
  log(`${id}: has a data-fix plan and this clone is shallow; left to the GHA lane`);
  return 'deferred';
}

module.exports = { RUNNER_AUTHOR, RUNNER_EMAIL, isShallow, landedIds, landedAfter, runnerCommitsSince, awaitsReconcile, deferPlanCard };
