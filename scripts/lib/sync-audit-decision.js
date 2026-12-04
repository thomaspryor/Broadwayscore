'use strict';
/**
 * scripts/lib/sync-audit-decision.js — the decision layer for
 * scripts/lib/sync-audit-checkout.sh (BRO-2314).
 *
 * WHY THIS EXISTS. The shared sync gate refused to run for six straight days
 * (2026-08-20 → 2026-08-26) and parked com.broadwayscore.predispatch-queue-audit
 * with it. Two separate defects, both of which live in a decision the shell was
 * making inline and untested:
 *
 *  1. WRONG BLOCKER SET. `git merge --ff-only` only refuses over a dirty path
 *     that the merge would actually have to write. The old classifier looked at
 *     EVERY dirty path in the tree, so an unrelated untracked job output
 *     (data/newsletter-drafts/sunday-review-*.log) — a path origin/main never
 *     touches, and therefore cannot block a fast-forward — was reported as the
 *     reason. Anyone reading the refusal snapshot chased the wrong file.
 *     ffBlockingPaths() intersects dirt with what origin actually moves.
 *
 *  2. NO RECOVERY FOR merge=union LEDGERS. The old script reset dirty
 *     regenerable data/audit/ snapshots but deliberately excluded *.jsonl,
 *     because those are real append-only data. Correct, but terminal:
 *     data/audit/stage-latency.jsonl and data/audit/scraper-spend-ledger.jsonl
 *     are appended by local jobs continuously AND moved by CI on origin/main
 *     many times a day, so the overlap is permanent and ff-only stayed blocked
 *     forever. This repo already declares the resolution for exactly those two
 *     files — `.gitattributes:19,41` mark them `merge=union`, with a header
 *     comment stating union is the lossless, sanctioned way to reconcile these
 *     bot-written append logs. classifyBlock() routes that case to a recovery
 *     stage instead of a refusal, and unionLedgerLines() is the line-level
 *     union the attribute describes.
 *
 * MEMBERSHIP IS NOT A HARDCODED LIST. The caller decides "is this path safe to
 * concatenate?" with `git check-attr merge -- <path>`, so .gitattributes stays
 * the single source of truth. A filename list here would drift from it — the
 * exact failure mode core-data-merge-registry.js:1-17 was created to end.
 *
 * Pure functions only — no fs, no git, no process. All git/IO lives in
 * sync-audit-checkout.sh. Tested by scripts/lib/sync-audit-checkout.test.mjs,
 * which require()s these functions rather than restating them (CLAUDE.md r15).
 */

// Reason vocabulary. Unchanged from the shell's original strings because
// scripts/lib/digest-snapshots.js:326 renders `reason` verbatim into the
// morning digest and tests/unit/digest-sync-refused-reporting.test.mjs pins
// that rendering — a new-for-the-sake-of-it string would silently change
// owner-facing copy. 'dirty-union-ledger' is the one addition, and it is a
// RECOVERY label, never written to a refusal snapshot.
const REASON_DIVERGED = 'diverged';
const REASON_OUTSIDE_AUDIT = 'dirty-outside-audit';
const REASON_JSONL_LEDGER = 'dirty-jsonl-ledger';
const REASON_UNRESOLVED = 'dirty-unresolved';
const REASON_UNION_LEDGER = 'dirty-union-ledger';
// A RECOVERY label, same contract as REASON_UNION_LEDGER (never written to a
// refusal snapshot — see the "can never reach a refusal snapshot" tests).
const REASON_DIVERGED_UNION_LEDGER = 'diverged-union-ledger';

