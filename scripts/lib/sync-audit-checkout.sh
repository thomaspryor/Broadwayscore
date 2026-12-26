#!/usr/bin/env bash
# scripts/lib/sync-audit-checkout.sh — shared "am I fresh?" gate for
# launchd-scheduled jobs that share this checkout with GitHub Actions CI
# commits (task #732).
#
# THE BUG THIS CLOSES: a degraded run (missing secret, timeout, crash mid-
# write) can leave a TRUNCATED data/audit/*.json snapshot behind. That dirty
# file then blocks the next job's `git merge --ff-only origin/main`. If the
# caller swallows that failure with `|| echo "...running with local code"`,
# the job silently proceeds on STALE code — and being stale, is itself more
# likely to write another degraded snapshot, re-dirtying the tree. One bad
# run guarantees the next is bad too; local main drifted 269 commits behind
# origin this way before it was caught.
#
# What this script does instead:
#   1. Fetch + attempt a fast-forward merge to origin/main.
#   2. On failure, reset ONLY dirty data/audit/ files that are NOT *.jsonl.
#      Those .jsonl files are append-only ledgers that can hold both a local
#      AND an origin-side append; discarding the local side loses real data.
#      The full-file JSON snapshots under data/audit/ are safe to discard —
#      the next audit run regenerates them from scratch. Then retry the
#      merge.
#   3. If it STILL can't fast-forward, work out which dirty paths can even
#      block a fast-forward — only the ones origin/main actually moves — and
#      if every one of them is a tracked ledger declared `merge=union` in
#      .gitattributes, union-recover it: save it, clean it, fast-forward,
#      then union the saved rows back on top of origin's version (BRO-2314).
#   4. If the checkout is DIVERGED (a local commit origin lacks, so ff-only
#      can never succeed) but every path still blocking is that same kind of
#      union-safe ledger, commit the dirty ledger(s) `[skip ci]` and
#      `git rebase origin/main` — a real 3-way merge, unlike ff-only, DOES
#      invoke the `merge=union` driver, so the ledger conflict auto-resolves
#      (BRO-3212). Abort and fall through to step 5 on any other rebase
#      failure.
#   5. Otherwise FAIL LOUDLY (exit 1) instead of letting the caller fall
#      through to stale code, naming the file that actually blocked the merge.
#      Callers that chain with `&&` (the launchd inline pattern) get this for
#      free.
#
# WHY STEP 3 EXISTS (BRO-2314): step 2 deliberately never resets a *.jsonl,
# because those are append-only ledgers holding real local rows. Correct, but
# terminal — data/audit/stage-latency.jsonl and scraper-spend-ledger.jsonl are
# appended by local jobs continuously AND moved by CI on origin/main many
# times a day, so ff-only stayed blocked permanently and this gate refused
# every single run for six days (2026-08-20 → 2026-08-26), parking
# com.broadwayscore.predispatch-queue-audit and backlog-drain with it. The
# refusal was even rendered in the morning digest and went unactioned, so more
# alerting was never the fix. Both of those files are already declared
# `merge=union` in .gitattributes precisely because concatenating both sides
# is the lossless resolution for a bot-written append log; step 3 applies that
# same resolution at the point a fast-forward needs it, since a fast-forward
# rewrites the path wholesale and never invokes a merge driver.
#
# WHY STEP 4 EXISTS (BRO-3212): step 3's recovery only ever attempts
# `git merge --ff-only`, which by definition cannot land when the checkout is
# genuinely diverged (aheadCount > 0) — so classifyBlock refused unconditionally
# whenever a local commit existed, EVEN if the only paths that commit touched
# were the same union-safe ledgers step 3 already knows how to reconcile. A
# launchd checkout that appends to a ledger and commits it locally (or is left
# one commit ahead by an interrupted recovery) is diverged in exactly that
# harmless way, and the ledgers regenerate every tick — so the refusal never
# cleared on its own. digest/predispatch-queue-audit/linear-drain-parked/
# weekly-retro/bro1794-merge3 all accumulated divergence for days this way,
# reflected in every Morning Digest as "didn't update overnight" since
# ~2026-09-06. Step 4 commits the dirty ledger(s) so they stop being loose
# working-tree state, then `git rebase origin/main` — a real 3-way merge DOES
# invoke `.gitattributes` merge drivers (unlike ff-only), so the `merge=union`
# ledger conflict auto-resolves the same way `git merge` already handles it.
# Any other rebase failure aborts back to the pre-rebase state and falls
# through to the ordinary loud refusal — this only ever short-circuits the
# case that was ALWAYS safe to resolve, never a genuine content conflict.
#
# WHAT PUSHES THE RESULTING COMMIT (BRO-3405, replacing BRO-3212's "never
# pushes"): after either recovery succeeds, push_recovered_checkout() pushes
# HEAD via push-with-retry.sh, but ONLY when every non-merge commit ahead of
# origin/main touches nothing but merge=union *.jsonl ledgers
# (recoveryPushAllowed() in sync-audit-decision.js). A session's unpushed
# work is never pushed from here. The push is best-effort: a failure leaves
# the same benign ahead-of-origin state as before and the gate still exits 0.
# Without it the ledger commit waited for an unrelated session to push it
# (one sat local-only for 17.5h on 2026-09-14), and every origin move made
# the checkout diverge again, one extra local merge per tick.
#
# Concurrency: this repo runs many launchd jobs and worktree sessions that
# touch the SAME checkout, and merge-worktree-to-main.sh already established
# the convention of serializing mutating git ops here via push-mutex.sh
# (task #556, incidents #208/#543/#546). The reset+merge sequence below is
# mutating (git checkout on data/audit/ paths), so it acquires the same
# mutex — fail-open on timeout, same as every other caller.
#
# Usage: bash scripts/lib/sync-audit-checkout.sh [repo-dir]
# Exits 0 (already fresh, or recovered) or 1 (blocked — investigate).
#
# VISIBLE ALERT (task #1563 review finding): the refusal branch used to only
# print `::error::` lines to a bare `/tmp/<job>-launchd.log` — every other
# Mac-local launchd job in this repo treats that as equivalent to nobody
# looking (health-check.js:3371, check-claude-auth-health.js:92,
# backlog-drain.js:542, reconcile-dead-completions.js:190 all write a
# monitored data/audit/ snapshot instead of relying on a log tail), so a
# refusal here was just as silent as the bug this script exists to fix. On
# refuse, this writes data/audit/sync-refused-<tag>.json (gitignored,
# Mac-local); send-morning-digest.js renders a block for any snapshot found.
# Cleared on every successful run (clean or recovered) so a stale refusal
# doesn't read as "still blocked" forever after the next tick succeeds.
set -uo pipefail

REPO_DIR="${1:-$(pwd)}"
TAG="${SYNC_TAG:-sync-audit-checkout}"
SNAPSHOT_FILE="data/audit/sync-refused-${TAG}.json"

