#!/usr/bin/env node
/**
 * check-orphan-commits.js — refuse parentless ("root") commits in a push range.
 *
 * Background (Notion 3a2637c5-416f-81ee, task #209): on 2026-07-19 the opening-
 * night poller fast-path committed a PARENTLESS root commit (53ff06a4a7a) whose
 * tree was a full repo snapshot, then push-with-retry.sh merged it into main via
 * an unrelated-histories merge. Main ended up carrying a SECOND root commit —
 * doubling clone weight and making `git log -- <file>` report the whole tree as
 * changed by a data commit. Root enabler: a shallow (fetch-depth: 1) checkout
 * whose graft boundary let a rebase/merge/reset path produce a rootless commit.
 *
 * This is the catch-all guard: it inspects the commits a push is about to add
 * (or that a push just added) and FAILS if any has zero parents. A legitimate
 * repo never gains a second root through normal work, so any parentless commit
 * inside a push RANGE (A..B) is by definition a bug — the true repo root is an
 * ancestor of A and never appears in A..B.
 *
 * Usage (local / full-history git — used by push-with-retry.sh):
 *   node scripts/check-orphan-commits.js --range=<base>..<head>
 *   node scripts/check-orphan-commits.js --base=<ref> [--head=<ref>]   (head defaults HEAD)
 *   node scripts/check-orphan-commits.js --before=<sha> --after=<sha>  (GitHub push payload)
 *
 * Usage (CI — no local history needed; feed the GitHub compare API payload):
 *   gh api "repos/$REPO/compare/$BEFORE...$AFTER" --paginate > /tmp/c.json
 *   node scripts/check-orphan-commits.js --compare-json=/tmp/c.json
 *   The compare payload's `.commits[].parents` gives parent counts directly, so a
 *   guard that runs on EVERY push to main never has to clone the repo's history.
 *
 * Exit 0: no parentless commits (or range empty / base missing → nothing to check).
 * Exit 1: one or more parentless commits found (prints them).
 * Exit 2: usage / git error.
 * Exit 3: base and head share NO merge-base, so the range is meaningless (every
 *         commit of head's history is "outgoing"). Either head is a rootless
 *         snapshot (task #209) or the local base ref is stale/foreign/shallow-cut.
 *         The caller must refresh the base ref and re-check (BRO-8968: this case
 *         used to overflow execFileSync's 1 MB buffer listing all ~364k commits,
 *         exit 2, and push-with-retry.sh read that as an orphan — 2 red
 *         collect-review-texts runs a week with no orphan anywhere).
 *
 * The pure detectors `findOrphanCommits(revListParentsOutput)` and
 * `findOrphanShasFromCompare(compareObj)` are exported for unit tests (CLAUDE.md §15).
 */

const fs = require('fs');
const { execFileSync } = require('child_process');

/**
 * Parse the output of `git rev-list --parents <range>` and return the SHAs of
 * commits that have NO parents. Each line is: "<commit> [<parent> ...]".
 * A line with a single field (just the commit hash) is a root/parentless commit.
 * @param {string} revListParentsOutput
 * @returns {string[]} parentless commit SHAs, in the order git listed them
 */
function findOrphanCommits(revListParentsOutput) {
  if (!revListParentsOutput) return [];
  const orphans = [];
  for (const rawLine of revListParentsOutput.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const fields = line.split(/\s+/);
    // fields[0] = the commit; fields[1..] = its parents. No parents → orphan.
    if (fields.length === 1) orphans.push(fields[0]);
  }
  return orphans;
}

/**
 * Given a parsed GitHub "compare" API response (or any object with a `.commits`
 * array whose items carry a `.parents` array), return the SHAs of commits that
 * have NO parents (root/parentless). The compare payload always includes an empty
 * `parents: []` for a root commit, so this needs no local git history.
 * @param {{commits?: Array<{sha?: string, parents?: unknown[]}>}} compareObj
 * @returns {string[]}
 */
function findOrphanShasFromCompare(compareObj) {
  const commits = compareObj && Array.isArray(compareObj.commits) ? compareObj.commits : [];
  const orphans = [];
  for (const c of commits) {
    if (!c || typeof c !== 'object') continue;
    // Only flag a GENUINE root (parents present and empty). A missing/malformed
    // parents field means we can't determine parentage → fail OPEN (skip), never
    // block a main push on a payload quirk.
    if (Array.isArray(c.parents) && c.parents.length === 0) {
      orphans.push(c.sha || '(unknown-sha)');
    }
  }
  return orphans;
}

function parseArgs(argv) {
  const out = {};
  for (const arg of argv) {
    const m = /^--([^=]+)=(.*)$/.exec(arg);
    if (m) out[m[1]] = m[2];
    else if (arg.startsWith('--')) out[arg.slice(2)] = true;
  }
  return out;
}

/** True when a raw `git cat-file commit` body has a parent header (unreadable → false: treat as orphan). */
function objectNamesParent(rawCommit) {
  if (rawCommit === null || rawCommit === undefined) return false;
  const header = String(rawCommit).split('\n\n')[0];
  return /^parent [0-9a-f]{40,64}$/m.test(header);
}

/** Resolve the (base, head) range from CLI flags. Returns null if unresolvable. */
function resolveRange(args) {
  if (args.range && typeof args.range === 'string' && args.range.includes('..')) {
    const [base, head] = args.range.split('..');
    return { base: base || '', head: head || 'HEAD' };
  }
  const base = args.base || args.before || '';
  const head = args.head || args.after || 'HEAD';
  if (!base) return null;
  return { base, head };
}