const ACTION_REFUSE = 'refuse';
const ACTION_UNION_RECOVER = 'union-recover';
const ACTION_COMMIT_AND_REBASE = 'commit-and-rebase';
// BRO-3393. A RECOVERY label, same contract as the two above: never written
// to a refusal snapshot. Deliberately named for the operation it performs
// (a 3-way merge of origin/main), not "rebase-only": a rebase here would
// rewrite arbitrary local commits, including an unpushed session merge
// commit, which is the class of loss global CLAUDE.md records for
// 2026-07-26. A merge never rewrites local history and, unlike ff-only, DOES
// invoke .gitattributes merge drivers.
const ACTION_MERGE_ORIGIN = 'merge-origin';
const REASON_DIVERGED_CLEAN_TREE = 'diverged-clean-tree';

function toList(v) {
  if (!Array.isArray(v)) return [];
  return v.map((s) => String(s == null ? '' : s).trim()).filter(Boolean);
}

/**
 * The dirty paths that can actually block `git merge --ff-only origin/main`.
 *
 * A fast-forward rewrites only the paths that differ between HEAD and
 * origin/main; a dirty path outside that set is simply carried across
 * untouched (verified empirically, and it is why the checkout survives a
 * dirty ledger on days CI happens not to move it).
 *
 * `originChangedPaths` must come from `git diff --name-only HEAD origin/main`,
 * which DOES list a path origin adds even when the local copy of it is
 * untracked — that case (untracked file origin is about to create) blocks
 * ff-only too, and dropping it here would reintroduce the "misreported as
 * diverged" bug that scripts/lib/sync-audit-checkout.test.sh case 7 guards.
 * `dirtyPaths` must therefore come from `git status --porcelain -uall`, not
 * from `git diff`, so untracked paths are present on both sides.
 */