cd "$REPO_DIR" || { echo "::error::[$TAG] cannot cd to $REPO_DIR"; exit 1; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# SELF-UPDATE (BRO-4146, owner-approved 2026-10-09): this script runs from the
# checkout it syncs, so a checkout it cannot fast-forward also keeps running
# the OLD copy of this script, and a fix to the sync logic can never reach it.
# In October 2026 the Mac sat 2,500+ commits behind for days on a dirty .pyc
# that a later version would have cleared; only someone at the Mac could
# unstick it. So before touching anything, run origin/main's copy instead
# whenever it differs. origin/main is whatever the previous tick fetched (at
# most one interval old), so this needs no extra network call, and it is the
# same code a successful fast-forward would run next tick. Any failure (no
# origin/main yet, a file missing there, a syntax error) falls back to this
# copy. SYNC_SELF_UPDATED stops a second hop. Trade-off: an unpushed local
# edit to these four files is ignored in favour of origin/main's copy; to
# test a local edit, run it with SYNC_SELF_UPDATED=1.
if [ -z "${SYNC_SELF_UPDATED:-}" ] && git rev-parse -q --verify origin/main >/dev/null 2>&1; then
  _fresh_dir=$(mktemp -d "${TMPDIR:-/tmp}/sync-audit-fresh.XXXXXX" 2>/dev/null) || _fresh_dir=""
  _fresh_ok=0
  if [ -n "$_fresh_dir" ]; then
    _fresh_ok=1
    for _f in sync-audit-checkout.sh push-mutex.sh sync-audit-decision.js audit-ledger-merge-attrs.js; do
      git show "origin/main:scripts/lib/$_f" > "$_fresh_dir/$_f" 2>/dev/null || { _fresh_ok=0; break; }
    done
    if [ "$_fresh_ok" -eq 1 ] && ! bash -n "$_fresh_dir/sync-audit-checkout.sh" 2>/dev/null; then
      _fresh_ok=0
    fi
  fi
  if [ "$_fresh_ok" -eq 1 ] && { ! cmp -s "$_fresh_dir/sync-audit-checkout.sh" "$SCRIPT_DIR/sync-audit-checkout.sh" \
       || ! cmp -s "$_fresh_dir/push-mutex.sh" "$SCRIPT_DIR/push-mutex.sh" \
       || ! cmp -s "$_fresh_dir/sync-audit-decision.js" "$SCRIPT_DIR/sync-audit-decision.js" \
       || ! cmp -s "$_fresh_dir/audit-ledger-merge-attrs.js" "$SCRIPT_DIR/audit-ledger-merge-attrs.js"; }; then
    echo "[$TAG] this checkout's sync script differs from origin/main's; running origin/main's copy"
    SYNC_SELF_UPDATED=1 SYNC_FRESH_DIR="$_fresh_dir" exec bash "$_fresh_dir/sync-audit-checkout.sh" "$(pwd)"
  fi
  [ -n "$_fresh_dir" ] && rm -rf "$_fresh_dir"
fi

# smart-ledger-merge.js is NOT among the three files the self-update copies
# (it requires core-data-merge-registry.js and more), so in a self-updated run
# "$SCRIPT_DIR/smart-ledger-merge.js" does not exist. Every require of it then
# failed: union recovery fell back to a verbatim restore and refused, and the
# BRO-2498 git-merge-unsafe ledger list came back EMPTY, silently allowing the
# rebase it exists to block (BRO-7713 review). Use the checkout's copy then.
SMART_LIB_PATH="$SCRIPT_DIR/smart-ledger-merge.js"
[ -f "$SMART_LIB_PATH" ] || SMART_LIB_PATH="$(pwd)/scripts/lib/smart-ledger-merge.js"
# audit-ledger-merge-attrs.js (BRO-8758, dependency-free) joined the
# self-update bundle above, but an OLDER copy of this script copies only three
# files before exec'ing origin/main's, so on that first hop it is missing from
# $SCRIPT_DIR. The checkout's copy would be the stale pre-fix one, so read
# origin/main's instead; if even that fails the CI-aggregate reset below just
# warns and skips.
ATTRS_LIB_PATH="$SCRIPT_DIR/audit-ledger-merge-attrs.js"
# Written into SYNC_FRESH_DIR, which the EXIT trap already removes.
if [ ! -f "$ATTRS_LIB_PATH" ]; then
  if [ -n "${SYNC_FRESH_DIR:-}" ] && [ -d "$SYNC_FRESH_DIR" ] \
     && git show "origin/main:scripts/lib/audit-ledger-merge-attrs.js" > "$SYNC_FRESH_DIR/audit-ledger-merge-attrs.js" 2>/dev/null; then
    ATTRS_LIB_PATH="$SYNC_FRESH_DIR/audit-ledger-merge-attrs.js"
  else
    ATTRS_LIB_PATH="$(pwd)/scripts/lib/audit-ledger-merge-attrs.js"
  fi
fi

# shellcheck source=scripts/lib/push-mutex.sh
source "$SCRIPT_DIR/push-mutex.sh"
push_mutex_acquire

# POST-SYNC (BRO-5085): after a SUCCESSFUL checkout-sync tick only, retire the
# launchd jobs listed in config/mac-retired.json and post the applied-sha
# heartbeat the cloud reads. Runs from the trap so it covers every `exit 0`
# path below, after the mutex is released, from the repo root (so it is the
# just-fast-forwarded copy even when this script is origin/main's tmp copy).
# Other SYNC_TAG callers chain their own job after this script and must not
# pay for it. Never changes the exit code. Second opinion 2026-10-12: PASS.
run_checkout_sync_post() {
  [ "$TAG" = checkout-sync ] && [ -f scripts/checkout-sync-post.js ] || return 0
  perl -e 'alarm shift; exec @ARGV or die "exec: $!"' 180 node scripts/checkout-sync-post.js \
    || echo "[$TAG] checkout-sync-post.js failed or timed out (non-fatal)"
}
# BRO-7171: publish the Mac's owner-digest spool (owner-alert-router queues
# there off CI, because this script resets the tracked queue file) into
# origin's queue. Every checkout-sync tick, refused or not: it never touches
# the working tree (plumbing commit), so a stale or dirty checkout does not
# stop alerts reaching the digest. Never changes the exit code.
run_digest_spool_flush() {
  [ "$TAG" = checkout-sync ] && [ -f scripts/lib/alert-digest-spool.js ] || return 0
  perl -e 'alarm shift; exec @ARGV or die "exec: $!"' 300 node scripts/lib/alert-digest-spool.js flush \
    || echo "[$TAG] alert-digest-spool flush failed or timed out (non-fatal; rows stay spooled)"
}
# BRO-8511: publish the Mac's scraper-spend ledger rows (launchd jobs append
# them to this checkout's working-tree ledger, which nothing else commits in
# steady state, so the daily billing reconciliation saw their spend as
# unattributed and filed "ledger explains only N%" cards). Same shape as the
# spool flush above: every checkout-sync tick, refused or not, plumbing commit,
# never touches the working tree, never changes the exit code.
run_scraper_spend_flush() {
  [ "$TAG" = checkout-sync ] || return 0
  # A refused sync can run this (origin's) copy against an older checkout
  # that predates the helper: say so instead of skipping silently.
  [ -f scripts/lib/scraper-spend-local-flush.js ] \
    || { echo "::warning::[$TAG] scraper-spend ledger flush skipped: checkout predates scripts/lib/scraper-spend-local-flush.js"; return 0; }
  # 900s: above publishComputed's worst case at attempts=2 (2 x (180s fetch + 180s push) + backoff).
  perl -e 'alarm shift; exec @ARGV or die "exec: $!"' 900 node scripts/lib/scraper-spend-local-flush.js flush \
    || echo "[$TAG] scraper-spend ledger flush failed or timed out (non-fatal; rows stay in the working tree for the next tick)"
}
trap '_rc=$?; push_mutex_release; [ -n "${SYNC_FRESH_DIR:-}" ] && rm -rf "$SYNC_FRESH_DIR"; run_digest_spool_flush; run_scraper_spend_flush; [ "$_rc" -eq 0 ] && run_checkout_sync_post; exit $_rc' EXIT

write_refused_snapshot() {
  local reason="$1" dirty="$2" blocking="${3:-}"
  local behind
  behind=$(git rev-list --count HEAD..origin/main 2>/dev/null || echo 0)
  local node_err
  node_err=$(TAG="$TAG" REASON="$reason" DIRTY="$dirty" BLOCKING="$blocking" BEHIND="$behind" SNAPSHOT_FILE="$SNAPSHOT_FILE" node -e '
    const fs = require("fs");
    fs.mkdirSync("data/audit", { recursive: true });
    const payload = {
      tag: process.env.TAG,
      at: new Date().toISOString(),
      reason: process.env.REASON,
      behindCount: Number(process.env.BEHIND || 0),
      dirtyFiles: (process.env.DIRTY || "").split("\n").filter(Boolean),
      // The subset of dirtyFiles that origin/main actually moves, i.e. the
      // ONLY files that can block a fast-forward (BRO-2314). dirtyFiles is
      // kept as-is because digest-snapshots.js and its test read the old
      // payload shape; blockingFiles is the one you investigate.
      blockingFiles: (process.env.BLOCKING || "").split("\n").filter(Boolean),
    };
    fs.writeFileSync(process.env.SNAPSHOT_FILE, JSON.stringify(payload, null, 2) + "\n");
  ' 2>&1) || echo "::error::[$TAG] failed to write $SNAPSHOT_FILE (the alert itself failed): $node_err"
}

clear_refused_snapshot() {
  rm -f "$SNAPSHOT_FILE" 2>/dev/null || true
}

# BRO-4141 (W1): every step below — self-healing an interrupted rebase/merge,
# replaying ledger backups, fast-forward, rebase — mutates whatever branch is
# checked out. This runs unattended every 30 min (checkout-sync.plist), so if
# a session ever leaves ~/Broadwayscore on a feature branch (possibly mid-
# conflict-resolution), touching it would destroy their work. Refuse BEFORE
# any mutation unless the checkout is on main. Mid-rebase HEAD is detached,
# so read the branch being rebased from the rebase state dir.
CUR_BRANCH=$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)
if [ -z "$CUR_BRANCH" ]; then
  for d in rebase-merge rebase-apply; do
    hn="$(git rev-parse --git-path "$d/head-name" 2>/dev/null)"
    [ -f "$hn" ] && CUR_BRANCH="$(sed 's#^refs/heads/##' "$hn")" && break
  done
fi
CUR_BRANCH="${CUR_BRANCH:-(detached)}"
if [ "$CUR_BRANCH" != "main" ]; then
  echo "::error::[$TAG] checkout is on '$CUR_BRANCH', not main — refusing to sync (would move a non-main branch)"
  write_refused_snapshot "not-on-main:$CUR_BRANCH" "" ""
  exit 1
fi

# ── merge=union ledger recovery scaffolding (BRO-2314) ───────────────────────
# Backups of a dirty append-only ledger, taken for the few hundred ms the
# ledger has to be clean for `git merge --ff-only` to run. They live under the
# GIT COMMON DIR, deliberately NOT under data/audit/, for two reasons:
#   * this script's own untracked-snapshot cleanup above `rm -f`s every
#     untracked non-jsonl path under data/audit/, which would delete the very
#     backup that crash recovery depends on — with green tests, because the
#     tests would never crash;
#   * it is outside every worktree, so it can never itself become a new
#     ff-only blocker. Same reasoning as push-mutex.sh's lock location.
LEDGER_BACKUP_DIR="$(git rev-parse --git-common-dir 2>/dev/null || echo .git)"
case "$LEDGER_BACKUP_DIR" in
  /*) ;;
  *) LEDGER_BACKUP_DIR="$(cd "$LEDGER_BACKUP_DIR" 2>/dev/null && pwd)" ;;
esac
LEDGER_BACKUP_DIR="${LEDGER_BACKUP_DIR}/sync-ledger-backups"

# Backup filenames encode the ledger path (with '/' as '%', a character no
# path here contains) AND the owning PID. The PID is load-bearing: several
# launchd jobs share this gate and push_mutex_acquire FAILS OPEN on timeout,
# so two instances really can be inside the recovery stage at once. Draining
# by name alone would let instance B union-and-delete instance A's backup
# while A is still mid-merge, and A's restore would then find nothing — the
# local ledger would be permanently the truncated origin copy. Only backups
# whose owner is gone (`kill -0` fails) are drained.
ledger_backup_path() { printf '%s/%s.%s.bak' "$LEDGER_BACKUP_DIR" "$(printf '%s' "$1" | tr '/' '%')" "$2"; }
# BRO-7713: the ledger as the pre-fast-forward HEAD had it, saved next to the
# backup (".headcopy", never matched by the "*.bak" drain glob). It lets the
# restore add back only the rows the LOCAL side appended; see localDeltaLines()
# in sync-audit-decision.js for why the whole saved file must not be unioned.
ledger_headcopy_path() { local b; b="$(ledger_backup_path "$1" "$2")"; printf '%s.headcopy' "${b%.bak}"; }

union_restore_ledger() {
  # $1 = ledger path (repo-relative), $2 = backup file,
  # $3 = optional copy of the ledger at the pre-fast-forward HEAD (BRO-7713)
  local target="$1" backup="$2" headcopy="${3:-}"
  TARGET="$target" BACKUP="$backup" HEADCOPY="$headcopy" TAG="$TAG" DECISION_LIB="$SCRIPT_DIR/sync-audit-decision.js" SMART_LIB="$SMART_LIB_PATH" node -e '
    const fs = require("fs");
    const { unionLedgerLines, stripTornTrailingLine, unionIsSafe, localDeltaLines } = require(process.env.DECISION_LIB);
    const { smartMergeEntryFor, smartMergeLines } = require(process.env.SMART_LIB);
    const readLines = (p) => {
      let raw; try { raw = fs.readFileSync(p, "utf8"); } catch { return null; }
      const lines = raw.split("\n");
      if (lines.length && lines[lines.length - 1] === "") lines.pop();
      return lines;
    };
    const target = process.env.TARGET, backup = process.env.BACKUP, tag = process.env.TAG;
    const base = readLines(target) || [];
    const saved = readLines(backup);
    if (saved === null) { console.error(`::error::[${tag}] backup missing for ${target}`); process.exit(1); }
    const { lines: savedClean, dropped } = stripTornTrailingLine(saved);
    if (dropped !== null) console.log(`[${tag}]   dropped a torn trailing line from the saved copy of ${target}`);
    // BRO-7713: restore only what the local side APPENDED. Rows the
    // pre-fast-forward HEAD already had belong to origin, and origin may have
    // rotated them away on purpose; unioning them back grew stage-latency.jsonl
    // to 196 MB on the Mac. No HEAD copy (a drained backup from an older run)
    // keeps the old whole-file behaviour.
    const headLines = process.env.HEADCOPY ? readLines(process.env.HEADCOPY) : null;
    const extra = localDeltaLines(savedClean, headLines);
    if (headLines !== null && extra.length < savedClean.length) {
      console.log(`[${tag}]   ${target}: ${savedClean.length - extra.length} saved row(s) were already on the old HEAD; the origin copy is authoritative for those`);
    }
    // BRO-2498: a ledger with a registered merge function (same-date-replace
    // trends, keyed ledgers) is reconciled by that function, the one the CI
    // push pass uses, not by the dumb line union below, which would leave two
    // rows for one key. Its replaced rows are not "lost", so it gets its own
    // guard: nothing invented (every merged row existed on a side) and nothing
    // emptied. A parse failure refuses; it never falls back to the dumb union.
    if (smartMergeEntryFor(target)) {
      let smart;
      try { smart = smartMergeLines(target, base, extra); } catch (e) {
        console.error(`::error::[${tag}] smart merge of ${target} failed (${e.message}) — refusing`);
        process.exit(1);
      }
      const seen = new Set([...base, ...extra].filter((l) => l !== "").map((l) => { try { return JSON.stringify(JSON.parse(l)); } catch { return l; } }));
      const invented = smart.merged.some((l) => !seen.has(l));
      if (invented || (seen.size > 0 && smart.merged.length === 0)) {
        console.error(`::error::[${tag}] smart merge of ${target} ${invented ? "produced a row neither side had" : "emptied the ledger"} — refusing`);
        process.exit(1);
      }
      const tmpS = `${target}.sync-tmp.${process.pid}`;
      fs.writeFileSync(tmpS, smart.merged.length ? smart.merged.join("\n") + "\n" : "");
      fs.renameSync(tmpS, target);
      console.log(`[${tag}]   ${target}: smart merge, ${smart.stats.base} line(s) from origin + ${smart.stats.added} local-only = ${smart.stats.total}`);
      process.exit(0);
    }
    const { merged, stats } = unionLedgerLines(base, extra);
    // Independent of unionLedgerLines: distinct saved rows counted here (BRO-3917:
    // raw saved line count false-tripped on duplicate rows), plus a true
    // superset check so a future bug in the union itself is still caught.
    const extraDistinct = new Set(extra.filter((l) => l !== "")).size;
    const mergedSet = new Set(merged);
    const lostRow = base.some((l) => !mergedSet.has(l)) || extra.some((l) => l !== "" && !mergedSet.has(l));
    if (lostRow || !unionIsSafe({ mergedCount: merged.length, baseCount: base.length, extraCount: extraDistinct })) {
      console.error(`::error::[${tag}] union of ${target} would shrink it (${merged.length} < max(${base.length}, ${extraDistinct})${lostRow ? ", row missing from union" : ""}) — refusing`);
      process.exit(1);
    }
    // Atomic write: a partial write here would leave a ledger that neither
    // the backup nor origin can fully reconstruct — the next run drain can
    // only re-add the LOCAL rows, never the origin-side ones. rename(2)
    // within the same directory is atomic, so a reader or appender sees
    // either the old file or the complete new one, never a truncated one.
    const tmp = `${target}.sync-tmp.${process.pid}`;
    fs.writeFileSync(tmp, merged.length ? merged.join("\n") + "\n" : "");
    fs.renameSync(tmp, target);
    console.log(`[${tag}]   ${target}: ${stats.base} line(s) from origin + ${stats.added} local-only = ${stats.total}`);
  '
}

# Was this path STAGED before we touched it? `git checkout HEAD -- <p>` clears
# the index entry as well as the working tree, and a plain `cp` restore only
# puts the bytes back — so without this, a recovery (or a failed recovery)
# would silently unstage another session's `git add`ed ledger. The existing
# regenerable-snapshot reset at the top of this script already had to learn
# the index/worktree distinction the hard way (task #732).
ledger_was_staged() { ! git diff --cached --quiet -- "$1" 2>/dev/null; }

# Self-heal a rebase left mid-flight (BRO-3212 review finding): the new
# commit-and-rebase stage below can be killed (launchd timeout — the header's
# own known failure mode) between `git commit` succeeding and `git rebase
# --abort` completing, leaving `.git/rebase-merge` (or `rebase-apply` for the
# am-based backend) on disk. Every git command below — even the very first
# `git merge --ff-only` — fails against a checkout mid-rebase, so without this
# the next run would cascade through the whole recovery pipeline into the loud
# refusal every single time: exactly the "refuses forever" failure mode this
# script exists to close, reintroduced via the new code path. Checked before
# Stage 0's ledger-backup drain so nothing else touches the repo first.
REBASE_STATE_DIR="$(git rev-parse --git-path rebase-merge 2>/dev/null)"
if [ -z "$REBASE_STATE_DIR" ] || [ ! -d "$REBASE_STATE_DIR" ]; then
  REBASE_STATE_DIR="$(git rev-parse --git-path rebase-apply 2>/dev/null)"
fi
if [ -n "$REBASE_STATE_DIR" ] && [ -d "$REBASE_STATE_DIR" ]; then
  echo "[$TAG] found a rebase left mid-flight by an interrupted run — aborting to self-heal"
  git rebase --abort 2>/dev/null \
    || echo "::error::[$TAG] git rebase --abort failed while self-healing a stuck rebase at $REBASE_STATE_DIR — investigate by hand"
fi

# The same self-heal for a MERGE left mid-flight (ship-check finding,
# BRO-3393). The merge-origin recovery at the bottom of this script can be
# killed by a launchd timeout between `git merge` and `git merge --abort`, and
# its own abort can fail — either way `MERGE_HEAD` survives on disk. Without
# this, the recovery's own MERGE_HEAD guard REFUSES on every subsequent run
# instead of healing, which is the "refuses forever" failure mode BRO-3212
# wrote the rebase self-heal above for, reintroduced through the merge path.
# Reproduced against this script: after a killed merge, three consecutive runs
# all ended with MERGE_HEAD still present and a refusal snapshot.
#
# The blast radius is why this is worth its own stage: a checkout stuck
# mid-merge breaks EVERY other session sharing it ("Committing is not possible
# because you have unmerged files"), not just this job.
#
# `git ls-files -u` is checked as well as MERGE_HEAD: the autostash-pop
# conflict case leaves unmerged index entries with NO MERGE_HEAD at all, and
# `git merge --abort` cannot help there — those paths get resolved back to
# HEAD, with whatever was in them preserved in the stash entry the merge made.
if git rev-parse -q --verify MERGE_HEAD >/dev/null 2>&1; then
  echo "[$TAG] found a merge left mid-flight by an interrupted run — aborting to self-heal"
  git merge --abort 2>/dev/null \
    || echo "::error::[$TAG] git merge --abort failed while self-healing a stuck merge — investigate by hand"
fi
STALE_UNMERGED=$(git ls-files -u | cut -f2- | sort -u)
if [ -n "$STALE_UNMERGED" ]; then
  echo "::error::[$TAG] found unmerged index entries with no merge in progress (interrupted autostash restore) — resolving to HEAD to unblock every session sharing this checkout:"
  echo "$STALE_UNMERGED" | sed "s/^/[$TAG]   /"
  while IFS= read -r U; do
    [ -n "$U" ] || continue
    git checkout HEAD -- "$U" 2>/dev/null \
      || echo "::error::[$TAG] could not resolve $U — investigate by hand"
  done <<EOF
$STALE_UNMERGED
EOF
  echo "::error::[$TAG] if any of that content was a live edit it is in a stash entry: git stash list; git stash show -p stash@{0}"
fi

# Stage 0: a previous run that was killed between "clean the ledger" and
# "union the local rows back in" leaves its local rows ONLY in its backup.
# Drain those before touching anything else. Unioning into the live file never
# truncates it, so this is idempotent and safe against a backup of any age.
#
# A backup is only ever applied to a path that is STILL tracked and STILL
# declared merge=union — the filename is an untrusted input (a stale or
# hand-dropped .bak could otherwise name any repo-relative path and have this
# script write to it), and a path that lost its union attribute is no longer
# safe to concatenate.
if [ -d "$LEDGER_BACKUP_DIR" ]; then
  # A .headcopy whose .bak is gone (and whose run is long over) is garbage,
  # and it is a full copy of the ledger, so never let them pile up (BRO-7713).
  for hc in "$LEDGER_BACKUP_DIR"/*.headcopy; do
    [ -e "$hc" ] || continue
    [ -e "${hc%.headcopy}.bak" ] && continue
    [ -n "$(find "$hc" -mmin +60 2>/dev/null)" ] && rm -f "$hc"
  done
  for bak in "$LEDGER_BACKUP_DIR"/*.bak; do
    [ -e "$bak" ] || continue
    base=$(basename "$bak" .bak)
    pid="${base##*.}"
    rel=$(printf '%s' "${base%.*}" | tr '%' '/')
    # Owner still alive → its own restore will handle it. The mtime fallback
    # covers PID reuse: a recovery lasts seconds, so a backup older than an
    # hour whose PID now resolves to some unrelated long-lived process would
    # otherwise sit undrained forever, silently withholding those rows.
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && [ -z "$(find "$bak" -mmin +60 2>/dev/null)" ]; then
      continue
    fi
    # A backup older than a day must NOT be replayed. These ledgers are ring
    # buffers (provider-telemetry.js:69 keeps the newest 20,000 lines), so
    # appending day-old rows makes rows rotation already discarded the
    # "newest" and displaces genuinely newer ones on the next rotate —
    # a corruption unionIsSafe cannot see because the count only grows.
    # Park it instead: nothing is destroyed, nothing is replayed, and the
    # error prints once rather than every run (found in pre-ship review).
    if [ -n "$(find "$bak" -mmin +1440 2>/dev/null)" ]; then
      rm -f "${bak%.bak}.headcopy"
      mv "$bak" "$bak.stale" 2>/dev/null \
        && echo "::error::[$TAG] $bak is over a day old — too stale to union into a rotating ledger. Parked at $bak.stale; apply by hand if those rows matter."
      continue
    fi
    if ! git ls-files --error-unmatch -- "$rel" >/dev/null 2>&1; then
      echo "::error::[$TAG] backup $bak names an untracked path ($rel) — refusing to write it; move it aside by hand"
      continue
    fi
    case "$rel" in *.jsonl) : ;; *)
      echo "::error::[$TAG] backup $bak names a non-jsonl path ($rel) — refusing to union it; move it aside by hand"
      continue ;;
    esac
    if [ "$(git check-attr merge -- "$rel" 2>/dev/null | sed 's/.*: //')" != "union" ]; then
      echo "::error::[$TAG] backup $bak names $rel, which is no longer merge=union — refusing to union it; move it aside by hand"
      continue
    fi
    echo "[$TAG] draining orphaned ledger backup from pid $pid: $rel"
    hc="${bak%.bak}.headcopy"; [ -f "$hc" ] || hc=""
    if union_restore_ledger "$rel" "$bak" "$hc"; then
      rm -f "$bak" || echo "::error::[$TAG] drained $bak but could not remove it — it will be re-applied next run"
      [ -n "$hc" ] && rm -f "$hc"
    else
      echo "::error::[$TAG] could not drain $bak — leaving it in place for the next run"
    fi
  done
fi

# unbounded-fetch-ok: this script has NO workflow caller — the guard reaches it
# only transitively and reports it as "reachable from 166 shallow workflow(s)".
# Verified 2026-08-02: `grep -rl sync-audit-checkout .github/workflows/` returns
# nothing; the sole caller is scripts/autonomous-nightly.sh, a local launchd
# script running against the full ~/Broadwayscore clone, never a fetch-depth: 1
# CI checkout. Same justification as scripts/notion-action-poll.js:480. It was
# blocking EVERY session's push through run-push-audits.sh (task #863 class), so
# the waiver is deliberate, not a bypass — if a workflow ever calls this, take
# the flags from scripts/lib/shallow-fetch-args.js and delete this comment.
# BRO-4141 (W1): every merge/rebase below targets whatever branch is checked
# out. This runs unattended every 30 min (checkout-sync.plist), so if a
# session ever leaves ~/Broadwayscore on a feature branch, fast-forwarding or
# rebasing THAT branch onto origin/main would silently rewrite someone's
# work. Refuse unless the checkout is on main (detached HEAD included).
CUR_BRANCH=$(git symbolic-ref --quiet --short HEAD 2>/dev/null || echo "(detached)")
if [ "$CUR_BRANCH" != "main" ]; then
  echo "::error::[$TAG] checkout is on '$CUR_BRANCH', not main — refusing to sync (would move a non-main branch)"
  write_refused_snapshot "not-on-main:$CUR_BRANCH" "" ""
  exit 1
fi

# W4: this fetch runs while holding the push mutex; a hung fetch would block
# every other session's push. Hard wall-clock deadline via perl alarm (macOS
# has no coreutils `timeout`; SIGALRM kills git), plus git's own low-speed
# abort for a stalled socket. A timed-out fetch takes the fetch-failed path.
SYNC_FETCH_DEADLINE_SEC="${SYNC_FETCH_DEADLINE_SEC:-180}"
# BRO-8760: a second fetch in the same repo (another launchd job on the main
# checkout) holding refs/remotes/origin/main.lock makes OUR fetch die with
# "cannot lock ref ... is at X but expected Y" / "Unable to create ...lock".
# That race clears in seconds, but this used to be ONE attempt, so the
# 2026-12-04 01:30 gap-recovery nightly was lost to it. Retry ONLY that error
# class (jittered sleep, each try keeps its own deadline); any other failure
# (auth, network, timeout) takes the fetch-failed path on the first try as before.
# Total budget across all tries (this runs holding the push mutex, so the hold
# stays bounded: ~240s, never 3x180s). A try that was killed by the deadline
# (rc>=128, SIGALRM) is never retried even if git had already printed a lock
# line. Non-numeric overrides fall back to the defaults (an unparseable cap
# must never mean "retry forever").
SYNC_FETCH_LOCK_TRIES="${SYNC_FETCH_LOCK_TRIES:-3}"
SYNC_FETCH_LOCK_SLEEP_MIN="${SYNC_FETCH_LOCK_SLEEP_MIN:-5}"
SYNC_FETCH_LOCK_SLEEP_MAX="${SYNC_FETCH_LOCK_SLEEP_MAX:-20}"
SYNC_FETCH_TOTAL_SEC="${SYNC_FETCH_TOTAL_SEC:-240}"
case "$SYNC_FETCH_DEADLINE_SEC" in ''|*[!0-9]*) SYNC_FETCH_DEADLINE_SEC=180 ;; esac
case "$SYNC_FETCH_LOCK_TRIES" in ''|*[!0-9]*) SYNC_FETCH_LOCK_TRIES=3 ;; esac
case "$SYNC_FETCH_LOCK_SLEEP_MIN" in ''|*[!0-9]*) SYNC_FETCH_LOCK_SLEEP_MIN=5 ;; esac
case "$SYNC_FETCH_LOCK_SLEEP_MAX" in ''|*[!0-9]*) SYNC_FETCH_LOCK_SLEEP_MAX=20 ;; esac
case "$SYNC_FETCH_TOTAL_SEC" in ''|*[!0-9]*) SYNC_FETCH_TOTAL_SEC=240 ;; esac
[ "$SYNC_FETCH_LOCK_TRIES" -lt 1 ] && SYNC_FETCH_LOCK_TRIES=1
_fetch_err=$(mktemp 2>/dev/null || echo "/tmp/sync-audit-fetch-err.$$.$RANDOM")
_fetch_ok=0
_fetch_try=1
_fetch_t0=$SECONDS
while :; do
  _left=$(( SYNC_FETCH_TOTAL_SEC - (SECONDS - _fetch_t0) ))
  _try_deadline=$SYNC_FETCH_DEADLINE_SEC
  if [ "$_left" -lt "$_try_deadline" ]; then
    _try_deadline=$_left
    [ "$_try_deadline" -lt 10 ] && _try_deadline=10
  fi
  # unbounded-fetch-ok: local launchd/full-clone only, no workflow caller (waiver above).
  perl -e 'alarm shift; exec @ARGV or die "exec: $!"' "$_try_deadline" git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch origin main --quiet 2>"$_fetch_err"
  _fetch_rc=$?
  cat "$_fetch_err" >&2 2>/dev/null || true
  if [ "$_fetch_rc" -eq 0 ]; then
    _fetch_ok=1
    break
  fi
  _span=$(( SYNC_FETCH_LOCK_SLEEP_MAX - SYNC_FETCH_LOCK_SLEEP_MIN + 1 ))
  [ "$_span" -lt 1 ] && _span=1
  _nap=$(( SYNC_FETCH_LOCK_SLEEP_MIN + RANDOM % _span ))
  _left=$(( SYNC_FETCH_TOTAL_SEC - (SECONDS - _fetch_t0) - _nap ))
  if [ "$_fetch_rc" -ge 128 ] || [ "$_fetch_try" -ge "$SYNC_FETCH_LOCK_TRIES" ] || [ "$_left" -lt 10 ] \
     || ! grep -qiE 'cannot lock ref|unable to update local ref|unable to create .*\.lock' "$_fetch_err" 2>/dev/null; then
    break
  fi
  echo "::warning::[$TAG] git fetch hit a concurrent ref-lock race (try $_fetch_try/$SYNC_FETCH_LOCK_TRIES); retrying in ${_nap}s"
  sleep "$_nap"
  _fetch_try=$(( _fetch_try + 1 ))
done
rm -f "$_fetch_err" 2>/dev/null || true
if [ "$_fetch_ok" != "1" ]; then
  # Must leave a refusal snapshot (ship-check finding, BRO-3393). This exit
  # used to be silent, and morning-digest.plist runs the digest with `;` even
  # when this script fails - so a failed fetch produced NO sync-refused-digest
  # .json, the digest saw "nobody refused", and it filed cards and dispatched
  # headless sessions against a checkout whose freshness had just proven
  # unverifiable. That is exactly the state this machine was in at 10:30 on
  # 2026-09-15, when an Xcode license failure broke git for every job.
  echo "::error::[$TAG] git fetch origin main failed"
  write_refused_snapshot "fetch-failed" "" ""
  exit 1
fi

if git merge --ff-only origin/main --quiet 2>/dev/null; then
  clear_refused_snapshot
  exit 0
fi

echo "[$TAG] ff-only blocked — checking for regenerable data/audit/ snapshots to reset..."

DIRTY_AUDIT_FILES=$( (git diff --name-only -- data/audit/; git diff --cached --name-only -- data/audit/) \
  | sort -u | grep -v '\.jsonl$' || true)

if [ -n "$DIRTY_AUDIT_FILES" ]; then
  echo "[$TAG] resetting regenerable snapshot(s):"
  echo "$DIRTY_AUDIT_FILES" | sed "s/^/[$TAG]   /"
  # A .jsonl ledger staged as gone from data/audit/ — whatever produced that:
  # a plain `git rm`, a rename paired as `R` (git only reports `R` when the
  # destination is a pure addition — a destination that already exists at
  # HEAD shows as unpaired `M`+`D` instead, verified empirically), or a
  # rename bundled with enough content edit that similarity detection
  # reports it as separate `D`+`A`/`M` lines — means this run cannot tell
  # whether some OTHER path in DIRTY_AUDIT_FILES actually holds that
  # ledger's real rows under a new name (ship-check adversarial findings,
  # BRO-2364). Refuse to auto-touch ANY data/audit/ snapshot this run rather
  # than risk discarding real ledger data; the ordinary loud refusal below
  # still names what's blocking. Checking every `[RD]` status line this way
  # (rather than pairing rename sides/destinations one by one) catches all
  # three shapes with one query. Scoped to `-- data/audit/` deliberately, not
  # the whole repo: data/opening-night-timeline/*.jsonl and others get
  # legitimately deleted with zero connection to an audit ledger, and
  # refusing on those would be a NEW instance of the exact "refuses forever"
  # failure mode this whole file exists to close — the tradeoff is that a
  # rename whose SOURCE lives outside data/audit/ is not caught here (no code
  # in this repo does that today; tracked as a residual risk, BRO-3594).
  # `awk -F'\t'`, not the default whitespace split: --name-status is strictly
  # tab-delimited, and a path containing a space would otherwise silently
  # fail to match (verified empirically).
  JSONL_GONE=$(git diff --cached --name-status -- data/audit/ 2>/dev/null \
    | awk -F'\t' '$1 ~ /^[RD]/ && $2 ~ /\.jsonl$/ {print $2}')
  if [ -n "$JSONL_GONE" ]; then
    echo "::error::[$TAG] a .jsonl ledger under data/audit/ is staged as deleted/renamed — refusing to auto-clear any snapshot this run, investigate by hand:"
    echo "$JSONL_GONE" | sed "s/^/[$TAG]   /"
  else
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      if git cat-file -e "HEAD:$f" 2>/dev/null; then
        # `checkout HEAD --` (not bare `checkout --`) so this clears BOTH the
        # index and the working tree — a degraded run that crashed after
        # `git add` but before `git commit` leaves the file staged, and a
        # bare `checkout --` only resets working-tree-vs-index, silently
        # no-op'ing against a staged diff and leaving the merge blocked
        # (caught in review, task #732).
        git checkout HEAD -- "$f" \
          || echo "::error::[$TAG] could not reset $f to HEAD"
      else
        # BRO-2364: HEAD has no such path (a NEWLY-ADDED snapshot: a crashed
        # job ran `git add` on a brand-new file but never committed it), so
        # `git checkout HEAD -- "$f"` errors ("did not match any file(s)
        # known to git") and leaves it staged forever — that error was
        # previously swallowed by `xargs`, so the merge stayed permanently
        # blocked with no visible cause. There is nothing at HEAD to
        # restore, so unstage it and delete the working-tree copy instead,
        # same as the untracked case below. Only delete on a successful
        # unstage (ship-check finding) — if `git reset` itself fails (e.g. a
        # lock held by a concurrent process), leave the file exactly as
        # found rather than removing its content while it is still staged.
        if git reset -q -- "$f" 2>/dev/null; then
          rm -f -- "$f" \
            || echo "::error::[$TAG] could not remove newly-added $f"
        else
          echo "::error::[$TAG] could not unstage $f — leaving it staged for the next run"
        fi
      fi
    done <<EOF
$DIRTY_AUDIT_FILES
EOF
  fi
fi

# Python bytecode (BRO-4146): *.pyc is rebuilt on every import, so a dirty or
# untracked one is never work worth keeping. A tracked .pyc that a local test
# run rewrote blocked this gate for days in October 2026 (origin/main has
# since untracked it and ignores __pycache__/, but an old checkout still
# tracks it).
DIRTY_PYC=$( (git diff --name-only; git diff --cached --name-only) | grep '\.pyc$' | sort -u || true)
if [ -n "$DIRTY_PYC" ]; then
  echo "[$TAG] resetting rewritten .pyc file(s):"
  echo "$DIRTY_PYC" | sed "s/^/[$TAG]   /"
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    if git cat-file -e "HEAD:$f" 2>/dev/null; then
      git checkout HEAD -- "$f" || echo "::error::[$TAG] could not reset $f to HEAD"
    elif git reset -q -- "$f" 2>/dev/null; then
      rm -f -- "$f"
    fi
  done <<EOF
$DIRTY_PYC
EOF
fi
UNTRACKED_PYC=$(git status --porcelain --untracked-files=all 2>/dev/null \
  | awk '/^\?\? /{print substr($0,4)}' | grep '\.pyc$' || true)
if [ -n "$UNTRACKED_PYC" ]; then
  echo "[$TAG] removing untracked .pyc file(s):"
  echo "$UNTRACKED_PYC" | sed "s/^/[$TAG]   /"
  echo "$UNTRACKED_PYC" | xargs -I{} rm -f -- "{}"
fi

# npm lockfile churn (BRO-7713): a local `npm install` rewrites
# package-lock.json (a different npm version drops `"dev": true` and the
# optional platform entries), origin moves the lockfile on every dependency
# bump, and the churn blocked every fast-forward for hours on 2026-11-17.
# Restored to HEAD only when the sibling package.json is clean; a dirty
# package.json means a deliberate dependency change and stays a refusal.
# lockfileChurnPaths() in sync-audit-decision.js decides (unit-tested).
LOCK_CHURN=$(DIRTY="$( (git diff --name-only; git diff --cached --name-only) | sort -u)" \
  UNTRACKED="$(git ls-files --others --exclude-standard 2>/dev/null)" \
  OCHANGED="$(git diff --name-only HEAD origin/main 2>/dev/null)" \
  DECISION_LIB="$SCRIPT_DIR/sync-audit-decision.js" node -e '
    const { lockfileChurnPaths } = require(process.env.DECISION_LIB);
    const split = (v) => (v || "").split("\n").filter(Boolean);
    process.stdout.write(lockfileChurnPaths(split(process.env.DIRTY), split(process.env.UNTRACKED), split(process.env.OCHANGED)).join("\n"));
  ') || { echo "::warning::[$TAG] lockfile churn check failed — leaving lockfiles alone"; LOCK_CHURN=""; }
if [ -n "$LOCK_CHURN" ]; then
  echo "[$TAG] restoring npm lockfile churn to HEAD (package.json unchanged):"
  echo "$LOCK_CHURN" | sed "s/^/[$TAG]   /"
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    # Keep the discarded copy (one per lockfile, overwritten each time) so a
    # lockfile-only edit this misjudged as churn can still be recovered.
    mkdir -p "$LEDGER_BACKUP_DIR" 2>/dev/null
    cp "$f" "$LEDGER_BACKUP_DIR/$(printf '%s' "$f" | tr '/' '%').last-discarded" 2>/dev/null \
      && echo "[$TAG]   discarded copy kept at $LEDGER_BACKUP_DIR/$(printf '%s' "$f" | tr '/' '%').last-discarded"
    git checkout HEAD -- "$f" || echo "::error::[$TAG] could not reset $f to HEAD"
  done <<EOF
$LOCK_CHURN
EOF
fi

# CI-single-writer aggregates (BRO-8758): data/audit/provider-spend-daily.jsonl
# and scraper-spend-daily-agg.jsonl are whole-file latest-wins rewrites that
# only CI (data-health-check.yml) may write; a local run of
# check-provider-spend.js rewrote them on 2026-12-03, origin moved them too,
# and this gate refused every launchd sync with dirty-jsonl-ledger for 30+
# minutes. They are not merge=union, so union recovery cannot take them, and CI
# recomputes every row from billing APIs, so the local copy is never the only
# copy. Back it up and reset it to HEAD. The list is the opt-in
# ciSingleWriterAggregate entries in audit-ledger-merge-attrs.js; the decision
# is ciAggregateResetPaths() (unit-tested). Skipped when a data/audit .jsonl is
# staged as deleted/renamed (same query as JSONL_GONE above, recomputed here
# because that one only runs when a non-jsonl snapshot is dirty): a rename
# could have moved real rows into one of these paths.
CI_AGG_JSONL_GONE=$(git diff --cached --name-status -- data/audit/ 2>/dev/null \
  | awk -F'\t' '$1 ~ /^[RD]/ && $2 ~ /\.jsonl$/ {print $2}')
if [ -z "$CI_AGG_JSONL_GONE" ]; then
  CI_AGG_RESET=$(DIRTY="$( (git diff --name-only; git diff --cached --name-only) | sort -u)" \
    UNTRACKED="$(git ls-files --others --exclude-standard 2>/dev/null)" \
    OCHANGED="$(git diff --name-only HEAD origin/main 2>/dev/null)" \
    DECISION_LIB="$SCRIPT_DIR/sync-audit-decision.js" ATTRS_LIB="$ATTRS_LIB_PATH" node -e '
      const { ciAggregateResetPaths } = require(process.env.DECISION_LIB);
      const { CI_SINGLE_WRITER_AGGREGATES } = require(process.env.ATTRS_LIB);
      const split = (v) => (v || "").split("\n").filter(Boolean);
      process.stdout.write(ciAggregateResetPaths({ dirtyPaths: split(process.env.DIRTY), untrackedPaths: split(process.env.UNTRACKED), originChangedPaths: split(process.env.OCHANGED), aggregatePaths: CI_SINGLE_WRITER_AGGREGATES }).join("\n"));
    ') || { echo "::warning::[$TAG] CI aggregate check failed — leaving aggregates alone"; CI_AGG_RESET=""; }
  if [ -n "$CI_AGG_RESET" ]; then
    echo "[$TAG] resetting locally-rewritten CI-single-writer aggregate(s) to HEAD (origin moved them; CI recomputes them):"
    echo "$CI_AGG_RESET" | sed "s/^/[$TAG]   /"
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      # Unique per run (UTC stamp + pid), unlike the lockfile block's single
      # .last-discarded: a second concurrent tick must not overwrite the only
      # copy with an already-reset file. Never "*.bak", which the union drain
      # above would replay. Reset ONLY after the backup succeeded.
      _agg_bak="$LEDGER_BACKUP_DIR/$(printf '%s' "$f" | tr '/' '%').$(date -u +%Y%m%dT%H%M%SZ).$$.discarded"
      if mkdir -p "$LEDGER_BACKUP_DIR" 2>/dev/null && cp "$f" "$_agg_bak" 2>/dev/null; then
        echo "[$TAG]   discarded copy kept at $_agg_bak"
        git checkout HEAD -- "$f" || echo "::error::[$TAG] could not reset $f to HEAD"
      else
        echo "::error::[$TAG] could not back up $f to $_agg_bak — leaving it dirty (sync will refuse)"
      fi
    done <<EOF
$CI_AGG_RESET
EOF
  fi
fi

# UNTRACKED regenerable snapshots (review finding, task #1563): a crashed
# prior run can leave a brand-new file under data/audit/ that was never
# `git add`ed, so `git diff`/`git diff --cached` above never see it. If
# origin/main is about to add that same path, ff-only fails with "untracked
# working tree files would be overwritten" — a case `git diff` is blind to
# by definition. Same safety contract as the tracked case: non-jsonl only.
UNTRACKED_AUDIT_FILES=$(git status --porcelain --untracked-files=all -- data/audit/ 2>/dev/null \
  | awk '/^\?\? /{print substr($0,4)}' | grep -v '\.jsonl$' || true)
if [ -n "$UNTRACKED_AUDIT_FILES" ]; then
  echo "[$TAG] removing untracked regenerable snapshot(s):"
  echo "$UNTRACKED_AUDIT_FILES" | sed "s/^/[$TAG]   /"
  echo "$UNTRACKED_AUDIT_FILES" | xargs -I{} rm -f -- "{}"
fi

if git merge --ff-only origin/main --quiet 2>/dev/null; then
  echo "[$TAG] recovered — fast-forwarded to origin/main after snapshot reset"
  clear_refused_snapshot
  exit 0
fi

# Includes untracked files (review finding: a colliding untracked path
# blocks ff-only just as surely as a tracked dirty one, and excluding it
# here mislabeled that case as bare "diverged"). `cut -c4-` strips the
# porcelain v1 "XY " status prefix rather than `awk '{print $2}'`, which
# grabbed the wrong token for a rename entry ("R  old -> new" -> $2 is
# "old", a path that may no longer exist); the trailing sed keeps the NEW
# side of any rename.
REMAINING_DIRTY=$(git status --porcelain --untracked-files=all 2>/dev/null | cut -c4- | sed 's/.* -> //')

# Only the dirty paths origin/main ACTUALLY MOVES can block a fast-forward
# (BRO-2314). `git diff --name-only HEAD origin/main` also lists a path
# origin ADDS that exists locally only as an untracked file, which is the
# case test.sh case 7 covers, so the intersection stays complete.
ORIGIN_CHANGED=$(git diff --name-only HEAD origin/main 2>/dev/null)
AHEAD_COUNT=$(git rev-list --count origin/main..HEAD 2>/dev/null || echo 0)
# BRO-3393: classifyBlock needs BOTH sides to tell "diverged and recoverable
# by a plain merge" from "ahead with an unreadable/unmoved origin ref", which
# must still refuse. write_refused_snapshot already computes the same number
# for its own payload; this is the decision copy, taken at decision time.
BEHIND_COUNT=$(git rev-list --count HEAD..origin/main 2>/dev/null || echo 0)

# Which of the blocking paths are safe to reconcile by concatenation?
# .gitattributes is the single source of truth — `merge=union` is already
# declared for data/audit/stage-latency.jsonl and scraper-spend-ledger.jsonl
# with a header comment stating union is the lossless resolution for these
# bot-written append logs. A hardcoded filename list here would drift from it.
# The shell only gathers per-path facts (tracked? on disk? merge attr?);
# unionLedgerCandidates() in sync-audit-decision.js decides, and documents why
# each one is required (tracked-only, *.jsonl-only, and BRO-3441: a ledger
# missing from the worktree is a pending deletion and must refuse).
UNION_FACTS=""
TAB=$(printf '\t')
if [ -n "$REMAINING_DIRTY" ]; then
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    case "$p" in *.jsonl) : ;; *) continue ;; esac
    # The decision is carried to node as newline-joined text and back as
    # pipe-joined text, and backup filenames encode '/' as '%'. A path holding
    # '|', '%' or a tab, or with edge whitespace that the transport would
    # trim, cannot round-trip faithfully — and a mis-decoded path is a write
    # to the wrong file. None of the real ledgers look like this; if one ever
    # does, it falls through to the ordinary refusal rather than being
    # silently mangled.
    case "$p" in
      *"|"*|*"%"*|*"$TAB"*|" "*|*" ") echo "::error::[$TAG] $p cannot be safely round-tripped by the recovery stage — refusing it"; continue ;;
    esac
    tracked=0; git ls-files --error-unmatch -- "$p" >/dev/null 2>&1 && tracked=1
    present=0; [ -f "$p" ] && present=1
    attr=$(git check-attr merge -- "$p" 2>/dev/null | sed 's/.*: //')
    UNION_FACTS="${UNION_FACTS}${p}${TAB}${tracked}${TAB}${present}${TAB}${attr}
"
  done <<EOF
$REMAINING_DIRTY
EOF
fi

# BRO-3405: push what a successful recovery left ahead of origin/main, when
# it is nothing but ledger commits. Best-effort; always returns 0.
# Pushes the exact commit it validated (HEAD at decision time), non-force,
# while still HOLDING push-mutex.sh: no unlocked window in which another
# writer could add commits that would ride along, and no rebase of a shared
# checkout. If origin/main moved since our fetch the push is rejected as
# non-fast-forward and the next tick merges and tries again. Requires that we
# HELD the mutex (it fails open on timeout).
# SYNC_AUDIT_PUSH_CMD overrides the push command (tests); it gets the
# validated commit as $SYNC_AUDIT_PUSH_SHA.
push_recovered_checkout() {
  if [ "${PUSH_MUTEX_HELD:-0}" != "1" ]; then
    echo "[$TAG] recovered, but the push mutex was not held — leaving the local ledger commit(s) for a later push"
    return 0
  fi
  [ -n "$(git rev-list --max-count=1 origin/main..HEAD 2>/dev/null)" ] || return 0
  local sha commits c p attr touched="" n=0
  sha=$(git rev-parse HEAD 2>/dev/null) || return 0
  commits=$(git rev-list --no-merges "origin/main..$sha" 2>/dev/null) || return 0
  for c in $commits; do
    n=$((n + 1))
    while IFS= read -r p; do
      [ -n "$p" ] || continue
      attr=$(git check-attr merge -- "$p" 2>/dev/null | sed 's/.*: //')
      touched="${touched}${p}${TAB}${attr}
"
    done <<EOF
$(git diff-tree --no-commit-id --name-only -r "$c" 2>/dev/null)
EOF
  done
  if ! COUNT="$n" TOUCHED="$touched" DECISION_LIB="$SCRIPT_DIR/sync-audit-decision.js" node -e '
    const { recoveryPushAllowed } = require(process.env.DECISION_LIB);
    const touched = (process.env.TOUCHED || "").split("\n").filter(Boolean).map((l) => {
      const [path, mergeAttr] = l.split("\t");
      return { path, mergeAttr };
    });
    process.exit(recoveryPushAllowed({ commitCount: Number(process.env.COUNT), touched }) ? 0 : 1);
  ' 2>/dev/null; then
    echo "[$TAG] recovered; local commits ahead of origin/main touch more than audit ledgers — not pushing them from here"
    return 0
  fi
  local rc=0
  if [ -n "${SYNC_AUDIT_PUSH_CMD:-}" ]; then
    SYNC_AUDIT_PUSH_SHA="$sha" bash -c "$SYNC_AUDIT_PUSH_CMD" || rc=$?
  else
    timeout "${SYNC_AUDIT_PUSH_TIMEOUT_SEC:-120}" git push -q origin "$sha:refs/heads/main" || rc=$?
  fi
  if [ "$rc" -eq 0 ]; then
    echo "[$TAG] pushed the recovered ledger commit(s) to origin/main"
  else
    echo "::warning::[$TAG] push of the recovered ledger commit(s) failed (rc=$rc) — left local; the next tick or session push carries them"
  fi
  return 0
}

# BRO-2498: ledgers a git merge/rebase would double (GIT_MERGE_UNSAFE_LEDGERS)
# that BOTH our unpushed commits and origin/main changed, with different
# content at the two tips. Any rebase or merge of a diverged checkout replays
# those commits through git's line-union driver, not the registered merge.
# Fails closed: if the merge base or diff cannot be read while ahead, every
# unsafe ledger is reported.
SMART_BOTH=""
if [ "${AHEAD_COUNT:-0}" -gt 0 ]; then
  MB=$(git merge-base HEAD origin/main 2>/dev/null || true)
  if [ -n "$MB" ]; then
    OURS_CHANGED=$(git diff --name-only "$MB" HEAD 2>/dev/null) || OURS_CHANGED="__unreadable__"
    THEIRS_CHANGED=$(git diff --name-only "$MB" origin/main 2>/dev/null) || THEIRS_CHANGED="__unreadable__"
  else
    OURS_CHANGED="__unreadable__"; THEIRS_CHANGED="__unreadable__"
  fi
  for UL in $(SMART_LIB="$SMART_LIB_PATH" node -e 'process.stdout.write(require(process.env.SMART_LIB).GIT_MERGE_UNSAFE_LEDGERS.join(" "))' 2>/dev/null); do
    if [ "$OURS_CHANGED" = "__unreadable__" ] || [ "$THEIRS_CHANGED" = "__unreadable__" ] \
       || { grep -qxF "$UL" <<<"$OURS_CHANGED" && grep -qxF "$UL" <<<"$THEIRS_CHANGED" \
            && [ "$(git rev-parse "HEAD:$UL" 2>/dev/null)" != "$(git rev-parse "origin/main:$UL" 2>/dev/null)" ]; }; then
      SMART_BOTH="${SMART_BOTH}${UL}
"
    fi
  done
fi

# One node call returns the whole decision; the logic lives in
# scripts/lib/sync-audit-decision.js so it is unit-testable (CLAUDE.md r15).
DECISION=$(SMART_BOTH="$SMART_BOTH" DIRTY="$REMAINING_DIRTY" CHANGED="$ORIGIN_CHANGED" AHEAD="$AHEAD_COUNT" BEHIND="$BEHIND_COUNT" UNION_FACTS="$UNION_FACTS" DECISION_LIB="$SCRIPT_DIR/sync-audit-decision.js" SMART_LIB="$SMART_LIB_PATH" node -e '
    const { ffBlockingPaths, classifyBlock, unionLedgerCandidates } = require(process.env.DECISION_LIB);
  const split = (v) => (v || "").split("\n").map((s) => s.trim()).filter(Boolean);
  const blockingPaths = ffBlockingPaths({
    dirtyPaths: split(process.env.DIRTY),
    originChangedPaths: split(process.env.CHANGED),
  });
  const d = classifyBlock({
    blockingPaths,
    gitMergeUnsafePaths: (process.env.SMART_BOTH || "").split("\n").map((x) => x.trim()).filter(Boolean),
    aheadCount: Number(process.env.AHEAD || 0),
    behindCount: Number(process.env.BEHIND || 0),
    unionMergePaths: unionLedgerCandidates((process.env.UNION_FACTS || "").split("\n").filter(Boolean).map((l) => {
      const [path, tracked, inWorktree, mergeAttr] = l.split("\t");
      return { path, tracked: tracked === "1", inWorktree: inWorktree === "1", mergeAttr };
    })),
  });
  process.stdout.write([d.action, d.reason, d.blockingPaths.join("|"), d.unionPaths.join("|")].join("\n"));
') || DECISION=$'refuse\ndirty-unresolved\n\n'

ACTION=$(printf '%s' "$DECISION" | sed -n '1p')
REASON=$(printf '%s' "$DECISION" | sed -n '2p')
BLOCKING=$(printf '%s' "$DECISION" | sed -n '3p' | tr '|' '\n')
UNION_BLOCKING=$(printf '%s' "$DECISION" | sed -n '4p' | tr '|' '\n')

if [ "$ACTION" = "union-recover" ] && [ -n "$UNION_BLOCKING" ]; then
  # Every remaining blocker is a tracked, merge=union append-only ledger.
  # Save each one, clean it so the fast-forward can write it, then union the
  # saved rows back on top of origin's version. The result is a strict
  # SUPERSET of what origin committed, so whoever commits the ledger next
  # adds rows and deletes none, and the tree ends dirty on exactly the files
  # it was dirty on before.
  echo "[$TAG] ff-only blocked only by merge=union append-only ledger(s) — recovering:"
  echo "$UNION_BLOCKING" | sed "s/^/[$TAG]   /"
  mkdir -p "$LEDGER_BACKUP_DIR"
  BACKUP_OK=1
  STAGED_LEDGERS=""
  while IFS= read -r L; do
    [ -n "$L" ] || continue
    ledger_was_staged "$L" && STAGED_LEDGERS="${STAGED_LEDGERS}${L}
"
    # Pre-fast-forward HEAD copy (BRO-7713), taken BEFORE the backup so the
    # backup-to-clean window (a live append in it is lost) is not widened by a
    # large `git show`. Best-effort: a failure just restores the whole saved
    # file, the pre-BRO-7713 behaviour.
    git show "HEAD:$L" > "$(ledger_headcopy_path "$L" "$$")" 2>/dev/null \
      || rm -f "$(ledger_headcopy_path "$L" "$$")"
  done <<EOF
$UNION_BLOCKING
EOF
  while IFS= read -r L; do
    [ -n "$L" ] || continue
    cp "$L" "$(ledger_backup_path "$L" "$$")" || { BACKUP_OK=0; break; }
  done <<EOF
$UNION_BLOCKING
EOF

  if [ "$BACKUP_OK" -eq 1 ]; then
    while IFS= read -r L; do
      [ -n "$L" ] || continue
      git checkout HEAD -- "$L" || BACKUP_OK=0
    done <<EOF
$UNION_BLOCKING
EOF
  fi

  if [ "$BACKUP_OK" -eq 1 ] && git merge --ff-only origin/main --quiet 2>/dev/null; then
    RESTORE_OK=1
    while IFS= read -r L; do
      [ -n "$L" ] || continue
      B="$(ledger_backup_path "$L" "$$")"
      HC="$(ledger_headcopy_path "$L" "$$")"; [ -f "$HC" ] || HC=""
      if ! union_restore_ledger "$L" "$B" "$HC"; then
        RESTORE_OK=0
        # Do not leave THIS ledger sitting at origin-only content until the
        # next launchd tick drains it — anything that reads it, or `git add
        # -A`s it, in the meantime sees the short version. Put the local rows
        # back verbatim now; the backup stays so the drain can still reconcile.
        [ -f "$B" ] && { cp "$B" "$L" || echo "::error::[$TAG] FAILED to restore $L from $B — restore it by hand"; }
      fi
    done <<EOF
$UNION_BLOCKING
EOF
    if [ "$RESTORE_OK" -eq 1 ]; then
      # Put back any index entry `git checkout HEAD --` cleared, so another
      # session's staged ledger is not silently unstaged by this gate.
      while IFS= read -r L; do
        [ -n "$L" ] || continue
        git add -- "$L" || echo "::error::[$TAG] could not re-stage $L after recovery"
      done <<EOF
$STAGED_LEDGERS
EOF
      while IFS= read -r L; do
        [ -n "$L" ] || continue
        rm -f "$(ledger_backup_path "$L" "$$")" \
          || echo "::error::[$TAG] could not remove backup for $L — the next run will re-apply it (harmless: union is idempotent)"
        rm -f "$(ledger_headcopy_path "$L" "$$")"
      done <<EOF
$UNION_BLOCKING
EOF
      echo "[$TAG] recovered — fast-forwarded to origin/main, union-restored $(echo "$UNION_BLOCKING" | grep -c . ) ledger(s)"
      clear_refused_snapshot
      exit 0
    fi
    # Restore failed: leave the backups on disk. Stage 0 of the next run
    # drains them, so no local row is stranded, and we refuse rather than
    # claim a recovery that did not complete.
    echo "::error::[$TAG] union restore failed — backups left in $LEDGER_BACKUP_DIR for the next run to drain"
    REASON="dirty-unresolved"
  else
    # Could not clean or could not merge. Put every ledger back byte-for-byte
    # and fall through to the normal refusal — never leave a truncated ledger.
    ROLLBACK_OK=1
    while IFS= read -r L; do
      [ -n "$L" ] || continue
      B="$(ledger_backup_path "$L" "$$")"
      [ -f "$B" ] || continue
      if cp "$B" "$L"; then
        rm -f "$B" || echo "::error::[$TAG] restored $L but could not remove its backup"
        rm -f "$(ledger_headcopy_path "$L" "$$")"
      else
        ROLLBACK_OK=0
        echo "::error::[$TAG] FAILED to restore $L from $B — the backup is intact, restore it by hand"
      fi
    done <<EOF
$UNION_BLOCKING
EOF
    while IFS= read -r L; do
      [ -n "$L" ] || continue
      git add -- "$L" || echo "::error::[$TAG] could not re-stage $L after rollback"
    done <<EOF
$STAGED_LEDGERS
EOF
    if [ "$ROLLBACK_OK" -eq 1 ]; then
      echo "::error::[$TAG] merge=union ledger recovery could not complete — ledgers restored verbatim"
    else
      echo "::error::[$TAG] merge=union ledger recovery could not complete AND rollback was incomplete — see the FAILED lines above"
    fi
    REASON="dirty-unresolved"
  fi
fi

if [ "$ACTION" = "commit-and-rebase" ] && [ -n "$UNION_BLOCKING" ]; then
  # Diverged (a local commit origin lacks), but every path still blocking a
  # fast-forward is a tracked, merge=union append-only ledger (BRO-3212).
  # ff-only can never land here — commit the dirty ledger(s) so they stop
  # being working-tree state, then rebase onto origin/main. A rebase performs
  # a real 3-way merge per commit, which DOES invoke `.gitattributes` merge
  # drivers (unlike ff-only), so the ledger conflict auto-resolves via the
  # `union` driver exactly as it would for `git merge`.
  echo "[$TAG] diverged, but every blocker is a merge=union append-only ledger — committing and rebasing:"
  echo "$UNION_BLOCKING" | sed "s/^/[$TAG]   /"
  STAGE_OK=1
  STAGED_NOW=""
  while IFS= read -r L; do
    [ -n "$L" ] || continue
    if git add -- "$L"; then
      STAGED_NOW="${STAGED_NOW}${L}
"
    else
      STAGE_OK=0
    fi
  done <<EOF
$UNION_BLOCKING
EOF

  # A partial staging failure must not leave a half-`git add`ed ledger sitting
  # in the index below — every other exit path in this script promises the
  # tree is left exactly as it was found (review finding, BRO-3212).
  if [ "$STAGE_OK" -ne 1 ] && [ -n "$STAGED_NOW" ]; then
    echo "$STAGED_NOW" | while IFS= read -r L; do
      [ -n "$L" ] || continue
      git restore --staged -- "$L" 2>/dev/null || git reset -q -- "$L" 2>/dev/null || true
    done
  fi

  # `--only -- <paths>` (review finding, BRO-3212): a bare `git commit` with no
  # pathspec commits the ENTIRE index, not just what the loop above staged —
  # under push_mutex_acquire's documented fail-open-on-timeout, a concurrent
  # session sharing this checkout could have unrelated changes already staged,
  # and this commit must never sweep those in. `--only` restricts the commit
  # to exactly $UNION_BLOCKING even if something else is sitting in the index.
  if [ "$STAGE_OK" -eq 1 ] \
       && git commit --no-verify -q --only -m "chore: sync audit ledgers [skip ci]" -- $UNION_BLOCKING; then
    # --autostash (review finding, BRO-3212): `--only` above deliberately
    # leaves any OTHER staged/unstaged content in the working tree untouched
    # (never swept into the ledger commit — see the comment above), but plain
    # `git rebase` refuses to even START against a non-clean tree, regardless
    # of whether that content conflicts with anything being replayed.
    # --autostash stashes it, runs the rebase, and restores it afterward —
    # git-native, so it correctly handles both the success and failure paths
    # (including restoring the stash if the rebase itself is aborted below).
    if git rebase --autostash origin/main --quiet 2>/dev/null; then
      echo "[$TAG] recovered — committed local ledger append(s) and rebased onto origin/main"
      clear_refused_snapshot
      push_recovered_checkout
      exit 0
    fi
    echo "::error::[$TAG] rebase onto origin/main failed after committing the ledger(s) — aborting rebase, ledger commit preserved locally for the next run to carry forward (git status will look clean; see git log -1 / merge-worktree-to-main.sh)"
    git rebase --abort 2>/dev/null || echo "::error::[$TAG] git rebase --abort itself failed — checkout may be mid-rebase, investigate by hand"
  else
    echo "::error::[$TAG] could not commit the ledger(s) for rebase recovery"
  fi
  REASON="dirty-unresolved"
fi

# BRO-3393. Diverged (a local commit origin lacks) with ZERO paths blocking
# the fast-forward. Before this branch that was terminal, and it is the state
# BRO-3212's own commit-and-rebase recovery leaves behind whenever its rebase
# fails ("ledger commit preserved locally for the next run to carry forward"
# — nothing carried it forward). On 2026-09-14 that stranded a single ledger
# commit on the shared main checkout and every sync-gated launchd job refused
# for the next 17.5 hours, which forced the 07:30 morning digest's auto-fix
# into dry-run and dispatched nothing.
#
# MERGE, NOT REBASE. `git rebase origin/main` here would rewrite arbitrary
# local commits — including an unpushed session merge commit, verified
# empirically to be DESTROYED by the rebase (its side commits survive with
# fresh SHAs, the merge itself does not). That is the loss class global
# CLAUDE.md records for 2026-07-26. A merge never rewrites local history, and
# unlike `--ff-only` it performs a real 3-way merge, so `.gitattributes`
# merge=union drivers apply exactly as they do in the commit-and-rebase path.
# The existing rebase at the commit-and-rebase branch above is not a precedent
# for rebasing here either. It is reached only when every ff-blocking path is a
# union ledger, i.e. the narrow case where the divergence is known to be
# ledger-shaped; it still replays whatever other local commits exist, which is
# a hazard that branch carries and this one must not copy (ship-check finding).
#
# --autostash: `git merge` refuses to start against a tree with staged or
# modified tracked content even when the merge would not touch those paths.
# --autostash is git-native and restores the content on both the success and
# the failure path. It does NOT stash untracked files — safe here because this
# branch only runs when $BLOCKING is empty, i.e. no dirty TRACKED-or-UNTRACKED
# path overlaps what origin/main moves. IGNORED paths are the one gap: they
# never appear in `git status --porcelain -uall` and so never reach
# blockingPaths, so a gitignored local file at a path origin/main adds is
# overwritten silently. That is pre-existing for the plain ff-only merge at the
# top of this script, not new here, and it is tracked separately.
if [ "$ACTION" = "merge-origin" ]; then
  # GUARD 1 - exclusive ownership. push_mutex_acquire FAILS OPEN on timeout
  # (push-mutex.sh:153-157 returns success with PUSH_MUTEX_HELD=0), so without
  # this check two instances could run this branch at once, and the loser's
  # unconditional `git merge --abort` would abort the WINNER's merge
  # (ship-check finding, BRO-3393). Recovery mutates shared history; it is the
  # one thing in this script that must not proceed fail-open.
  if [ "${PUSH_MUTEX_HELD:-0}" != "1" ]; then
    echo "::error::[$TAG] diverged and recoverable, but the push mutex was not exclusively held (fail-open timeout) — refusing to mutate the shared checkout"
    REASON="diverged"
  # GUARD 2 - somebody else is already mid-merge. `git merge --abort` below
  # must only ever undo OUR merge, so establish that there is no merge in
  # progress before we start one.
  elif git rev-parse -q --verify MERGE_HEAD >/dev/null 2>&1; then
    echo "::error::[$TAG] a merge is already in progress in this checkout (MERGE_HEAD present) — refusing to touch it"
    REASON="diverged"
  else
    echo "[$TAG] diverged with nothing blocking the fast-forward ($AHEAD_COUNT ahead, $BEHIND_COUNT behind) — reconciling with a 3-way merge of origin/main"
    if git merge --autostash --no-edit -m "chore: merge origin/main into the shared checkout [skip ci]" origin/main --quiet 2>/dev/null; then
      # GUARD 3 - a 0 exit is NOT proof the tree is clean. Verified
      # empirically: when the merge itself succeeds but restoring the
      # --autostash CONFLICTS, git prints "Applying autostash resulted in
      # conflicts", exits 0, removes MERGE_HEAD, and leaves the working tree
      # with `UU` unmerged paths plus a stranded `autostash` stash entry.
      # Reporting that as "recovered" would hand every downstream launchd job
      # a checkout with conflict markers in tracked files (ship-check finding,
      # BRO-3393). Resolve the paths back to the merged commit - the local
      # content is not lost, it is in the stash entry named below - and refuse,
      # because the tree is no longer the one the caller expected.
      # `cut -f2-`, not `awk '{print $4}'` (ship-check finding): ls-files -u
      # prints `<mode> <sha> <stage>\t<path>`, so awk's whitespace split
      # truncates `data/foo bar.json` to `data/foo`. The checkout below would
      # then fail, the unmerged entry would survive, and the checkout would be
      # left in exactly the permanently-blocked state the self-heal above
      # exists to prevent.
      UNMERGED=$(git ls-files -u | cut -f2- | sort -u)
      if [ -n "$UNMERGED" ]; then
        echo "::error::[$TAG] merge landed but restoring the autostash conflicted — resolving these paths back to the merged commit:"
        echo "$UNMERGED" | sed "s/^/[$TAG]   /"
        while IFS= read -r U; do
          [ -n "$U" ] || continue
          git checkout HEAD -- "$U" 2>/dev/null \
            || echo "::error::[$TAG] could not restore $U to the merged commit — resolve by hand"
        done <<EOF
$UNMERGED
EOF
        echo "::error::[$TAG] the working-tree content that conflicted is SAFE in the most recent 'autostash' entry — inspect with: git stash list; git stash show -p stash@{0}"
        # Its own reason, not "diverged" (ship-check finding): the merge DID
        # land, so behindCount is 0 by now and a snapshot saying
        # `diverged — 0 commit(s) behind` reads as a contradiction in the
        # owner's morning email.
        REASON="autostash-conflict"
      else
        echo "[$TAG] recovered — merged origin/main into the local checkout"
        clear_refused_snapshot
        push_recovered_checkout
        exit 0
      fi
    else
      echo "::error::[$TAG] merge of origin/main failed — aborting and refusing rather than leaving a half-merged shared checkout"
      if git rev-parse -q --verify MERGE_HEAD >/dev/null 2>&1; then
        git merge --abort 2>/dev/null || echo "::error::[$TAG] git merge --abort itself failed — checkout may be mid-merge, investigate by hand"
      fi
      REASON="diverged"
    fi
  fi
fi

echo "::error::[$TAG] ff-only merge still blocked after snapshot reset — real divergence or dirty files outside data/audit/. Refusing to run on stale code."
if [ -n "$BLOCKING" ]; then
  echo "::error::[$TAG] blocked by (dirty AND moved by origin/main): $(echo "$BLOCKING" | tr '\n' ' ')"
fi
echo "::error::[$TAG] investigate: git -C '$REPO_DIR' status --short; git -C '$REPO_DIR' rev-list --count HEAD..origin/main"
write_refused_snapshot "$REASON" "$REMAINING_DIRTY" "$BLOCKING"
exit 1