function gitOrNull(gitArgs) {
  try {
    // BRO-8968: 64 MB, not the 1 MB default — an overflow returns null (exit 2).
    return execFileSync('git', gitArgs, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    return null;
  }
}

/** CI path: detect orphans from a GitHub compare API payload (no git history). */
function runCompareJson(compareJsonPath) {
  let raw;
  try {
    raw = fs.readFileSync(compareJsonPath, 'utf8');
  } catch (e) {
    console.error(`check-orphan-commits: cannot read --compare-json file "${compareJsonPath}": ${e.message}`);
    process.exit(2);
  }
  if (!raw.trim()) {
    // Empty body = comparison had no commits (e.g. before===after). Nothing to check.
    console.log('check-orphan-commits: empty compare payload — nothing to check.');
    process.exit(0);
  }
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch (e) {
    console.error(`check-orphan-commits: --compare-json is not valid JSON: ${e.message}`);
    process.exit(2);
  }
  const orphans = findOrphanShasFromCompare(obj);
  if (orphans.length === 0) {
    console.log('check-orphan-commits: OK — no parentless commits in the pushed range (compare API).');
    process.exit(0);
  }
  console.error(
    `::error::check-orphan-commits: ${orphans.length} PARENTLESS (root) commit(s) pushed to main. ` +
      'A parentless commit in a push is a bug (a second repo root) — it doubles clone weight and ' +
      'corrupts per-file history. See task #209. Find the write path that produced a rootless commit ' +
      '(usually a shallow checkout feeding a rebase/merge/reset) and fix its checkout to fetch-depth: 0.'
  );
  for (const sha of orphans) console.error(`  parentless: ${sha}`);
  process.exit(1);
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args['compare-json']) {
    runCompareJson(args['compare-json']);
    return;
  }

  const range = resolveRange(args);

  if (!range) {
    console.error(
      'check-orphan-commits: no --range/--base given; nothing to check (pass --range=BASE..HEAD).'
    );
    process.exit(2);
  }

  // An all-zero "before" SHA is GitHub's marker for a brand-new branch / first
  // push — there is no meaningful range to diff, so skip (a new branch's history
  // is not a place we can distinguish a legitimately-shared root from a new one).
  if (/^0+$/.test(range.base)) {
    console.log('check-orphan-commits: base is the all-zero SHA (new branch) — skipping.');
    process.exit(0);
  }

  // If the base ref is not present locally (e.g. force-push rewrote it away),
  // fail open rather than crash — a missing base is not evidence of an orphan.
  if (!gitOrNull(['rev-parse', '--verify', '--quiet', `${range.base}^{commit}`])) {
    console.log(
      `check-orphan-commits: base ref "${range.base}" not found locally — skipping (fail-open).`
    );
    process.exit(0);
  }

  const spec = `${range.base}..${range.head}`;
  // BRO-8968: no common ancestor = the range is all of head's history. Report
  // it as its own state so the caller can refresh the base instead of reading
  // a buffer overflow as an orphan.
  if (gitOrNull(['merge-base', range.base, range.head]) === null) {
    const shallow = (gitOrNull(['rev-parse', '--is-shallow-repository']) || '').trim();
    console.error(
      `check-orphan-commits: ${range.base} and ${range.head} share no merge-base ` +
        `(is-shallow-repository=${shallow || 'unknown'}) — base ref stale/foreign/shallow-cut, or head is rootless. Cannot judge this range.`
    );
    process.exit(3);
  }
  // Only parentless commits matter, so ask git for just those (tiny output).
  const out = gitOrNull(['rev-list', '--parents', '--max-parents=0', spec]);
  if (out === null) {
    console.error(`check-orphan-commits: \`git rev-list --parents --max-parents=0 ${spec}\` failed.`);
    process.exit(2);
  }

  // A shallow-clone boundary commit LOOKS parentless to rev-list (its parents are
  // grafted away) but its object names parents: not an orphan.
  // Only in a shallow repo; an unreadable object stays an orphan (fail closed).
  const isShallow = (gitOrNull(['rev-parse', '--is-shallow-repository']) || '').trim() === 'true';
  const orphans = findOrphanCommits(out).filter((sha) => !(isShallow && objectNamesParent(gitOrNull(['cat-file', 'commit', sha]))));
  if (orphans.length === 0) {
    console.log(`check-orphan-commits: OK — no parentless commits in ${spec}.`);
    process.exit(0);
  }

  console.error(
    `::error::check-orphan-commits: ${orphans.length} PARENTLESS (root) commit(s) in ${spec}. ` +
      'A parentless commit inside a push range is a bug (a second repo root) — it doubles clone ' +
      'weight and corrupts per-file history. Root cause is usually a shallow checkout feeding a ' +
      'rebase/merge/reset path (see task #209). Do NOT push this.'
  );
  for (const sha of orphans) {
    const subj = (gitOrNull(['show', '-s', '--format=%s', sha]) || '').trim();
    console.error(`  parentless: ${sha}  ${subj}`);
  }
  process.exit(1);
}

if (require.main === module) {
  main();
}

module.exports = { findOrphanCommits, findOrphanShasFromCompare, resolveRange, parseArgs, objectNamesParent };