function ffBlockingPaths({ dirtyPaths = [], originChangedPaths = [] } = {}) {
  const changed = new Set(toList(originChangedPaths));
  const seen = new Set();
  const out = [];
  for (const p of toList(dirtyPaths)) {
    if (!changed.has(p) || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

/**
 * Which dirty paths may the union-ledger recovery stages touch?
 *
 * sync-audit-checkout.sh gathers one fact per dirty path:
 *   { path, tracked, inWorktree, mergeAttr }
 * A path qualifies only when ALL hold:
 *   - tracked: `git checkout HEAD -- <p>` needs something to restore.
 *   - *.jsonl and merge=union: union is lossless only for append-only event
 *     logs. .gitattributes also marks tests/unit-test-manifest.txt union,
 *     and a union there resurrects lines origin deleted on purpose.
 *   - inWorktree (BRO-3441): the file exists on disk. A ledger that is
 *     tracked but missing from the worktree is a pending DELETION, not an
 *     append. commit-and-rebase would `git add` it, commit the deletion, and
 *     when the rebase then fails the deletion commit is stranded locally; the
 *     job recreates the ledger as untracked next tick and every run after
 *     refuses with no recovery message. A missing ledger refuses here
 *     instead, with the deletion still uncommitted for a human to see.
 *
 * @param {{path: string, tracked: boolean, inWorktree: boolean, mergeAttr: string}[]} facts
 * @returns {string[]} the qualifying paths, input order kept
 */
function unionLedgerCandidates(facts = []) {
  return (Array.isArray(facts) ? facts : [])
    .filter((f) => f && typeof f.path === 'string' && f.path
      && f.tracked === true
      && f.inWorktree === true
      && f.path.endsWith('.jsonl')
      && f.mergeAttr === 'union')
    .map((f) => f.path);
}

/**
 * May a successful recovery push what it left ahead of origin/main (BRO-3405)?
 *
 * Only when everything ahead is the recovery's own ledger output: at least
 * one non-merge commit, and every path those commits touch is a *.jsonl
 * merge=union ledger. Anything else ahead (a session's unpushed work, a
 * stray code commit) is never pushed from here; sessions land through the
 * land/** gates, and pushing their work from a launchd tick would bypass
 * them. Merge commits are excluded from `touched` by the caller (`rev-list
 * --no-merges`): the merge-origin recovery's own merge brings in nothing but
 * origin/main, and any other merge's side commits are non-merge commits that
 * still have to pass this check.
 *
 * @param {number} commitCount  non-merge commits in origin/main..HEAD
 * @param {{path: string, mergeAttr: string}[]} touched  every path they touch
 * @returns {boolean}
 */
function recoveryPushAllowed({ commitCount = 0, touched = [] } = {}) {
  const list = Array.isArray(touched) ? touched : [];
  if (!(Number(commitCount) > 0) || !list.length) return false;
  return list.every((t) => t && typeof t.path === 'string'
    && t.path.endsWith('.jsonl') && t.mergeAttr === 'union');
}

/**
 * What should the sync gate do about a still-blocked fast-forward?
 *
 * @param {string[]} blockingPaths   output of ffBlockingPaths()
 * @param {number}   aheadCount      `git rev-list --count origin/main..HEAD`
 * @param {number}   behindCount     `git rev-list --count HEAD..origin/main`
 * @param {string[]} unionMergePaths blocking paths unionLedgerCandidates()
 *                                   accepted (tracked, on disk, *.jsonl,
 *                                   `merge=union` in .gitattributes).
 *                                   Untracked paths must never appear here:
 *                                   `git checkout HEAD -- <p>` cannot restore
 *                                   a path HEAD does not contain, so the
 *                                   recovery stage has nothing to roll back to.
 * @param {string[]} gitMergeUnsafePaths ledgers (smart-ledger-merge.js) that both
 *                                   our commits and origin changed differently
 * @returns {{action: string, reason: string, blockingPaths: string[], unionPaths: string[]}}
 */
function classifyBlock({ blockingPaths = [], aheadCount = 0, behindCount = 0, unionMergePaths = [], gitMergeUnsafePaths = [] } = {}) {
  const blocking = toList(blockingPaths);
  const unionSet = new Set(toList(unionMergePaths).filter((p) => blocking.includes(p)));
  const unionPaths = blocking.filter((p) => unionSet.has(p));
  const base = { blockingPaths: blocking, unionPaths };

  // A local commit origin does not have is not a dirty-file problem, and
  // `git merge --ff-only` can never fix it — but it is NOT automatically
  // unrecoverable (BRO-3212). If every path currently blocking a fast-forward
  // is a tracked, union-safe append-only ledger, the divergence itself is
  // resolvable the same way any two branches that only touch an
  // append-only log resolve: commit the local ledger changes and rebase onto
  // origin/main, letting the `merge=union` attribute auto-resolve the ledger
  // the way it already does for `git merge` (BRO-2314's step 3 only ever
  // tried `git merge --ff-only`, which never invokes a merge driver — a real
  // 3-way merge/rebase does). Before this, a checkout that was one commit
  // ahead purely because of its own ledger append refused FOREVER: the
  // ledger regenerates continuously, so "diverged" was permanent, not a
  // transient state that the next tick could clear on its own.
  //
  // Still refuses unconditionally when even one blocker is NOT union-safe —
  // a real content conflict on a non-ledger file needs a human, and rebasing
  // over it would be exactly the "let the merge machinery paper over it"
  // failure mode this whole gate exists to prevent.
  if (Number(aheadCount) > 0) {
    // BRO-2498: any rebase or merge of a diverged checkout replays our commits
    // through git's line-union driver, which cannot call the registered merge
    // function and would double a same-date row. gitMergeUnsafePaths are the
    // such ledgers both sides changed to different content; refuse.
    if (toList(gitMergeUnsafePaths).length) {
      return { ...base, action: ACTION_REFUSE, reason: REASON_DIVERGED };
    }
    if (blocking.length && unionPaths.length === blocking.length) {
      return { ...base, action: ACTION_COMMIT_AND_REBASE, reason: REASON_DIVERGED_UNION_LEDGER };
    }
    // Ahead, behind, and NOTHING dirty that origin also moves (BRO-3393).
    // This used to be the terminal case - "no file to blame and no union to
    // attempt, genuine unresolvable divergence" - and it is the exact
    // opposite: it is the most resolvable state this function ever sees.
    // Nothing is in the way; a plain 3-way merge of origin/main lands it.
    //
    // It is also the state BRO-3212's own commit-and-rebase recovery LEAVES
    // BEHIND when its rebase fails: that branch commits the ledgers, aborts
    // the rebase, and says "ledger commit preserved locally for the next run
    // to carry forward" - but no mechanism to carry it forward existed, so
    // the checkout refused forever after. Verified on this machine:
    // 2026-09-14 18:30:03 ledger commit, 18:30:04 rebase abort, and every
    // sync-gated launchd job refused for the next 17.5 hours, including the
    // 07:30 morning digest.
    //
    // behindCount > 0 is required, not cosmetic: the no-blocker branch below
    // also catches a fetch/ref problem (origin/main unreadable or unmoved),
    // and merging in that state would be acting on a ref we have no reason
    // to trust (second-opinion finding, BRO-3393).
    if (!blocking.length && Number(behindCount) > 0) {
      return { ...base, action: ACTION_MERGE_ORIGIN, reason: REASON_DIVERGED_CLEAN_TREE };
    }
    return { ...base, action: ACTION_REFUSE, reason: REASON_DIVERGED };
  }

  // Nothing dirty that origin also moves, yet ff-only still failed: there is
  // no file to blame, so this is real divergence (or a fetch/ref problem).
  if (!blocking.length) return { ...base, action: ACTION_REFUSE, reason: REASON_DIVERGED };

  if (unionPaths.length === blocking.length) {
    return { ...base, action: ACTION_UNION_RECOVER, reason: REASON_UNION_LEDGER };
  }

  // Refusal reasons are derived from the BLOCKING paths only — that is fix #1.
  // Order matches the original shell classifier so the digest copy is stable.
  const unrecoverable = blocking.filter((p) => !unionSet.has(p));
  if (unrecoverable.some((p) => !p.startsWith('data/audit/'))) {
    return { ...base, action: ACTION_REFUSE, reason: REASON_OUTSIDE_AUDIT };
  }
  if (unrecoverable.some((p) => p.endsWith('.jsonl'))) {
    return { ...base, action: ACTION_REFUSE, reason: REASON_JSONL_LEDGER };
  }
  return { ...base, action: ACTION_REFUSE, reason: REASON_UNRESOLVED };
}

/**
 * Line-level union of an append-only ledger — the `merge=union` attribute's
 * semantics, applied by hand because a fast-forward never invokes a merge
 * driver (it rewrites the path wholesale, which is why a dirty ledger blocks
 * it in the first place).
 *
 * baseLines MUST be the post-merge (origin) content and extraLines the saved
 * local copy, NOT the other way round. stage-latency.js's rotateIfNeeded()
 * drops from the FRONT and keeps the newest tail (provider-telemetry.js's
 * trimLedgerLines now keeps the newest rows by ts, which is order-safe
 * either way), so the locally-appended rows have to land at the END or
 * the very next append would trim away exactly the rows we just rescued.
 * This is deliberately the OPPOSITE order from merge-scraper-spend-ledger.js's
 * ours-first rule, which merges committed snapshots where no trim follows.
 *
 * The key is the whole line, matching merge-scraper-spend-ledger.js:23-28
 * ("the natural key is the FULL serialized record"): two rows collapse only
 * when every byte matches, which is the read-the-same-write-twice case, and
 * two genuinely different calls survive because some field always differs.
 * Done at line level rather than by reusing mergeScraperSpendLedger() so a
 * 153k-line ledger is never parsed and re-serialised — that would rewrite the
 * formatting of every untouched row into one enormous diff.
 *
 * The result is a strict SUPERSET of baseLines, so whoever commits the ledger
 * next adds rows and deletes none.
 */
function unionLedgerLines(baseLines, extraLines) {
  const base = Array.isArray(baseLines) ? baseLines : [];
  const extra = Array.isArray(extraLines) ? extraLines : [];
  const merged = base.slice();
  const seen = new Set(base);
  let added = 0;
  // Distinct non-empty saved rows: what the union can be held to. A saved
  // ledger with internal duplicate rows (scraper-spend-ledger had 243) dedups
  // below its raw line count, which unionIsSafe must not read as data loss.
  const extraUnique = new Set(extra.filter((l) => l !== '')).size;
  for (const line of extra) {
    if (line === '' || seen.has(line)) continue;
    seen.add(line);
    merged.push(line);
    added += 1;
  }
  return { merged, stats: { base: base.length, added, total: merged.length, extraUnique } };
}

/**
 * Drop a torn trailing line from a saved ledger copy.
 *
 * The local copy is taken with `cp` while other processes may be mid-append
 * (stage-latency.js appends with a raw appendFileSync and takes no lock), so
 * the last line can be a half-written record. Persisting that through the
 * union would commit a corrupt row into a file that reconcile-merged-json.js's
 * parseJsonlLines() refuses to reconcile at all.
 *
 * Deliberately narrow: only the LAST non-empty line, only when it fails to
 * parse as JSON, and only when at least one earlier line does parse — so a
 * ledger that is legitimately not JSON-per-line is passed through untouched
 * rather than silently emptied.
 */
function stripTornTrailingLine(lines) {
  const arr = Array.isArray(lines) ? lines.slice() : [];
  let last = arr.length - 1;
  while (last >= 0 && arr[last] === '') last -= 1;
  if (last < 1) return { lines: arr, dropped: null };
  if (parsesAsJson(arr[last])) return { lines: arr, dropped: null };
  const anyEarlierParses = arr.slice(0, last).some((l) => l !== '' && parsesAsJson(l));
  if (!anyEarlierParses) return { lines: arr, dropped: null };
  const dropped = arr[last];
  arr.splice(last, 1);
  return { lines: arr, dropped };
}

function parsesAsJson(line) {
  try { JSON.parse(line); return true; } catch { return false; }
}

/**
 * Post-union safety assertion. The union must never shrink either side; if it
 * somehow does, the caller restores its verbatim backup and refuses rather
 * than writing a file with fewer rows than it started with.
 */
function unionIsSafe({ mergedCount = 0, baseCount = 0, extraCount = 0 } = {}) {
  return Number(mergedCount) >= Math.max(Number(baseCount), Number(extraCount));
}

/**
 * The rows the LOCAL side actually appended (BRO-7713).
 *
 * The union-recovery stage used to union the WHOLE saved local file onto
 * origin's version. That is only lossless for a ledger that never deletes a
 * row. stage-latency.jsonl rotates (keeps its newest 20 MB once it passes 40
 * MB), and CI commits the rotated copy; the Mac still held every rotated-away
 * row, so each tick's union put them all back. The Mac copy only ever grew:
 * 196 MB and 1,138,871 rows that existed nowhere on origin by 2026-11-17, and
 * the ledger could never fast-forward again once anything else was dirty.
 *
 * A row the pre-fast-forward HEAD already had is ORIGIN's row, so origin's
 * current version is authoritative for it (kept if origin kept it, gone if
 * origin rotated or pruned it). Only rows HEAD never had are local appends
 * that need restoring. Whole-line match, the same key unionLedgerLines uses.
 *
 * @param {string[]} savedLines  the dirty local copy, as saved before cleaning
 * @param {string[]|null} headLines  that ledger at the pre-fast-forward HEAD;
 *   null = unknown (no HEAD copy available), which keeps every saved row
 * @returns {string[]} savedLines minus every row present in headLines, order kept
 */
function localDeltaLines(savedLines, headLines) {
  const saved = Array.isArray(savedLines) ? savedLines : [];
  if (!Array.isArray(headLines)) return saved.slice();
  const head = new Set(headLines);
  return saved.filter((l) => !head.has(l));
}

/**
 * Dirty npm lockfiles the sync gate may restore to HEAD (BRO-7713).
 *
 * A package-lock.json rewritten by a local `npm install` (a different npm
 * version drops `"dev": true` and the optional platform entries) is churn,
 * not work: nobody commits from the shared main checkout, and origin moves
 * the lockfile on every dependency bump, so the churn blocked every
 * fast-forward for hours. It is regenerable ONLY when the sibling
 * package.json is clean. A dirty package.json means someone changed the
 * dependency set on purpose and the lockfile belongs to that change, so it
 * is left alone and the ordinary refusal names it. Also only when origin/main
 * actually moves the lockfile: otherwise it cannot be what blocks the
 * fast-forward, and a lockfile-only edit (`npm update`, `npm audit fix`)
 * has no reason to be touched (BRO-7713 review).
 *
 * @param {string[]} dirtyPaths  `git status --porcelain -uall` paths (staged + unstaged + untracked)
 * @param {string[]} [untrackedPaths]  the untracked subset; an untracked lockfile has no HEAD copy
 * @param {string[]} [originChangedPaths]  `git diff --name-only HEAD origin/main`; omitted = none
 * @returns {string[]} lockfile paths safe to `git checkout HEAD --`
 */
function lockfileChurnPaths(dirtyPaths = [], untrackedPaths = [], originChangedPaths = []) {
  const dirty = new Set(toList(dirtyPaths));
  const untracked = new Set(toList(untrackedPaths));
  const originChanged = new Set(toList(originChangedPaths));
  const out = [];
  for (const p of dirty) {
    if (p !== 'package-lock.json' && !p.endsWith('/package-lock.json')) continue;
    if (untracked.has(p) || !originChanged.has(p)) continue;
    const pkg = p.slice(0, -'package-lock.json'.length) + 'package.json';
    if (dirty.has(pkg)) continue;
    out.push(p);
  }
  return out.sort();
}

/**
 * BRO-8758: dirty CI-single-writer aggregates the sync may reset to HEAD.
 *
 * data/audit/provider-spend-daily.jsonl and scraper-spend-daily-agg.jsonl are
 * rewritten whole by CI (same-day REPLACE) and are not merge=union, so a local
 * rewrite that origin also moved made classifyBlock() refuse with
 * dirty-jsonl-ledger on every tick until a human reset them (2026-12-03, 30+
 * min of refused launchd syncs). CI recomputes their rows from provider
 * billing APIs, so the local copy is never the only copy of anything.
 *
 * Returns the paths in `aggregatePaths` (audit-ledger-merge-attrs.js
 * CI_SINGLE_WRITER_AGGREGATES) that are dirty, tracked (not untracked) and
 * moved by origin/main. A dirty aggregate origin did not move cannot block a
 * fast-forward and is left alone. Same shape as lockfileChurnPaths().
 */
function ciAggregateResetPaths({ dirtyPaths = [], untrackedPaths = [], originChangedPaths = [], aggregatePaths = [] } = {}) {
  const dirty = new Set(toList(dirtyPaths));
  const untracked = new Set(toList(untrackedPaths));
  const originChanged = new Set(toList(originChangedPaths));
  return [...new Set(toList(aggregatePaths))]
    .filter((p) => dirty.has(p) && !untracked.has(p) && originChanged.has(p))
    .sort();
}

module.exports = {
  ciAggregateResetPaths,
  localDeltaLines,
  lockfileChurnPaths,
  ffBlockingPaths,
  classifyBlock,
  unionLedgerCandidates,
  recoveryPushAllowed,
  unionLedgerLines,
  stripTornTrailingLine,
  unionIsSafe,
  ACTION_REFUSE,
  ACTION_UNION_RECOVER,
  ACTION_COMMIT_AND_REBASE,
  ACTION_MERGE_ORIGIN,
  REASON_DIVERGED,
  REASON_OUTSIDE_AUDIT,
  REASON_JSONL_LEDGER,
  REASON_UNRESOLVED,
  REASON_UNION_LEDGER,
  REASON_DIVERGED_UNION_LEDGER,
  REASON_DIVERGED_CLEAN_TREE,
};
