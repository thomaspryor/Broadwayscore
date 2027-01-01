#!/usr/bin/env bash
# Push to remote with retry and automatic conflict resolution for state files.
#
# Usage:
#   bash scripts/lib/push-with-retry.sh [max_retries] [branch]
#
# Defaults: 7 retries, main branch.
# Exits 0 on success, 4 when a LOCAL pre-push hook rejected the push (BRO-2879:
# deterministic, so it stops after the first such attempt and prints the hook's
# own text; ledger reason "hook-rejected") or when GitHub refused the push with
# HTTP 403 because the token lacks contents: write (BRO-5306; ledger reason
# "permission-denied"), 1 on any other failure. Failure covers all THREE loop exits, not
# just exhaustion: the overall-deadline abort and the early break to the Git
# Data API fallback exit 1 too. The durable ledger row says which one fired
# (retries-exhausted / retries-exhausted(deadline) / retries-exhausted(early-fallback)).
#
# Conflict resolution strategy:
#   1. Try git push (fast path, no conflict)
#   2. On failure: fetch remote, attempt rebase
#   3. If rebase has conflicts:
#      a. Modify/delete conflicts (e.g., --unknown renamed to --named-critic
#         on remote): accept the deletion — remote already has the better version
#      b. collection-state/ or audit/ files: keep local run's data
#      c. Other data files: accept remote version
#   4. If rebase still fails: abort and try merge with same auto-resolution
#   5. Retry with random jitter to avoid thundering herd
#
# Key insight: git swaps ours/theirs semantics between rebase and merge:
#   - Rebase: "ours" = remote base, "theirs" = our commits being replayed
#   - Merge:  "ours" = our branch,  "theirs" = remote being merged in
# This script handles both correctly.
#
# Before calling: git add + git commit must already be done.
# After calling: downstream if: always() steps still run on failure.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/push-mutex.sh
source "$SCRIPT_DIR/push-mutex.sh"
# shellcheck source=scripts/lib/disk-floor-check.sh
source "$SCRIPT_DIR/disk-floor-check.sh"
# shellcheck source=scripts/lib/heal-phantom-shallow.sh
source "$SCRIPT_DIR/heal-phantom-shallow.sh"
# shellcheck source=scripts/lib/modify-delete-conflict.sh
source "$SCRIPT_DIR/modify-delete-conflict.sh"   # is_modify_delete (BRO-5494)
# shellcheck source=scripts/lib/push-api-retry-budget.sh
source "$SCRIPT_DIR/push-api-retry-budget.sh"    # api_fallback_max_retries (BRO-4688)
ensure_disk_floor   # task #968: self-heal low-disk before the push that needs the space

# BRO-5551: the merge=ours driver for this script's own rebase, rebase
# --continue, merge and cherry-pick calls (scripts/lib/merge-keep-run.sh says
# why). Passed per command with -c and never stored in config, so a human's
# merge and land.yml keep setup-local-data.sh's `true`. A -c value does not
# survive into a later `rebase --continue` process, so that call passes it
# again. The directory is single-quoted inside the driver command: fine for
# runner and worktree paths, which never contain a quote.
_keep_run_driver() { printf "merge.ours.driver=bash '%s/merge-keep-run.sh' %s %%O %%A %%B %%P" "$SCRIPT_DIR" "$1"; }

MAX_RETRIES=${1:-7}
# BRO-2554: validate BEFORE any arithmetic touches it (the fallback-after
# calculation a few lines below is a `$(( ))` arithmetic context, where an
# unvalidated non-numeric value is treated as a VARIABLE NAME — e.g. a caller
# passing "origin" as $1, an easy mistake since this script's usage is
# `[max_retries] [branch]`, not `[remote] [branch]`. That name is unset, so
# `set -u` (line 32) throws a confusing "unbound variable" deep in the script
# instead of a clear usage error at the top. Checked here, right after the
# assignment and before push_mutex_acquire/detect-stale-merge-head run further
# down — a malformed invocation never takes the cross-session push mutex.
# Rejects leading zeros ("08", "010"), not just non-digits: bash arithmetic
# treats a leading-0 numeral as OCTAL, which either throws its own confusing
# "value too great for base" error (08, 09 — not valid octal digits) or
# silently computes the WRONG decimal value (010 -> 8) instead of crashing —
# both are exactly the class of confusing failure this check exists to
# prevent, not just the plain-non-numeric case (adversarial review finding,
# confirmed live: `bash -c 'echo $(( 08 ))'` errors, `$(( 010 ))` silently
# yields 8).
if ! [[ "$MAX_RETRIES" =~ ^(0|[1-9][0-9]*)$ ]]; then
  echo "usage: $0 [max_retries] [branch]" >&2
  echo "  max_retries must be a non-negative integer with no leading zeros (got: '$MAX_RETRIES')" >&2
  exit 1
fi
# BRANCH: a plain name (e.g. "main") means "push the LOCAL branch literally
# named that" — NOT current HEAD. In a worktree checked out on a feature
# branch, local `main` is a separate ref pinned at worktree-creation time
# and never advances, so `git push origin main` there pushes that stale ref
# every single time (always rejected non-fast-forward — indistinguishable
# from real remote churn; task #1772, ~50 consecutive failures traced to
# this in a live incident, root-caused to exactly this). Confirmed via a
# full grep audit of every call site in .github/workflows/ and scripts/
# (2026-08-18): no caller anywhere in this repo passes a plain branch name
# other than "main" — every explicit refspec already uses the "HEAD:x" form
# handled below. So EVERY plain name is normalized to "HEAD:<name>" here,
# not just the unset-default case: on a normal main-branch checkout HEAD
# already equals local main's tip, so this is byte-identical to the old
# behavior for every existing caller; in a worktree on another branch it
# correctly pushes current HEAD instead of the stale same-named local ref.
BRANCH=${2:-main}
if [[ "$BRANCH" != *:* ]]; then
  BRANCH="HEAD:$BRANCH"
fi

# BRO-3425 / BRO-3873 step 5: scripts/hooks/pre-push refuses a direct push to
# main unless the pusher is CI or this script. This marker is how the hook
# tells the two apart (scripts/lib/direct-push-guard.sh: allow:push-with-
# retry-bot, logged outside CI). Bots — every workflow step, the launchd
# daemons, autonomous runners — keep their direct push exactly as before.
# A SESSION typing `bash scripts/lib/push-with-retry.sh … main` by hand is
# stopped earlier, at the Bash tool, by ~/.claude/hooks/pre-push-review-gate.sh;
# this export is not a session escape hatch. Only set when unset so a caller
# that deliberately marks itself otherwise is respected.
export PUSH_WITH_RETRY_CALLER="${PUSH_WITH_RETRY_CALLER:-bot}"

# ── Hang guards (Notion 39d637c5 / task #183) ────────────────────────────────
# Under high commit churn on a busy main, a `git fetch`/`git push` can stall on an
# open-but-idle HTTP connection to the remote (git has NO default low-speed abort),
# so the retry loop — bounded only in its *sleeps*, not its git ops — could sit
# in_progress for 20-25+ min. The `Record pipeline success` step in test.yml hung
# exactly this way (8 consecutive Data Validation jobs, 2026-07-14), and the job
# has no timeout-minutes so it rode the 6h default. Three layers below bound the
# wall-clock regardless of remote behaviour:
#   1. GIT low-speed config on every network op → git self-aborts a stalled xfer.
#   2. A portable `timeout` wrapper → hard SIGTERM/SIGKILL if git ignores (1).
#   3. An overall loop deadline (checked between attempts) → never exceed budget.
# All fail-OPEN: a missing `timeout` binary (stock macOS dev boxes) or a slow-but-
# progressing transfer is never blocked — the guards only kill genuine stalls.
#
# PUSH_DEADLINE_SEC sizing (task #458, 2026-07-26): 240s bounds *stalls* fine,
# but under this repo's very high main-branch commit churn (many concurrent cron
# workflows writing to main every few minutes), a GENUINE (non-stalled) fetch→
# rebase-conflict→abort→merge-fallback cycle measured ~3 min of real computation
# on update-show-status.yml's push step (run 30186060030) — the per-op network
# timeouts don't cover this because the cost is local (rebase/merge + node
# conflict-resolution scripts across however many commits landed since our
# checkout), not a stalled transfer. At 240s the loop only fit ~1.3 such cycles
# before self-aborting, so the old "All push attempts failed after 7 attempts"
# was misleading — only ~2 real cycles ever ran. FIXED for BRO-2839: the loop
# now records which of its three exits fired (_LOCAL_ATTEMPTS_MADE /
# _ABORT_QUALIFIER at the loop head), so the message and the durable telemetry
# both name the real completed-attempt count and say "deadline" or
# "early-fallback" rather than filing every early exit as full exhaustion.
#
# DO NOT raise this SHARED default — ~15 of the 100+ callers have 5-10 min job
# timeouts (e.g. check-cron-health.yml, daily-digest.yml, update-deploy-
# watermark.yml) and push only small audit files that resolve in well under 240s
# today; raising the shared ceiling would let a genuine high-churn conflict on
# THEM run long enough to be hard-killed by GitHub's job timeout instead of this
# script's own controlled exit — losing the failure telemetry (record_push_
# failure below) and any `if: always()` follow-up steps (ship-check finding on
# this task, Codex adversarial review). Callers that measurably need more real
# cycles (like update-show-status.yml's "Commit and push changes" step) should
# override via `PUSH_DEADLINE_SEC=600 bash scripts/lib/push-with-retry.sh` at
# their own call site, after confirming their OWN job-timeout headroom.
GIT_NET_TIMEOUT_SEC=${GIT_NET_TIMEOUT_SEC:-90}   # hard cap per fetch/push op
GIT_LOW_SPEED_TIME=${GIT_LOW_SPEED_TIME:-45}     # git aborts if <1KB/s this long
PUSH_DEADLINE_SEC=${PUSH_DEADLINE_SEC:-240}      # overall wall-clock budget (~4 min); override per-caller for measured high-churn cost
# Leading zeros ("0900") read as octal in $(( )) and kill the script mid-loop
# under set -e: normalize numeric values to base 10 once (BRO-5261 retro-review).
case "$PUSH_DEADLINE_SEC" in ''|*[!0-9]*) ;; *) PUSH_DEADLINE_SEC=$((10#$PUSH_DEADLINE_SEC)) ;; esac
case "$GIT_NET_TIMEOUT_SEC" in ''|*[!0-9]*) ;; *) GIT_NET_TIMEOUT_SEC=$((10#$GIT_NET_TIMEOUT_SEC)) ;; esac

# BRO-2800: in-iteration deadline bound. The deadline above used to be checked
# only at the TOP of each retry-loop iteration, so an iteration that began just
# before it could run every network op it contains at the full
# GIT_NET_TIMEOUT_SEC (+10s kill) — pre-resolution push, explicit fetch, bare
# fallback / widen fetches, post-resolution push, content-survival fetches —
# and overshoot by several minutes. Callers kept raising their own job
# timeout-minutes instead (BRO-2370, BRO-2799). Now, INSIDE the retry loop
# only (_PWR_IN_LOOP), each fetch/push gets min(GIT_NET_TIMEOUT_SEC,
# max(PUSH_OP_MIN_TIMEOUT_SEC, time left)) — so far from the deadline nothing
# changes, and past it each op is capped at PUSH_OP_MIN_TIMEOUT_SEC — and the
# loop also re-checks the deadline after the pre-resolution push and again
# after the fetch phase (both points where nothing has been resolved yet, so
# breaking abandons no resolved commit). The post-resolution push is never
# skipped (it publishes a resolution; see task #183 below), only clamped.
# Honest residual bound past the deadline: one in-flight op that started just
# before it (<= GIT_NET_TIMEOUT_SEC+10), local rebase/merge CPU (not a network
# op, not clamped; measured ~3 min worst case, task #458), then at most the
# post-resolution push at PUSH_OP_MIN_TIMEOUT_SEC+10, and after ANY push that
# reports success its two content-survival fetches at the FULL
# GIT_NET_TIMEOUT_SEC+10 each (unclamped since BRO-2800's edb2f4ad: they decide
# whether the push really landed), plus the Git Data API fallback. BRO-2824
# stops its retries at the remaining deadline and BRO-3125 clamps each of its
# ops and sleeps the same way, so a fallback started past the deadline runs
# one attempt: tip lookups at PUSH_OP_MIN_TIMEOUT_SEC+10 each, the ref update
# at its full cap (~3 min total with the defaults, plus REST blob uploads on
# that path; see push-via-git-api.sh's BRO-3125 comment). A legitimately slow
# deepen/unshallow fetch is only clamped when less than GIT_NET_TIMEOUT_SEC
# remains; if it then times out, the loop-top check breaks as before.
# Post-loop network ops (API fallback, its post-success fetch) keep the full
# GIT_NET_TIMEOUT_SEC; the attempt-1 entry ls-remote runs inside the loop and
# is clamped like the rest.
PUSH_OP_MIN_TIMEOUT_SEC=${PUSH_OP_MIN_TIMEOUT_SEC:-20}
# 0 is rejected too: `timeout 0` means NO timeout, the opposite of a floor.
# "05" is 5 (base 10), not the default.
case "$PUSH_OP_MIN_TIMEOUT_SEC" in ''|*[!0-9]*) PUSH_OP_MIN_TIMEOUT_SEC=20 ;; *) PUSH_OP_MIN_TIMEOUT_SEC=$((10#$PUSH_OP_MIN_TIMEOUT_SEC)) ;; esac
[ "$PUSH_OP_MIN_TIMEOUT_SEC" -eq 0 ] && PUSH_OP_MIN_TIMEOUT_SEC=20
# BRO-9632: ~40 steps lower GIT_NET_TIMEOUT_SEC to 30 so a stalled connection
# does not burn 90s. But the FIRST shallow fetch of a long job legitimately takes
# 25-55s, so with a 30s cap every attempt was killed at the same point and none
# could succeed (Scrape New Aggregators run 52154460252: 7 of 7 fetches rc=124;
# the next step fetched the same range in 53s under the default cap). After one
# fetch timeout, later FETCHES in this run get this cap instead. Only ever
# raises, pushes keep the caller's cap, and the deadline clamp still applies.
PUSH_FETCH_TIMEOUT_ESCALATED_SEC=${PUSH_FETCH_TIMEOUT_ESCALATED_SEC:-90}
case "$PUSH_FETCH_TIMEOUT_ESCALATED_SEC" in ''|*[!0-9]*) PUSH_FETCH_TIMEOUT_ESCALATED_SEC=90 ;; *) PUSH_FETCH_TIMEOUT_ESCALATED_SEC=$((10#$PUSH_FETCH_TIMEOUT_ESCALATED_SEC)) ;; esac
_FETCH_TIMEOUT_SEC="$GIT_NET_TIMEOUT_SEC"
_PWR_IN_LOOP=0
# The cap the most recent fetch/push actually ran under, for log lines (a
# clamped op dies at its own cap, not GIT_NET_TIMEOUT_SEC — printing the wrong
# number would reintroduce the misattribution BRO-2732/BRO-2373 fixed).
_LAST_NET_TIMEOUT="$GIT_NET_TIMEOUT_SEC"

# Task #1792: how many failed local fetch+rebase+push attempts to tolerate
# before trying the Git Data API fallback (below), instead of waiting for the
# full $MAX_RETRIES/deadline exhaustion. Default floors at 3 — the backoff
# comment further down notes pushes against busy main "almost always succeed
# within 2-3 attempts", so a lower floor would fire on ordinary transient
# contention, not just the sustained-loss case this exists for — and scales
# with MAX_RETRIES so a caller overriding it to e.g. 30 doesn't get an
# early-trigger that fires at the same fixed attempt 3 every time.
_default_fallback_after=$(( (MAX_RETRIES + 1) / 2 ))
[ "$_default_fallback_after" -lt 3 ] && _default_fallback_after=3
PUSH_API_FALLBACK_AFTER_ATTEMPTS=${PUSH_API_FALLBACK_AFTER_ATTEMPTS:-$_default_fallback_after}

# coreutils `timeout` on Linux/CI, `gtimeout` on macOS+coreutils, else absent.
_TIMEOUT_BIN="$(command -v timeout 2>/dev/null || command -v gtimeout 2>/dev/null || true)"
_timeout() {  # _timeout <secs> <cmd...> — fail-open (run directly) if no binary
  local secs="$1"; shift
  if [ -n "$_TIMEOUT_BIN" ]; then
    "$_TIMEOUT_BIN" -k 10 "$secs" "$@"
  else
    "$@"
  fi
}
# Network-op wrappers: hard timeout + git-native low-speed abort. The lowSpeed
# config is HTTP-only (no-op on SSH remotes); the timeout wraps ALL transports
# (intended — a hung SSH push should die too, and 90s is generous for a real one).
# Sets _LAST_NET_TIMEOUT (no subshell, so the value is visible to the log lines
# afterwards). Any oddity (non-numeric GIT_NET_TIMEOUT_SEC/PUSH_DEADLINE_SEC)
# falls back to GIT_NET_TIMEOUT_SEC unchanged.
_set_net_op_timeout() {  # _set_net_op_timeout [cap], default GIT_NET_TIMEOUT_SEC
  local cap="${1:-$GIT_NET_TIMEOUT_SEC}"
  _LAST_NET_TIMEOUT="$cap"
  [ "$_PWR_IN_LOOP" = "1" ] || return 0
  case "$cap$PUSH_DEADLINE_SEC" in ''|*[!0-9]*) return 0 ;; esac
  local left=$(( PUSH_DEADLINE_SEC - SECONDS ))
  [ "$left" -lt "$PUSH_OP_MIN_TIMEOUT_SEC" ] && left="$PUSH_OP_MIN_TIMEOUT_SEC"
  [ "$left" -lt "$cap" ] && _LAST_NET_TIMEOUT="$left"
  return 0
}
git_fetch() {
  _set_net_op_timeout "$_FETCH_TIMEOUT_SEC"  # BRO-2800: kept above the waiver comment, which must stay adjacent to the fetch
  # unbounded-fetch-ok: this is the transport WRAPPER, not a call site. Every
  # invocation passes its own depth bound through "$@" (FETCH_DEPTH_ARGS below,
  # computed by scripts/lib/shallow-fetch-args.js whenever the checkout is
  # shallow). scripts/audit-unbounded-fetch.js cannot see through "$@", so the
  # waiver lives here rather than as a fake flag on the git line.
  _timeout "$_LAST_NET_TIMEOUT" \
    git -c "http.lowSpeedLimit=1000" -c "http.lowSpeedTime=${GIT_LOW_SPEED_TIME}" fetch "$@"
}
git_push() {
  # --progress (BRO-2373): git suppresses progress on a non-TTY stderr unless it
  # is asked for, so until now a push that burned the full GIT_NET_TIMEOUT_SEC
  # logged NOTHING — its duration could only be inferred from the gap between the
  # surrounding echoes. Measured on run 33733248666 (Rebuild Reviews Data,
  # 2026-09-03): three consecutive attempts at 90.005s / 90.005s / 90.036s, i.e.
  # every attempt is rc=124 off the `timeout` wrapper, while the same run's
  # fetches finished in 0-1s. 384 retries-exhausted rows in 3 days across 36
  # workflows (origin/push-retry-failures:failures.jsonl) hang off this wall.
  #
  # The fix for that wall depends on WHERE the 90s goes, and the two candidates
  # imply opposite changes: local pack generation (Enumerating/Counting/
  # Compressing) is CPU and argues for bounding what the deepened shallow clone
  # has to enumerate, while transfer (Writing objects, which prints byte count
  # AND throughput) is network and argues for the timeout/payload. This flag is
  # the only thing that separates them, and it prints on EVERY attempt rather
  # than only on the ones we thought to instrument. Three prior "ROOT-CAUSE FIX"
  # passes over this file (tasks #394, #464) inferred the cause from log gaps and
  # were wrong; the one that held (#466) measured first.
  #
  # Cost, measured non-TTY: 147 -> 1536 bytes on a 12-object push, 22 -> 11173
  # bytes on a 4003-object one. Ticks are percentage-bounded (~100 per phase),
  # not time-bounded, so a 90s stall does not grow the output; worst case is
  # ~11KB x MAX_RETRIES x 2 call sites, well under GHA's per-job limit. Progress
  # goes to stderr, and no code path on the push side captures or parses it
  # (_fetch_with_captured_stderr is fetch-only); both call sites use the bare
  # `if git_push ...` form. Under `timeout -k 10` the flag also flushes partial
  # progress before the kill where the old code emitted zero bytes, which is
  # precisely the rc=124 case this exists to diagnose.
  #
  # BRO-2879: stderr AND stdout are captured to a temp file, replayed
  # (credential-redacted, to stderr) once git returns, and classified. stdout
  # matters: git does not send a pre-push hook's stdout to stderr, and
  # scripts/hooks/pre-push echoes its verdicts there, so a stderr-only capture
  # never saw "non-fast-forward" and turned every lost race into exit 4
  # (BRO-4656). Classified, so the retry loop can tell a deterministic
  # LOCAL pre-push hook rejection from a race. This is the ONE place all three
  # git_push_traced exits funnel through, so the classification cannot be missed
  # by the skip-diagnostics or mktemp-fail-open paths. Cost: --progress lines
  # now appear when the push returns rather than live (a timeout kill still
  # replays whatever git wrote before dying). Fail-open: no mktemp or no node
  # means the push runs as before and the attempt stays "race-or-other".
  _PUSH_LAST_CLASS="race-or-other"
  _PUSH_LAST_HOOK_TEXT=""
  local _perr _prc=0 _hook_path
  _perr=$(mktemp 2>/dev/null) || _perr=""
  _set_net_op_timeout
  if [ -z "$_perr" ]; then
    _timeout "$_LAST_NET_TIMEOUT" \
      git -c "http.lowSpeedLimit=1000" -c "http.lowSpeedTime=${GIT_LOW_SPEED_TIME}" push --progress "$@"
    return $?
  fi
  chmod 600 "$_perr" 2>/dev/null || true
  _timeout "$_LAST_NET_TIMEOUT" \
    git -c "http.lowSpeedLimit=1000" -c "http.lowSpeedTime=${GIT_LOW_SPEED_TIME}" push --progress "$@" >"$_perr" 2>&1 || _prc=$?
  _redact_creds <"$_perr" >&2 || true
  case "$_prc" in
    0|124|137|143) ;;  # success, or a timeout kill whose silence is not a hook verdict
    *)
      # BRO-5306: classify on every non-timeout failure, not only when a hook
      # is installed: a token without contents: write (permission-denied) is
      # a CI-side failure, where no pre-push hook exists.
      if command -v node >/dev/null 2>&1 && [ -f "$SCRIPT_DIR/../push-diagnostics-cli.js" ]; then
        _PUSH_LAST_CLASS=$(node "$SCRIPT_DIR/../push-diagnostics-cli.js" classify-push-stderr "$_perr" 2>/dev/null || echo "race-or-other")
        case "$_PUSH_LAST_CLASS" in
          hook-rejected|permission-denied|race-or-other) ;;
          *) _PUSH_LAST_CLASS="race-or-other" ;;
        esac
      fi
      if [ "$_PUSH_LAST_CLASS" = "hook-rejected" ]; then
        # Only when a pre-push hook is actually installed (honours core.hooksPath):
        # with none (CI), a "failed to push" can never be a local hook's verdict.
        _hook_path=$(git rev-parse --git-path hooks/pre-push 2>/dev/null || true)
        if [ -n "$_hook_path" ] && [ -x "$_hook_path" ]; then
          _PUSH_LAST_HOOK_TEXT=$(node "$SCRIPT_DIR/../push-diagnostics-cli.js" hook-text "$_perr" 2>/dev/null || true)
        else
          _PUSH_LAST_CLASS="race-or-other"
        fi
      fi
      ;;
  esac
  rm -f "$_perr" 2>/dev/null || true
  return $_prc
}

# BRO-2879: a local pre-push hook rejection is a pure function of the tree being
# pushed, so attempts 2..N (each a fetch + rebase) can never succeed, and the
# Git Data API fallback's disqualifier list would point the operator at the
# wrong machinery. Stop at once, say what the hook said, exit 4 (1 stays
# "exhausted"; 4 = "a local hook said no, retrying is futile"). The first-write-
# wins ledger row records "hook-rejected" instead of retries-exhausted.
abort_if_hook_rejected() {
  abort_if_permission_denied "$1"
  [ "${_PUSH_LAST_CLASS:-}" = "hook-rejected" ] || return 0
  echo "::error::push-with-retry: push attempt $1 was REJECTED BY A LOCAL PRE-PUSH HOOK — a deterministic rejection of the tree being pushed, not a race or a timeout. Not retrying (the identical rejection would repeat on every attempt) and skipping the Git Data API fallback. Fix what the hook names and push again. Hook output:"
  printf '%s\n' "${_PUSH_LAST_HOOK_TEXT:-"(the hook printed nothing)"}" | sed 's/^/    hook: /'
  record_push_failure "hook-rejected" "$1"
  restore_head_if_moved "hook-rejected"
  exit 4
}

# BRO-5306: GitHub refused the push with HTTP 403 because the token cannot
# write (2026-10-13: 6 local attempts + the Git Data API fallback burned on
# "Permission to ... denied to github-actions[bot]", and the log never said
# why). Deterministic like a hook rejection, and the API fallback uses the same
# token so it 403s too. Same exit 4 (= deterministic, retrying is futile), so
# rebuild-fast-push-cycle.js fails instead of redoing. Called from
# abort_if_hook_rejected so every abort site covers both classes.
abort_if_permission_denied() {
  [ "${_PUSH_LAST_CLASS:-}" = "permission-denied" ] || return 0
  echo "::error::push-with-retry: push attempt $1 was REFUSED BY GITHUB WITH HTTP 403 (permission denied) — the token cannot write to this repository. Add 'permissions: contents: write' to the workflow job (or give the token write access). Not retrying and skipping the Git Data API fallback: both use the same token and would 403 identically."
  record_push_failure "permission-denied" "$1"
  restore_head_if_moved "permission-denied"
  exit 4
}

# BRO-3213: --progress above answers "pack generation vs Writing-objects
# transfer" — but a measured live hang (Opening Night Express run
# 34694172162, 2026-09-12) showed ZERO bytes of --progress output for the
# FULL 90s, ruling out both: pack generation prints "Enumerating objects"
# near-instantly, and the transfer phase prints byte/throughput progress as
# it goes. The hang is stalling even earlier — the connection/TLS/ref-
# advertisement round trip, before pack-objects is even invoked — a phase
# --progress has nothing to say about. GIT_TRACE_CURL exposes that phase.
#
# Routed to its OWN temp file (GIT_TRACE_CURL accepts a path, verified
# locally — writes there directly, untouched by fd redirection) rather than
# sharing git_push's inherited stderr, so it can never interleave with or
# alter the existing --progress output on that stream. GIT_TRACE_CURL_NO_DATA=1
# suppresses the raw TLS/pack-byte dump (verified locally: without it, curl
# logs the full binary TLS handshake and pack payload — unbounded and
# useless; with it, only header/info lines remain). Classification and
# credential redaction are pure JS (scripts/lib/push-diagnostics.js, unit
# tested) — this wrapper only READS/classifies the trace on a timeout
# failure; every push still WRITES one (a small, bounded git-side cost since
# NO_DATA suppresses the payload), immediately deleted below regardless of
# outcome (adversarial review, BRO-3213: the original wording overclaimed
# "unaffected").
#
# PUSH_SKIP_STALL_DIAGNOSTICS=1 disables this wrapper's tracing entirely
# (falls back to plain git_push) — an escape hatch matching this file's
# existing PUSH_SKIP_CONFLICT_CHECK/PUSH_API_FALLBACK_DISABLE convention, for
# a future git/curl version where GIT_TRACE_CURL misbehaves, without needing
# a revert+redeploy (adversarial review finding: the ledger-only
# PUSH_SKIP_FAILURE_LEDGER switch doesn't touch trace collection itself).
#
# BRO-3358: GIT_TRACE_CURL above answers "how far did the CONNECT phase get"
# but is a WIRE trace — it has nothing to say about what git itself is doing
# BETWEEN wire events, e.g. a blocking credential-helper child process
# spawned mid-transport (measured locally: `gh auth git-credential store`
# costing 0.18-0.35s). CI resolves credentials through a DIFFERENT path
# (http.extraheader from actions/checkout) than a local credential helper, so
# whether something analogous blocks there is unknown until a real failure is
# captured. GIT_TRACE2_PERF is the right instrument for that (see
# push-diagnostics.js's header comment for why GIT_TRACE_PERFORMANCE, the
# more obvious-looking option, cannot work here: it only logs a region on
# LEAVE, so the phase that's still running at kill time never prints).
#
# PUSH_TRACE2_DIAGNOSTICS=1 (DEFAULT OFF, unlike the always-on curl trace
# above) additionally captures a GIT_TRACE2_PERF trace for this call and, on
# a timeout failure, prints which child process (if any) was still running
# when the kill hit. Default off because this is diagnostic instrumentation
# for one unsolved incident, not a permanent feature — enabled per-workflow
# via that workflow's own env: block (currently: process-feedback.yml only,
# BRO-3358's highest-frequency/fastest-signal call site) rather than
# repo-wide, so a bug in this NEW path can only ever affect the one enabled
# workflow while a real CI failure is captured and the credential-helper
# hypothesis is confirmed or ruled out.
#
# Sets $_LAST_STALL_PHASE as a side effect (bare assignment — this runs at
# the same non-function retry-loop scope as pre_push_rc/post_push_rc, see
# BRO-2732's identical note above), RESET at the top of every call so a
# non-timeout result on a LATER attempt can never inherit an EARLIER
# attempt's stale timeout classification into the final ledger row
# (adversarial review finding — the first cut only ever wrote this var, never
# cleared it). A caller that ultimately exhausts all retries folds the LAST
# attempt's own phase into record_push_failure's durable ledger row, closing
# the gap that previously required manually re-pulling a specific run's raw
# CI log (exactly what this session did by hand) to learn anything past
# "rc=124".
_LAST_STALL_PHASE="unknown"
# BRO-2839: reported alongside the phase, never folded INTO it — the phase
# string's value space is asserted by push-with-retry.stall-diagnostics.test.sh
# and documented in push-ledger.js, and widening it would break both. Reset per
# call for the same reason _LAST_STALL_PHASE is (a later non-timeout attempt
# must not inherit an earlier attempt's classification into the ledger row).
_LAST_STALL_SERVICE="unknown"
# BRO-3465: one-line forms of the trace-census and (PUSH_TRACE2_DIAGNOSTICS=1)
# trace2-summary diagnostics, folded into record_push_failure's ledger rows so
# a captured stall is readable from the durable ledger instead of one run's raw
# CI log (BRO-3355 needed exactly that archaeology: its census would have shown
# upload-pack traffic from the pre-push hook's `git fetch --unshallow`, BRO-3320).
# Same per-call reset and last-attempt semantics as _LAST_STALL_PHASE: a later
# non-timeout attempt clears an earlier attempt's census.
_LAST_TRACE_CENSUS=""
_LAST_TRACE2_SUMMARY=""
_LAST_CONFLICT_PATHS=""
# Collapse a multi-line diagnostic to one ledger-safe line: lines are joined
# with "|", every remaining control character (tabs, CR, ESC…) is dropped, and
# the result is capped at $1 BYTES (head -c counts bytes on BSD and GNU alike;
# cut -c does not). A cap can split a multi-byte character; readers decode it
# as U+FFFD, and push-ledger.js re-caps by characters for the durable ledger.
# The JSON builders escape quotes and backslashes.
_diag_oneline() {
  paste -sd '|' - | tr -d '\000-\037\177' | head -c "$1"
}
git_push_traced() {
  # trace2_file is declared (and left "") even when PUSH_TRACE2_DIAGNOSTICS is
  # unset, NOT left to spring into existence only inside the `if` below: this
  # file runs under `set -euo pipefail`, and the RETURN trap below
  # unconditionally expands "$trace2_file" on EVERY call — an undeclared local
  # would be an unbound-variable error under `set -u` on every push in all
  # ~157 call sites, not just the ones that opt in (caught in review before
  # this ever ran for real).
  local trace_file rc kill_ts trace2_file=""
  _LAST_STALL_PHASE="unknown"
  _LAST_STALL_SERVICE="unknown"
  _LAST_TRACE_CENSUS=""
  _LAST_TRACE2_SUMMARY=""
  if [ "${PUSH_SKIP_STALL_DIAGNOSTICS:-}" = "1" ]; then
    git_push "$@"
    return $?
  fi
  # No predictable-path fallback if mktemp fails (adversarial review finding:
  # the original `|| echo "/tmp/...$$.$RANDOM"` fallback could have git
  # create that file honoring the process umask, or follow a pre-existing
  # symlink at that guessable path — a credential-bearing trace file is the
  # wrong thing to ever write somewhere non-exclusively-created). Fail open
  # on the DIAGNOSTIC only — the push itself still runs untraced rather than
  # not running at all.
  trace_file=$(mktemp 2>/dev/null) || { git_push "$@"; return $?; }
  chmod 600 "$trace_file" 2>/dev/null || true
  # BRO-3358: a second, independent temp file for the GIT_TRACE2_PERF capture
  # — never shared with trace_file above, so a future format change to either
  # trace can't corrupt the other. Same fail-open rule: if mktemp fails here,
  # trace2_file simply stays "" and the push runs with curl-trace diagnostics
  # only, never blocked on the second capture.
  if [ "${PUSH_TRACE2_DIAGNOSTICS:-}" = "1" ]; then
    trace2_file=$(mktemp 2>/dev/null) || true
    [ -n "$trace2_file" ] && chmod 600 "$trace2_file" 2>/dev/null || true
  fi
  # RETURN trap (not a manual `rm -f` at the bottom): covers every exit from
  # this function, including one this file's own future edits might add
  # (adversarial review finding — cleanup must not depend on control flow
  # reaching a specific line). Does not protect against the whole SCRIPT
  # being SIGKILLed before this function returns; the outer `timeout -k 10`
  # only kills the inner `git` process, not this bash function, so that
  # residual window is CI-runner-teardown-bounded, not open-ended.
  #
  # Self-clearing (`trap - RETURN` as the trap's OWN last action, follow-up
  # adversarial review): `trap ... RETURN` set inside a function is NOT
  # function-call-scoped — verified empirically — it stays registered in the
  # shell's global trap table after this function returns (confirmed via
  # `trap -p RETURN`), even though it does not actually refire for an
  # unrelated function's return. Explicitly clearing it here removes any
  # dependence on that non-obvious, easy-to-get-wrong behavior and guarantees
  # this function never silently clobbers a RETURN trap some future caller or
  # sourced file relies on.
  #
  # `rm -f "$trace_file" "$trace2_file"` is always safe here even when
  # trace2_file="" — `rm -f` on an empty-string argument is a silent no-op,
  # not an error, and the variable is always DECLARED (see the `local` line
  # above) so this never hits the unbound-variable case under `set -u`.
  trap 'rm -f "$trace_file" "$trace2_file" 2>/dev/null || true; trap - RETURN' RETURN
  if [ -n "$trace2_file" ]; then
    GIT_TRACE_CURL_NO_DATA=1 GIT_TRACE_CURL="$trace_file" GIT_TRACE2_PERF="$trace2_file" git_push "$@"
  else
    GIT_TRACE_CURL_NO_DATA=1 GIT_TRACE_CURL="$trace_file" git_push "$@"
  fi
  rc=$?
  # BRO-2839: kill wall-clock, captured on the SAME clock the trace's own lines
  # use, immediately after the timeout wrapper returns. The stall this card is
  # about is the SILENCE AFTER the last trace line (measured: 28.3s of a 30s
  # attempt on run 34852355418), so without a kill timestamp the largest
  # measurable interval is the ~1s connect round trip and the thing that
  # actually killed the job is invisible. An elapsed-since-fork duration would
  # NOT do: git writes its first trace line only once it starts connecting, so
  # elapsed silently folds process startup in and puts the two endpoints in
  # different coordinate systems (second-opinion review finding).
  if [ "$rc" -ne 0 ] && command -v node >/dev/null 2>&1 \
       && [ -f "$SCRIPT_DIR/../push-diagnostics-cli.js" ]; then
    case "$rc" in
      124|137|143)
        # Captured INSIDE the timeout case, not before it: this runs in ~153
        # workflows, and a SUCCESSFUL push should not pay two extra `date`
        # forks per attempt for a diagnostic only the failure path reads
        # (ship-check finding). BSD `date` has no %N — fall back to whole
        # seconds rather than emit a literal "N" the parser would reject. That
        # costs sub-second precision on macOS only (CI is GNU date), measured
        # against gaps of tens of seconds.
        kill_ts=$(date +%H:%M:%S.%N 2>/dev/null || true)
        case "$kill_ts" in *N* | '') kill_ts="$(date +%H:%M:%S).000" || true ;; esac
        _LAST_STALL_PHASE=$(node "$SCRIPT_DIR/../push-diagnostics-cli.js" classify "$trace_file" 2>/dev/null || echo "unknown")
        _LAST_STALL_SERVICE=$(node "$SCRIPT_DIR/../push-diagnostics-cli.js" service "$trace_file" 2>/dev/null || echo "unknown")
        echo "  git-transport stall phase: $_LAST_STALL_PHASE (service: $_LAST_STALL_SERVICE)"
        echo "  where the time went: $(node "$SCRIPT_DIR/../push-diagnostics-cli.js" timeline "$trace_file" "$kill_ts" 2>/dev/null || echo 'timeline unavailable')"
        # Whole-file provenance. The redacted tail below is a keyhole (its cap
        # is bytes, not exchanges), and two BRO-2839 runs showed nothing but
        # upload-pack response headers in it with no way to tell whether
        # receive-pack traffic existed earlier in the SAME file. A `git push`
        # produces receive-pack exchanges and nothing else (verified locally
        # from both a full and a depth-1 shallow clone of this repo), so a
        # non-zero upload-pack count here is the anomaly to chase. Exception:
        # where setup-local-data.sh ran, push.negotiate (BRO-10071) starts each
        # push with a short `git fetch --negotiate-only`, which is upload-pack.
        local _census_raw
        _census_raw=$(node "$SCRIPT_DIR/../push-diagnostics-cli.js" census "$trace_file" 2>/dev/null || true)
        [ -n "$_census_raw" ] && printf '%s\n' "$_census_raw" | sed 's/^/    trace-census: /'
        _LAST_TRACE_CENSUS=$(printf '%s' "$_census_raw" | _diag_oneline 300 || true)
        # 8000 (not the 2000 default): the tail is the only durable record of a
        # failure nobody can reproduce on demand, and 2000 bytes was not even
        # enough to contain one request line on the runs that prompted this card.
        node "$SCRIPT_DIR/../push-diagnostics-cli.js" redact-tail "$trace_file" 8000 2>/dev/null \
          | sed 's/^/    curl-trace: /' || true
        # BRO-3358: same kill_ts as above (one `date` call per attempt,
        # shared by both diagnostics — two separate kill timestamps could
        # disagree by the gap between the two `date` forks and make the two
        # traces describe slightly different "now"s).
        if [ -n "$trace2_file" ]; then
          local _trace2_raw
          _trace2_raw=$(node "$SCRIPT_DIR/../push-diagnostics-cli.js" trace2-summary "$trace2_file" "$kill_ts" 2>/dev/null || true)
          [ -n "$_trace2_raw" ] && printf '%s\n' "$_trace2_raw" | sed 's/^/    trace2: /'
          _LAST_TRACE2_SUMMARY=$(printf '%s' "$_trace2_raw" | _diag_oneline 500 || true)
          node "$SCRIPT_DIR/../push-diagnostics-cli.js" redact-tail "$trace2_file" 8000 2>/dev/null \
            | sed 's/^/    trace2-raw: /' || true
        fi
        ;;
    esac
  fi
  return $rc
}
# BRO-2732: classify a FAILED git_push's exit status for the log. git_push runs
# git under `_timeout ... -k 10` above, and when timeout kills git mid-transport
# git prints NOTHING of its own — so a fast REJECTION (git's own stderr visible,
# ~1s) and a full-$GIT_NET_TIMEOUT_SEC transport HANG (silent) were
# INDISTINGUISHABLE in CI logs. That is BRO-2732's defect #2 ("the retry wrapper
# swallows the underlying git stderr... arguably the more expensive bug"): the
# rebuild-reviews.yml push failures could not be diagnosed from a run log at all.
# Task #1810 already fixed the fully-silent case at the post-resolution site by
# adding a message, but without the rc the two causes still read the same.
#
# GNU timeout exits 124 when the TERM it sends suffices and 137 (128+9) when it
# has to escalate to the `-k 10` KILL; BOTH are reachable here. When
# $_TIMEOUT_BIN is absent (the fail-open branch of _timeout — e.g. macOS without
# coreutils) git runs UNWRAPPED, so neither code can originate from a timeout and
# the plain rc is reported instead. Kept as one helper next to the `-k 10` that
# produces those codes rather than duplicated inline per call site, so the two
# sites cannot drift apart.
#
# Pure string formatting: no side effects, no git stderr, no ledger write —
# nothing here can carry a credential (contrast redact_git_stderr() below, which
# exists for the paths that DO capture git's stderr). Deliberately does NOT call
# record_push_failure(): that function's durable telemetry write is gated to the
# FIRST call per invocation, so recording a merely TRANSIENT post-resolution
# timeout — one a later attempt often recovers from — would write a durable
# "push failed" row for a run that ultimately SUCCEEDED, and
# scripts/lib/push-retry-deadman.js would surface healthy runs as failures.
describe_push_rc() {
  case "$1" in
    124) echo "timeout: killed mid-transport at the ${_LAST_NET_TIMEOUT}s cap (rc=124, SIGTERM), so git printed no error of its own — a transport HANG, not a rejection" ;;
    137) echo "rc=137 (SIGKILL) with no git error of its own — almost always _timeout escalating past the ${_LAST_NET_TIMEOUT}s cap via -k 10, i.e. a transport HANG; an external SIGKILL (OOM killer) produces the same code, so check runner memory before ruling out a rejection" ;;
    143) echo "rc=143 (SIGTERM) with no git error of its own — busybox timeout reports the signal rather than 124; treat as a transport HANG at the ${_LAST_NET_TIMEOUT}s cap" ;;
    *)   echo "rc=$1 — git's own stderr above carries the rejection reason" ;;
  esac
}

# Strips credential-shaped text out of captured git stderr before it's echoed
# to CI logs (ship-check adversarial finding, task #1849). Two passes:
#  1. Embedded URL userinfo — https://x-access-token:TOKEN@github.com/...,
#     used by the review-texts/private-repo callers of this shared script.
#  2. Authorization header values — defense-in-depth for the extraheader-based
#     auth actions/checkout normally uses (a base64 token in
#     http.<url>.extraheader, never URL-embedded); git does not echo this in
#     ordinary fetch failures, but redact on sight rather than assume.
_redact_creds() {
  sed -E \
    -e 's#://[^/@[:space:]]*@#://***@#g' \
    -e 's#([Aa][Uu][Tt][Hh][Oo][Rr][Ii][Zz][Aa][Tt][Ii][Oo][Nn]:? *)(([Bb][Aa][Ss][Ii][Cc]|[Bb][Ee][Aa][Rr][Ee][Rr]) +)?[A-Za-z0-9+/=_.-]{8,}#\1[REDACTED]#g'
}

# Task #1849: the shallow-fetch block's two retry-loop fetch attempts
# (explicit-refspec + bare-form fallback) both swallowed stderr via
# `2>/dev/null`, so a real incident (data-health-check.yml run 32399332590,
# 2026-08-20: all 25 retries failed identically at rc=128) left CI logs with
# only the rc code, never the actual git error — impossible to root-cause
# without reproducing live. This wrapper captures stderr to a temp file and
# echoes its (redacted, truncated) tail whenever the fetch fails, so the next
# failure is diagnosable from its own log instead of requiring a fresh
# incident. Success path is unaffected — no output beyond what callers already
# print. Always cleans up its temp file, on both outcomes.
#
# BRO-4603: a phantom .git/shallow entry makes EVERY fetch fail instantly with
# "error in object: unshallow <sha>", so retrying the same fetch can never
# succeed (card-verifiability-audit run 36999684962 lost 5/5 attempts,
# opening-night-express run 37190310392 lost 7/7). On that exact error, drop
# the phantom entries (heal-phantom-shallow.sh) and retry this fetch once.
#
# Sets _FETCH_STALLED=true when the last fetch's stderr shows a transfer that
# stopped moving or was cut, as opposed to a refusal by the server (BRO-9632).
_FETCH_STALLED=false
_fetch_with_captured_stderr() {
  local errfile
  _FETCH_STALLED=false
  errfile=$(mktemp 2>/dev/null || echo "/tmp/push-retry-fetch-err.$$.$RANDOM")
  chmod 600 "$errfile" 2>/dev/null || true
  git_fetch "$@" 2>"$errfile"
  local rc=$?
  if [ "$rc" -ne 0 ] && [ -s "$errfile" ]; then
    echo "  fetch stderr: $(tail -c 800 "$errfile" | _redact_creds | tr '\n' ' ')"
    if is_phantom_shallow_error "$(cat "$errfile" 2>/dev/null)" && heal_phantom_shallow; then
      echo "  retrying the same fetch after the phantom-shallow heal"
      git_fetch "$@" 2>"$errfile"
      rc=$?
      if [ "$rc" -ne 0 ] && [ -s "$errfile" ]; then
        echo "  fetch stderr (after heal): $(tail -c 800 "$errfile" | _redact_creds | tr '\n' ' ')"
      fi
    fi
  fi
  if [ "$rc" -ne 0 ] && grep -qiE 'operation too slow|curl (18|28|56|92)|timed out|early EOF|unexpected disconnect|connection reset|recv failure|returned error: 5|gnutls recv|ssl_read' "$errfile" 2>/dev/null; then
    _FETCH_STALLED=true
  fi
  rm -f "$errfile" 2>/dev/null || true
  return $rc
}

# BRO-3662: `git rebase` can fail BEFORE it starts — a pre-flight refusal
# ("cannot rebase: You have unstaged changes" / "your index contains
# uncommitted changes") when the worktree or index is dirty. The old call site
# discarded stderr with 2>/dev/null, so that refusal was reported as "Rebase had
# conflicts", ran the 4-round resolve loop against ZERO conflicted files, and
# fell through to `git merge -X ours` — the path that resolves conflicting hunks
# in OUR favour and can silently discard a concurrent writer's changes.
# process-feedback.yml run 34852355418 did exactly this on all 10 retry attempts.
#
# Mirrors _fetch_with_captured_stderr above (mktemp fallback, chmod 600, rc
# immediately after the git call, _redact_creds, always cleans up). Sets
# _REBASE_REFUSAL_REASON to the real git error when — and only when — the rebase
# provably never started; empty means "a genuine conflict, handle as before".
# Diagnostics only: the caller's control flow is unchanged either way.
_REBASE_REFUSAL_REASON=""
# Resolve a rebase state dir. Prefers _marker_git_path (detect-stale-merge-head
# .sh, which uses --path-format=absolute) but that source is deliberately
# fail-OPEN above, so it may be undefined — fall back to the plain --git-path
# idiom already used at sync-audit-checkout.sh:229-232.
_rebase_state_dir() {
  if command -v _marker_git_path >/dev/null 2>&1; then
    _marker_git_path "$(pwd)" "$1"
  else
    git rev-parse --git-path "$1" 2>/dev/null
  fi
}
# BRO-6986: a conflict-resolved `GIT_EDITOR=true git rebase --continue` finishes
# the rebase (rebase-merge/ is gone, HEAD is on the new tip) but git leaves
# .git/REBASE_HEAD behind. Nothing is in progress, yet the next
# push-with-retry.sh call in the same job (the opening-night poller's collect
# checkpoint push -> its final rebuilt-data push, 11 minutes apart) trips the
# BRO-142 stale-marker guard below and fails the whole run. Only a REBASE_HEAD
# with NO rebase-merge/ or rebase-apply/ beside it is orphaned: a live
# conflict stop always has one, so a genuine in-progress rebase is untouched.
_drop_orphan_rebase_head() {
  local head_path rm_dir ra_dir
  head_path=$(_rebase_state_dir REBASE_HEAD)
  rm_dir=$(_rebase_state_dir rebase-merge)
  ra_dir=$(_rebase_state_dir rebase-apply)
  [ -n "$head_path" ] && [ -f "$head_path" ] || return 0
  [ -n "$rm_dir" ] && [ -n "$ra_dir" ] || return 0
  [ ! -d "$rm_dir" ] && [ ! -d "$ra_dir" ] || return 0
  rm -f "$head_path" 2>/dev/null || true
}
_rebase_with_captured_stderr() {
  local errfile
  errfile=$(mktemp 2>/dev/null || echo "/tmp/push-retry-rebase-err.$$.$RANDOM")
  chmod 600 "$errfile" 2>/dev/null || true
  git -c "$(_keep_run_driver B)" rebase -X theirs "origin/$PULL_BRANCH" 2>"$errfile"
  local rc=$?
  _REBASE_REFUSAL_REASON=""
  if [ "$rc" -ne 0 ]; then
    # Declared before assignment on purpose: `local x=$(...)` returns the exit
    # status of `local`, NOT of the substitution, so the rc capture below would
    # silently always read 0.
    local rm_dir ra_dir conflicted conflicted_rc
    rm_dir=$(_rebase_state_dir rebase-merge)
    ra_dir=$(_rebase_state_dir rebase-apply)
    conflicted=$(git diff --name-only --diff-filter=U 2>/dev/null)
    conflicted_rc=$?
    # "Never started" requires POSITIVE evidence on all three counts, not merely
    # the absence of a signal (ship-check/Codex finding): both state-dir lookups
    # must actually have RESOLVED (non-empty path) and show no directory, and
    # the conflict query must have SUCCEEDED and come back empty. A failed
    # lookup returns "" and a failed query returns "" too — treating either as
    # "no state exists" would let this branch claim a rebase never started
    # without ever establishing it, and then skip the --abort that a genuinely
    # half-started rebase needs.
    if [ -n "$rm_dir" ] && [ -n "$ra_dir" ] \
         && [ ! -d "$rm_dir" ] && [ ! -d "$ra_dir" ] \
         && [ "$conflicted_rc" -eq 0 ] && [ -z "$conflicted" ]; then
      _REBASE_REFUSAL_REASON=$(tail -c 800 "$errfile" 2>/dev/null | _redact_creds | tr '\n' ' ')
      [ -n "$_REBASE_REFUSAL_REASON" ] || _REBASE_REFUSAL_REASON="git printed no error"
    fi
    # BRO-4219: keep the (redacted) stderr for _rebase_with_promisor_retry
    # regardless of whether the rebase started — a partial-clone lazy-fetch
    # failure can die either before the first pick (no state dir, would read
    # as a refusal above) or mid-pick (state dir present, zero conflicts).
    # Whole stderr (64K cap), NOT the 800-byte tail the refusal reason uses:
    # the classifier must see an earlier CONFLICT line to refuse the retry.
    _REBASE_LAST_STDERR=$(tail -c 65536 "$errfile" 2>/dev/null | _redact_creds || true)
  fi
  rm -f "$errfile" 2>/dev/null || true
  return $rc
}

# BRO-4219: retry a rebase that died because of a PARTIAL-CLONE lazy fetch.
# The opening-night poller (like land.yml, autonomous-merge.yml and
# check-direct-push-to-main.yml before it) checks out with `fetch-depth: 0` +
# `filter: blob:none`: full commit graph, so every merge-base/ancestry/orphan
# check here works exactly as on a full clone and `--is-shallow-repository`
# is false (none of the shallow-bounding paths engage), but historical blobs
# are fetched lazily, in batches, the first time git reads them. Mid-rebase a
# batch can name a blob the rebase itself just wrote; GitHub answers `not our
# ref`, the batch dies and the rebase fails with NO conflict (land-branch.js,
# run 36351955579). Untreated, that stderr reads as a BRO-3662 pre-flight
# refusal (no state dir, zero conflicted files) and falls through to
# `git merge -X ours` — a topology change over a transient fetch error. A
# fresh rebase sees the blobs the failed pass wrote, so retrying gets further
# each time; that is what cured Land, and it is all this does. Classifier =
# scripts/lib/promisor-fetch-failure.js's CLI (the one definition land-branch.js
# uses — CLAUDE.md §15, no second regex here). Gated on the clone actually being
# a promisor clone, so the ~130 ordinary callers take the unchanged path:
# _rebase_with_captured_stderr's own result, first try, no classification
# (the promisor check runs BEFORE any node call). Kill switch:
# PUSH_SKIP_PROMISOR_RETRY=1 (same convention as PUSH_SKIP_CONFLICT_CHECK /
# PUSH_SKIP_UNSHALLOW) restores the pre-BRO-4219 flow on a partial clone
# without a code revert — the blobless checkout itself is then exactly what
# check-direct-push-to-main.yml and autonomous-merge.yml run today.
_is_partial_clone() {
  [ "$(git config --get remote.origin.promisor 2>/dev/null || true)" = "true" ]
}
_is_promisor_fetch_failure() {  # reads $_REBASE_LAST_STDERR; exit 0 = retry
  [ -n "${_REBASE_LAST_STDERR:-}" ] || return 1
  if ! command -v node >/dev/null 2>&1 || [ ! -f "$SCRIPT_DIR/promisor-fetch-failure.js" ]; then
    # Loud, not silent: on a partial clone with no classifier the rebase
    # failure takes the pre-BRO-4219 path, and the log should say why.
    echo "  ::warning::push-with-retry: partial clone but promisor-fetch-failure.js / node unavailable — cannot classify the rebase failure, taking the ordinary path (BRO-4219)"
    return 1
  fi
  # Exit 2 (classifier usage/read error) is "not a promisor failure" too: the
  # classifier failing must never widen the retry.
  printf '%s' "$_REBASE_LAST_STDERR" | _timeout 30 node "$SCRIPT_DIR/promisor-fetch-failure.js" - 2>/dev/null
}
_REBASE_LAST_STDERR=""
PROMISOR_REBASE_RETRIES=3
_rebase_with_promisor_retry() {
  local attempt=0
  while :; do
    _REBASE_LAST_STDERR=""
    if _rebase_with_captured_stderr; then return 0; fi
    _is_partial_clone || return 1
    [ "${PUSH_SKIP_PROMISOR_RETRY:-}" != "1" ] || return 1
    attempt=$((attempt + 1))
    if [ "$attempt" -gt "$PROMISOR_REBASE_RETRIES" ] || ! _is_promisor_fetch_failure; then
      return 1  # ordinary failure: _REBASE_REFUSAL_REASON / conflict paths handle it as before
    fi
    # Annotation carries the stderr TAIL only (GitHub truncates long ::warning
    # lines); the classifier above saw the whole capture.
    echo "  ::warning::push-with-retry: rebase hit a partial-clone lazy-fetch failure ($(git --version 2>/dev/null || echo 'git ?')) — retry $attempt/$PROMISOR_REBASE_RETRIES (BRO-4219): $(printf '%s' "$_REBASE_LAST_STDERR" | tail -c 800 | tr '\n' ' ')"
    # A rebase that died mid-pick left state behind; one that died before the
    # first pick left none — abort is a harmless no-op in that case.
    git rebase --abort 2>/dev/null || true
  done
}

# Best-effort failure telemetry (task #394). Appends a JSONL record when a push is
# abandoned — the no-op-rebase abort, an early loop exit (deadline / early-fallback), or full retry exhaustion below — so
# repeated exhaustion is DETECTABLE instead of silent-forever. health-check.js
# surfaces data/audit/push-retry-failures.jsonl as the "Push-retry deadman" row.
# Fail-OPEN: a telemetry write must never break or block the push flow.
# NOTE on persistence: when the failed push is the ONLY write in a CI job, this
# local file dies with the runner before it can be committed. In that pure-CI-fail
# case the durable signal is the ::error:: annotation plus the fact that the
# explicit-destination fetch below prevents the no-op in the first place. The log
# reliably captures local runs and any job that lands a LATER successful push.
PUSH_FAILURE_LOG="${PUSH_FAILURE_LOG:-$SCRIPT_DIR/../../data/audit/push-retry-failures.jsonl}"
# _FAILURE_TELEMETRY_SENT: fires the durable (git-branch) telemetry write
# only on this invocation's FIRST call to record_push_failure(), not every
# one (task: push-retry-failure telemetry, 2026-08-23, /plan-review'd —
# three independent reviewers caught that this function is called from
# MULTIPLE points inside the retry loop under real contention, not only once
# at final exhaustion — e.g. line ~994/~1551's commit-dropped-post-push path
# can recur across attempts. One durable record per invocation is enough to
# make the failure OBSERVABLE; spawning a background process per retry
# attempt would waste runner resources for zero additional signal value).
# The LOCAL log below is unaffected — it still appends on every call, as
# before, for full-detail post-hoc debugging when a later job's log survives.
_FAILURE_TELEMETRY_SENT=false
# BRO-3148: a failed push exits 1 and the runner throws the job's commits away,
# so the only trace used to be a generic "All push attempts failed". Name the
# files the caller committed (entry merge-base..entry HEAD) so the loss is
# visible in the run annotations and in the durable failure ledger. Computed
# once per run. Approximate: the base is origin/<branch> as known at script
# start, so on a stale origin ref the list can include files main already has.
_UNPUSHED_DONE=false
_UNPUSHED_COUNT=""
_UNPUSHED_LIST=""
compute_unpushed_files() {
  [ "$_UNPUSHED_DONE" = "true" ] && return 0
  _UNPUSHED_DONE=true
  [ -n "${SCRIPT_ENTRY_HEAD:-}" ] && [ -n "${SCRIPT_ENTRY_BASE:-}" ] || return 0
  local files
  files="$(git diff --name-only "$SCRIPT_ENTRY_BASE" "$SCRIPT_ENTRY_HEAD" 2>/dev/null)" || return 0
  _UNPUSHED_COUNT="$(printf '%s' "$files" | grep -c . || true)"
  _UNPUSHED_LIST="$(printf '%s\n' "$files" | head -20 | paste -sd, - 2>/dev/null || true)"
}
# Called from the EXIT trap on any nonzero exit, so every abort path (hook
# rejection, shallow ancestry, no-op rebase, conflict markers, exhaustion, a
# set -e crash) names what it discarded, not just the final exhaustion block.
announce_unpushed_work() {
  [ -n "${SCRIPT_ENTRY_HEAD:-}" ] || return 0
  compute_unpushed_files
  local msg
  if [ -z "${SCRIPT_ENTRY_BASE:-}" ]; then
    msg="This job's commits (HEAD ${SCRIPT_ENTRY_HEAD:0:10}) did not reach ${PULL_BRANCH:-main}; file list unknown (no origin merge-base at script start)."
  elif [ "${_UNPUSHED_COUNT:-0}" = "0" ]; then
    return 0
  else
    local more=""
    [ "$_UNPUSHED_COUNT" -gt 20 ] && more=" (+$((_UNPUSHED_COUNT - 20)) more)"
    msg="$_UNPUSHED_COUNT file(s) committed by this job did not reach ${PULL_BRANCH:-main} and are lost when the runner ends unless a push-rescue branch is reported below (approximate list): ${_UNPUSHED_LIST//,/, }$more"
  fi
  # Workflow-command escaping: % first, then CR and LF.
  msg="${msg//'%'/%25}"; msg="${msg//$'\r'/%0D}"; msg="${msg//$'\n'/%0A}"
  echo "::error title=push-with-retry discarded unpushed work::$msg"
}

# BRO-6615: in the review-texts repo, ADDED review files cannot ride the Git
# Data API fallback (the ownership gate needs a working tree, BRO-5589), so a
# fully failed push used to drop new reviews with the runner (run 41013824281
# lost 29 files). Push the unpushed head to a fresh push-rescue/* branch
# (creating a new ref cannot lose a race to main); replay-push-rescue.yml
# restores the added files through the ownership gate. Fail-open: never
# changes this script's exit code. PUSH_RESCUE_DISABLE=1 turns it off.
rescue_unpushed_review_texts() {
  [ "${PUSH_API_REVIEW_TEXTS:-}" = "1" ] || return 0
  [ "${PUSH_RESCUE_DISABLE:-}" = "1" ] && return 0
  # Exit 4 = a pre-push hook or the token refused the push. Rescuing would route
  # around that refusal (the replay runs in a fresh clone with no hook).
  [ "${rc:-0}" = "4" ] && return 0
  [ -n "${SCRIPT_ENTRY_HEAD:-}" ] && [ -n "${SCRIPT_ENTRY_BASE:-}" ] || return 0
  command -v node >/dev/null 2>&1 && [ -f "$SCRIPT_DIR/push-rescue.js" ] || return 0
  _timeout $(( GIT_NET_TIMEOUT_SEC + 30 )) node "$SCRIPT_DIR/push-rescue.js" rescue "$SCRIPT_ENTRY_BASE" "$SCRIPT_ENTRY_HEAD" || true
}

record_push_failure() {
  local reason="${1:-unknown}" attempt="${2:-0}"
  # autostash-conflict is recorded after the push itself, and
  # commit-dropped-post-push mid-loop (a later attempt may still land), so
  # neither carries an unpushed-file list; the EXIT trap computes it if the
  # run really ends nonzero.
  case "$reason" in autostash-conflict|commit-dropped-post-push*) ;; *) compute_unpushed_files ;; esac
  local ts remote workflow
  ts=$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo unknown)
  remote=$(git remote get-url origin 2>/dev/null | sed -E 's#.*[/:]##; s#\.git$##' || echo unknown)
  # workflow (task #1842, same class as task #1791): the ledger previously had
  # no way to say WHICH of this repo's ~150 push-with-retry.sh callers hit a
  # given failure — the "Push-retry deadman" digest check
  # (scripts/lib/push-retry-deadman.js) could only report a raw count,
  # forcing manual Actions-run-history archaeology to find the responsible
  # workflow (confirmed cost: ~20min + tripped gh-poll-block.sh doing exactly
  # that for THIS card). $GITHUB_WORKFLOW is free-text (the yml's `name:`,
  # e.g. "Rebuild Reviews (Fast)") — unlike $remote above (sed-forced to a
  # bare hostname/repo segment), it isn't structurally safe to interpolate
  # into a JSON string. Escape backslashes before quotes (order matters — an
  # already-escaped quote's backslash must not itself be re-escaped) so a
  # workflow name containing '"' or '\' can't produce a malformed JSON line;
  # readJsonlLedgerOrNull() (scripts/health-check.js) silently drops
  # malformed lines, which would make exactly the record this field exists to
  # surface vanish undetected.
  workflow=$(printf '%s' "${GITHUB_WORKFLOW:-unknown}" | sed 's/\\/\\\\/g; s/"/\\"/g')
  mkdir -p "$(dirname "$PUSH_FAILURE_LOG")" 2>/dev/null || true
  # BRO-3213: the LAST curl-trace-classified stall phase observed by
  # git_push_traced() during this invocation (see its definition above),
  # e.g. "request-sent-awaiting-response" or "no-trace" (rc!=124/137/143, a
  # rejection rather than a hang, or the diagnostics CLI wasn't available).
  # Recorded here — on the terminal exhaustion/abort paths only, same as the
  # rest of this function — so the row that actually matters (a push that
  # never recovered) carries WHICH network phase it died in, closing the gap
  # that previously required manually re-pulling a run's raw CI log.
  # BRO-2839: stallService rides ALONGSIDE stallPhase as its own field. A
  # `git push` can only produce receive-pack exchanges (verified locally from
  # both a full and a depth-1 shallow clone of this repo: every push trace
  # contains receive-pack and zero upload-pack lines), so a row whose
  # stallService is anything else is describing an exchange the push did not
  # make, and its stallPhase must NOT be read as the push's own stall. That
  # distinction was previously unrecordable, which is how every row since
  # 2026-09-13 came to read "response-received-then-stalled" regardless.
  # Like stallPhase, this reflects the LAST attempt only — record_push_failure
  # fires once per invocation, on terminal exhaustion.
  # BRO-3465: the trace diagnostics are keyed in only when captured (a timed-out
  # attempt), so ordinary rows keep their historical shape. Already one line
  # with no control characters (_diag_oneline); escape \ and " like workflow.
  local diag_fields=""
  if [ -n "${_LAST_TRACE_CENSUS:-}" ]; then
    diag_fields="${diag_fields},\"traceCensus\":\"$(printf '%s' "$_LAST_TRACE_CENSUS" | sed 's/\\/\\\\/g; s/"/\\"/g')\""
  fi
  if [ -n "${_LAST_TRACE2_SUMMARY:-}" ]; then
    diag_fields="${diag_fields},\"trace2Summary\":\"$(printf '%s' "$_LAST_TRACE2_SUMMARY" | sed 's/\\/\\\\/g; s/"/\\"/g')\""
  fi
  # BRO-4688: an autostash-conflict row names the file(s) whose uncommitted edit lost
  # to upstream, so the next fix targets the real path instead of guessing from the
  # workflow name (the ledger had 54 rows/day and no path).
  if [ -n "${_LAST_CONFLICT_PATHS:-}" ]; then
    diag_fields="${diag_fields},\"conflictPaths\":\"$(printf '%s' "$_LAST_CONFLICT_PATHS" | head -c 400 | tr '\000-\037\177' ' ' | sed 's/\\/\\\\/g; s/"/\\"/g')\""
  fi
  printf '{"ts":"%s","branch":"%s","remote":"%s","reason":"%s","attempt":%s,"maxRetries":%s,"ci":%s,"workflow":"%s","stallPhase":"%s","stallService":"%s"%s}\n' \
    "$ts" "${PULL_BRANCH:-?}" "$remote" "$reason" "$attempt" "${MAX_RETRIES:-?}" \
    "$([ -n "${GITHUB_ACTIONS:-}" ] && echo true || echo false)" \
    "$workflow" "${_LAST_STALL_PHASE:-unknown}" "${_LAST_STALL_SERVICE:-unknown}" "$diag_fields" \
    >> "$PUSH_FAILURE_LOG" 2>/dev/null || true

  # Durable telemetry (task: push-retry-failure telemetry, 2026-08-23).
  # SYNCHRONOUS but HARD-CAPPED at 15s via the existing _timeout helper above
  # (not backgrounded+disowned) — deliberate choice over fire-and-forget: a
  # GitHub Actions step's process group can be reaped moments after the
  # step's own script exits, so a truly backgrounded child has no guarantee
  # of surviving long enough to complete its CAS write on an ephemeral
  # runner. 15s (not the original 5s — ship-check adversarial review caught
  # that 5s killed record-push-retry-failure.js's own CAS retry logic before
  # it could complete even ONE attempt cycle under real contention, making
  # the retry budget theoretical rather than real; see that script's header
  # CALLING CONTRACT for the matching arithmetic — its 6-attempt/full-jitter
  # budget is sized to fit inside this 15s ceiling with margin) is still a
  # small, PREDICTABLE latency tax — a world apart from the original design 3
  # independent plan-review reviewers flagged (an unbounded-feeling wait,
  # called from inside a hot loop, up to ~25x per invocation in the
  # documented worst case). Firing only once per invocation (the
  # _FAILURE_TELEMETRY_SENT gate above) already bounds the worst-case total
  # added latency to this single 15s cap, not 15s times the retry count.
  # PUSH_SKIP_FAILURE_LEDGER=1 disables it independently of PUSH_SKIP_LEDGER
  # (the unrelated push-success ledger's own switch).
  if [ "$_FAILURE_TELEMETRY_SENT" = "false" ] \
     && [ "${PUSH_SKIP_FAILURE_LEDGER:-}" != "1" ] \
     && command -v node >/dev/null 2>&1 \
     && [ -f "$SCRIPT_DIR/../record-push-retry-failure.js" ]; then
    _FAILURE_TELEMETRY_SENT=true
    _timeout 15 node "$SCRIPT_DIR/../record-push-retry-failure.js" \
      "--reason=$reason" "--attempt=$attempt" "--max-retries=${MAX_RETRIES:-0}" \
      "--branch=${PULL_BRANCH:-main}" "--remote=$remote" \
      "--workflow=$workflow" "--ci=$([ -n "${GITHUB_ACTIONS:-}" ] && echo true || echo false)" \
      "--stall-phase=${_LAST_STALL_PHASE:-unknown}" \
      "--stall-service=${_LAST_STALL_SERVICE:-unknown}" \
      ${_UNPUSHED_COUNT:+"--unpushed-count=$_UNPUSHED_COUNT"} \
      ${_UNPUSHED_LIST:+"--unpushed-files=$_UNPUSHED_LIST"} \
      "--trace-census=${_LAST_TRACE_CENSUS:-}" \
      "--trace2-summary=${_LAST_TRACE2_SUMMARY:-}" \
      "--conflict-paths=${_LAST_CONFLICT_PATHS:-}" \
      >/dev/null 2>&1 || true
  fi
}

# Scan the paths on stdin (one per line) for conflict markers. Exit 0 clean,
# 1 markers found, anything else = the scan itself did not run to the end.
# The list goes through a file, never argv: a clone hundreds of commits behind
# main listed 17,279 paths (1.07 MB), over macOS ARG_MAX, and the failed exec
# was reported as a conflict marker (BRO-10459 follow-up; BRO-6687 fixed the
# same call in run-push-audits.sh). mktemp or a short write fails closed.
_scan_conflict_markers() {
  local list rc=0
  list=$(mktemp "${TMPDIR:-/tmp}/push-retry-cm.XXXXXX") || return 3
  if cat >"$list"; then
    _timeout 30 node "$SCRIPT_DIR/conflict-markers.js" "--files-from=$list" || rc=$?
  else
    rc=3
  fi
  rm -f "$list"
  return "$rc"
}

# Pre-push conflict-marker guard (root-cause fix, 2026-06-29 / Notion 38e637c5).
# A bad enrich-reviews rebase once committed unresolved git conflict markers into a
# review-text JSON file (commit 09e78a7a), making it invalid JSON; the file was then
# silently dropped from reviews.json and reddened validate-review-texts on main. This
# guard scans the files about to be pushed — staged changes plus any commits ahead of
# the remote — for start-of-line conflict markers and ABORTS before the push if any
# are found. RUNS BEFORE EVERY push attempt in the retry loop (not just at startup),
# so a marker introduced by this script's own rebase/merge auto-resolution can't slip
# through on a later iteration. Detection lives in scripts/lib/conflict-markers.js
# (unit-tested): it matches the <<<<<<< opener / >>>>>>> closer, NOT the bare =======
# separator, so Markdown setext headings don't trip it. A literal 7+ "<"/">" run at
# line start is treated as a marker; for the rare legitimate case (a fixture/doc that
# embeds one on purpose) bypass with PUSH_SKIP_CONFLICT_CHECK=1.
assert_no_conflict_markers() {
  [ "${PUSH_SKIP_CONFLICT_CHECK:-}" = "1" ] && return 0
  command -v node >/dev/null 2>&1 || return 0  # detector needs node; skip if absent

  local files=""
  # Staged changes (added/copied/modified — skip deletions).
  files=$(git diff --no-renames --cached --name-only --diff-filter=ACM 2>/dev/null || true)
  # Commits ahead of the remote tip (the corruption class: a marker that got
  # committed by a bad rebase and is now queued to push).
  local outgoing_base="${_BRANCH_RUN_BASE:-origin/$PULL_BRANCH}"
  if git rev-parse --verify --quiet "$outgoing_base" >/dev/null 2>&1; then
    local outgoing
    if [ -n "${_BRANCH_RUN_BASE:-}" ]; then
      # BRO-9632: a branch run pushes only what came after its dispatch commit.
      outgoing=$(git diff --no-renames --name-only --diff-filter=ACM "$outgoing_base"..HEAD 2>/dev/null || true)
    else
      # Three dots: only what this push adds. Two dots also lists every file main
      # changed since the merge base. No merge base (shallow clone): use two dots.
      outgoing=$(git diff --no-renames --name-only --diff-filter=ACM "origin/$PULL_BRANCH"...HEAD 2>/dev/null) \
        || outgoing=$(git diff --no-renames --name-only --diff-filter=ACM "origin/$PULL_BRANCH"..HEAD 2>/dev/null || true)
    fi
    files=$(printf '%s\n%s\n' "$files" "$outgoing")
  fi

  # Dedup + drop blanks, keep only files that still exist on disk.
  local existing=()
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    [ -f "$f" ] || continue
    existing+=("$f")
  done < <(printf '%s\n' "$files" | sort -u)

  [ ${#existing[@]} -eq 0 ] && return 0

  # BRO-2370 follow-up (second-opinion review finding): this and
  # assert_no_orphan_commit's node call below were the only two operations in
  # the retry loop with NO per-call timeout, unlike git_fetch/git_push's
  # GIT_NET_TIMEOUT_SEC wrapping. Both are local (file reads / git-log, no
  # network), so a hang here was always low-probability — but data-health-
  # check.yml's two commit steps just had their external timeout-minutes cap
  # removed (900s deadline governs them instead), which widened the ceiling on
  # ANY unbounded operation in this script from ~17min to the job's 180min. 30s
  # is generous for a local file scan; _timeout fails open (runs uncapped) if
  # no timeout binary exists, matching this file's other _timeout call sites.
  local scan_rc=0
  printf '%s\n' ${existing[@]+"${existing[@]}"} | _scan_conflict_markers || scan_rc=$?
  if [ "$scan_rc" -gt 1 ]; then
    # No marker was seen, so HEAD is not proven corrupt: refuse, but leave it alone.
    echo "::error::Refusing to push: the conflict-marker scan of ${#existing[@]} file(s) did not finish (exit $scan_rc). Nothing was reset. Re-run, or bypass with PUSH_SKIP_CONFLICT_CHECK=1."
    exit 1
  fi
  if [ "$scan_rc" -eq 1 ]; then
    echo "::error::Refusing to push: one or more staged/outgoing files contain unresolved git conflict markers (see paths above). This is the corruption class that committed invalid JSON to review-texts (commit 09e78a7a). Resolve the markers, re-commit, then push. Bypass only if these are intentional fixture lines: PUSH_SKIP_CONFLICT_CHECK=1."
    # `command -v`: the autostash block calls this guard before restore_head_if_moved
    # is defined (nothing has moved HEAD at that point, so there is nothing to restore).
    command -v restore_head_if_moved >/dev/null 2>&1 && restore_head_if_moved "conflict-markers" 1  # force: the descendant IS the corruption (task #769 exception)
    exit 1
  fi
}

# Pre-push parentless-commit guard (root-cause fix, task #209 / Notion 3a2637c5).
# On 2026-07-19 the opening-night poller fast-path (which pushes through THIS
# helper) committed a PARENTLESS root commit (53ff06a4a7a) whose tree was a full
# repo snapshot, then a merge/rebase path here folded it into main via an
# unrelated-histories merge — leaving main with a SECOND repo root that doubled
# clone weight and corrupted per-file history. The shallow-checkout enabler is
# fixed at the source (fetch-depth: 0 on the poller), but this is the catch-all:
# NO commit ahead of the remote tip may be parentless, regardless of how HEAD
# got unborn. The true repo root is an ancestor of origin/$PULL_BRANCH and never
# appears in origin/$PULL_BRANCH..HEAD, so any parentless outgoing commit is a
# bug. RUNS BEFORE EVERY push attempt (like the conflict-marker guard) so a
# parentless commit produced by this script's own rebase/merge/reset resolution
# can't slip through on a later iteration. Detector: scripts/check-orphan-commits.js
# (unit-tested). Fail-open if the base ref or node is unavailable.
assert_no_orphan_commit() {
  command -v node >/dev/null 2>&1 || return 0  # detector needs node; skip if absent
  [ -f "$SCRIPT_DIR/../check-orphan-commits.js" ] || return 0
  git rev-parse --verify --quiet "origin/$PULL_BRANCH" >/dev/null 2>&1 || return 0

  # BRO-2370 follow-up — see assert_no_conflict_markers' identical comment above.
  local _orc=0 _orefresh=skipped
  _timeout 30 node "$SCRIPT_DIR/../check-orphan-commits.js" --range="origin/$PULL_BRANCH..HEAD" || _orc=$?
  # BRO-8968: exit 3 = origin/$PULL_BRANCH and HEAD share no merge-base, so the
  # range can't be judged (it used to overflow the detector's buffer and read
  # as an orphan). Refresh the remote-tracking ref and re-check: a stale/foreign
  # local ref then passes; a genuinely rootless HEAD (task #209) still has no
  # common ancestor after a SUCCESSFUL refresh and is refused as before.
  if [ "$_orc" -eq 3 ]; then
    echo "::warning::push-with-retry: origin/$PULL_BRANCH and HEAD share no merge-base before the orphan check; refreshing origin/$PULL_BRANCH and re-checking (BRO-8968)"
    if [ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = "false" ]; then
      # unbounded-fetch-ok: complete (non-shallow) checkout only; negotiation against local haves keeps it cheap.
      if git_fetch origin "+refs/heads/$PULL_BRANCH:refs/remotes/origin/$PULL_BRANCH" >/dev/null 2>&1 \
         || { sleep 3; git_fetch origin "+refs/heads/$PULL_BRANCH:refs/remotes/origin/$PULL_BRANCH" >/dev/null 2>&1; }; then
        _orefresh=ok
      else
        _orefresh=failed
      fi
    fi
    _orc=0
    _timeout 30 node "$SCRIPT_DIR/../check-orphan-commits.js" --range="origin/$PULL_BRANCH..HEAD" || _orc=$?
    if [ "$_orc" -eq 3 ] && [ "$_orefresh" != "ok" ]; then
      # Not proven rootless: we could not get a fresh base (shallow checkout or
      # fetch failure). Refuse (can't verify) without the corruption reset.
      echo "::error::Refusing to push: cannot verify HEAD's ancestry against origin/$PULL_BRANCH (no merge-base; refresh $_orefresh). Not proven to be an orphan commit — re-run the job (BRO-8968)."
      exit 1
    fi
  fi
  if [ "$_orc" -ne 0 ]; then
    # 1 = parentless outgoing commit; 3 = no shared history even after a fresh
    # fetch (rootless HEAD); any other exit = detector error/timeout. All refuse:
    # guard-no-orphan-commit.yml does NOT fire for GITHUB_TOKEN bot pushes, so
    # this is the only gate for them.
    echo "::error::Refusing to push: an outgoing commit has NO parent (a second repo root), or HEAD shares no history with origin/$PULL_BRANCH (detector exit $_orc). See task #209 — a shallow checkout feeding a rebase/merge/reset path produced a rootless full-tree commit. Do NOT push this; investigate how HEAD became unborn."
    restore_head_if_moved "orphan-commit" 1  # force: the descendant IS the corruption (task #769 exception)
    exit 1
  fi
}

# BRANCH may be a refspec like "HEAD:main" (for push) or a plain branch
# name like "main". Pull commands need the remote branch name only.
if [[ "$BRANCH" == *:* ]]; then
  PULL_BRANCH="${BRANCH##*:}"
else
  PULL_BRANCH="$BRANCH"
fi

# ── Branch runs (BRO-9632) ───────────────────────────────────────────────────
# A workflow started from an unlanded branch has that branch checked out, so
# `git rebase origin/main` replays the branch's own commits and a winning push
# puts unlanded code on main (run 53133139917 landed 2 commits that way). A
# losing one cannot be helped either: origin/main is not in the checkout, so the
# API fallback has no base (run 53126821270), or the branch tip can never become
# an ancestor of main (run 53095297171). For such a run only the commits made by
# the job itself, GITHUB_SHA..HEAD, are pushed, through the Git Data API
# fallback, which overlays those files on main's live tip and never rebases.
# A file main has changed since the branch's copy is refused, not overwritten.
# Private-repo clones (no GITHUB_SHA) and `ref: main` checkouts are not branch runs.
_BRANCH_RUN_BASE=""
_BRANCH_RUN_REWRITTEN=false
_BRANCH_RUN_FETCH_ARGS=()
_BRANCH_RUN_MARKER="refs/worktree/branch-run-pushed"  # HEAD of this job's last successful branch-run push
if [ "${GITHUB_ACTIONS:-}" = "true" ] && [ "$PULL_BRANCH" = "main" ] \
     && [ -n "${GITHUB_SHA:-}" ] && [ -n "${GITHUB_REF_NAME:-}" ] && [ "$GITHUB_REF_NAME" != "main" ] \
     && GIT_NO_LAZY_FETCH=1 git cat-file -e "${GITHUB_SHA}^{commit}" 2>/dev/null \
     && ! GIT_NO_LAZY_FETCH=1 git merge-base --is-ancestor "$GITHUB_SHA" "refs/remotes/origin/main" 2>/dev/null; then
  if GIT_NO_LAZY_FETCH=1 git merge-base --is-ancestor "$GITHUB_SHA" HEAD 2>/dev/null; then
    _BRANCH_RUN_BASE="$GITHUB_SHA"
    if git merge-base --is-ancestor "$GITHUB_SHA" "$_BRANCH_RUN_MARKER" 2>/dev/null \
         && git merge-base --is-ancestor "$_BRANCH_RUN_MARKER" HEAD 2>/dev/null; then
      _BRANCH_RUN_BASE="$(git rev-parse "$_BRANCH_RUN_MARKER")"
    fi
    # Never pull main's whole history into a shallow branch checkout.
    [ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = "true" ] && _BRANCH_RUN_FETCH_ARGS=(--depth=1)
  else
    # The step may have run `git pull --rebase origin main` itself before calling
    # this script (collect-free-reviews.yml), so the branch's commits are in HEAD
    # under new shas. A rebase keeps author, author date and subject even when it
    # has to change the patch. land.yml's `ref: main` jobs also get here (they
    # hold the land/** tip), but their outgoing commits match nothing.
    _br_known=("^$GITHUB_SHA")
    git rev-parse --verify --quiet refs/remotes/origin/main >/dev/null 2>&1 && _br_known+=("^refs/remotes/origin/main")
    _br_outgoing="$(GIT_NO_LAZY_FETCH=1 git log --format='%ae|%at|%s' HEAD ${_br_known[@]+"${_br_known[@]}"} 2>/dev/null || true)"
    _br_branch="$(GIT_NO_LAZY_FETCH=1 git log --format='%ae|%at|%s' "$GITHUB_SHA" ^HEAD 2>/dev/null || true)"
    if [ -n "$_br_branch" ] && grep -Fxq -f <(printf "%s\n" "$_br_branch") <<<"$_br_outgoing"; then
      _BRANCH_RUN_REWRITTEN=true
    fi
  fi
fi

# (The conflict-marker guard is invoked at the top of each retry-loop iteration
# below, after PULL_BRANCH is known and after any in-loop rebase/merge resolution.)

# ── Local push mutex (task #556) ─────────────────────────────────────────────
# Serializes the ENTIRE fetch→rebase/merge→push flow below across concurrent
# Claude Code sessions sharing this machine's .git (main checkout + every
# worktree) — not just the final `git push` call. The races behind #208 (lost
# merge commit), #543 (dropped commits) and #546 (false-green verify) all
# happened DURING this window, not at the push line itself, so the lock is
# held for the whole retry loop and released via the EXIT trap below. Fails
# OPEN on timeout: the retry/ancestor-check/survival-check logic already in
# this script is the defense-in-depth backstop for a session that proceeds
# without the lock. See scripts/lib/push-mutex.sh. The release trap is
# registered immediately below (not after SCRIPT_ENTRY_HEAD/restore_head_if_
# moved) so there is no window, now or after a future edit, where an
# unguarded failing command between acquire and trap registration could leak
# the lock — restore_head_if_moved only needs to EXIST by the time the trap
# fires, not by the time it's registered (ship-check finding, task #556).
push_mutex_acquire
# Reset the deadline clock AFTER the mutex resolves, but ONLY when it was
# actually ACQUIRED (task #458, 2026-07-30 finding; refined per adversarial
# review below). $SECONDS counts from bash startup, and the deadline check
# below reads it directly — so if push_mutex_acquire blocked for any real
# stretch waiting on another session's lock (its own timeout defaults to
# 900s, deliberately longer than this script's PUSH_DEADLINE_SEC default of
# 240s so a legitimate holder is never raced), that wait time was already
# silently spent against PUSH_DEADLINE_SEC before the retry loop ran a
# single iteration. Reproduced live (card #669, interactive worktree
# session): "waiting on lock held by pid 25008 (timeout 900s)" immediately
# followed by "deadline 240s exceeded after 0 attempt(s)" — the push itself
# never got a chance to run. The mutex's own wait is a QUEUEING cost, not
# push/retry work, so it must not count against the work budget when the
# lock protects that work.
#
# GATED on PUSH_MUTEX_HELD=1 (first cut reset unconditionally — adversarial
# review, task #458): push_mutex_acquire returns success both when it
# acquired the lock AND when it FAILED OPEN after timing out — see
# push-mutex.sh's own header, "a waiter that can't acquire the lock within
# PUSH_LOCK_TIMEOUT_SEC proceeds WITHOUT it". An unconditional reset would
# grant a full fresh PUSH_DEADLINE_SEC retry/rebase/push window to a caller
# that is explicitly UNPROTECTED by the mutex — reopening exactly the
# concurrent-push race this lock exists to prevent (task #556), and doing
# so with MORE exposure than before this fix (previously such a caller hit
# the deadline almost immediately and exited fast; now it would spend the
# full budget racing other holders). When the lock was NOT acquired, the
# existing behavior (deadline measured from script start, so a long mutex
# wait leaves little/no budget) is the safer failure mode: fail fast rather
# than proceed unprotected for a full extra window. Safe: every other use
# of $SECONDS in this script (fetch_start below) only takes DIFFERENCES
# against a later read of $SECONDS, so resetting the baseline here (when it
# happens) doesn't change their meaning.
if [ "$PUSH_MUTEX_HELD" = "1" ]; then
  SECONDS=0
fi
# The `command -v` guard is load-bearing (BRO-2909). This trap is deliberately
# registered HERE, before restore_head_if_moved is defined below, so that no
# failing command between push_mutex_acquire and the trap can leak the mutex
# (task #556, see the comment block above). But the BRO-142 stale-marker
# refusal EXITS inside that gap, and with `set -euo pipefail` (line 29) the
# undefined function aborts the trap at "command not found" BEFORE `exit $rc`
# runs — so a deliberate `exit 1` was reported to every caller as 127.
#
# Skipping the restore on that path is correct, not merely convenient: the
# refusal fires before this run has fetched, rebased, merged or reset anything,
# and RESTORE_BASE_HEAD is not assigned until further below, so the restore has
# no base to work from and nothing to undo. Hoisting the definition instead
# would NOT work: the body reads RESTORE_BASE_HEAD and SCRIPT_ENTRY_HEAD and
# calls _head_is_descendant, all of which are still unset there, and `set -u`
# aborts on the unbound read before the function's own guard can return 0.
# BRO-3668: restore_autostash runs AFTER restore_head_if_moved (so it writes onto
# the final HEAD) and BEFORE push_mutex_release (so no other session's push runs
# against a half-restored tree). Same `command -v` guard as above: the stale-marker
# exit below fires before it is defined. `|| true` is load-bearing: under set -e a
# failing statement inside an EXIT trap aborts the trap before `exit $rc`.
trap 'rc=$?; { [ "$rc" -ne 0 ] && announce_unpushed_work; } || true; [ -n "${_BRO142_REFUSED:-}" ] || _drop_orphan_rebase_head || true; { [ "$rc" -ne 0 ] && rescue_unpushed_review_texts; } || true; { [ "$rc" -ne 0 ] && command -v restore_head_if_moved >/dev/null 2>&1 && restore_head_if_moved "trap-nonzero-exit-$rc"; } || true; { command -v restore_autostash >/dev/null 2>&1 && restore_autostash; } || true; push_mutex_release; exit $rc' EXIT

# BRO-142 (generalized to REBASE_HEAD/CHERRY_PICK_HEAD/REVERT_HEAD by task
# #1558): refuse to fetch/rebase/merge on top of an in-progress-operation
# marker this run didn't create. Checked HERE — right after
# push_mutex_acquire, not before it — so there's no TOCTOU window: two
# concurrent invocations could both observe "none" if checked pre-mutex, then
# the loser (having already passed its own check) barrels into fetch/merge on
# top of the marker the winner's failed operation just left behind. Checking
# only once the mutex is actually HELD closes that gap for every
# mutex-protected caller (a manual, out-of-band `git merge`/`rebase`/etc.
# outside the scripted flow remains a documented residual gap — see detect-
# stale-merge-head.sh's header). The EXIT trap above already covers this exit
# path (mutex release + restore_head_if_moved on nonzero exit), so no
# duplicate cleanup is needed here.
# SINGLE UPFRONT CHECK ONLY — this script performs its OWN `git rebase` later
# in this file as legitimate conflict-resolution behavior (see the REBASE_HEAD/
# MERGE_HEAD handling below). A repeated/later check here would false-block on
# this run's own in-flight rebase; see detect-stale-merge-head.sh's "CALLER
# CONSTRAINT" header.
# Guarded on the file existing (fail OPEN, not closed): a copy of this script
# running from a branch/checkout that predates this file must behave exactly
# as it always did, not spuriously refuse every push because a dependency
# it's never heard of is missing.
if [ -f "$SCRIPT_DIR/detect-stale-merge-head.sh" ]; then
  # shellcheck source=scripts/lib/detect-stale-merge-head.sh
  source "$SCRIPT_DIR/detect-stale-merge-head.sh"
  for _bro142_marker in ${STALE_MARKER_TYPES:-MERGE_HEAD}; do
    _bro142_result=$(marker_staleness "$(pwd)" "$_bro142_marker")
    _bro142_status="${_bro142_result%% *}"
    if [ "$_bro142_status" != "none" ]; then
      _BRO142_REFUSED=1  # the EXIT trap must not tidy the marker we are refusing on
      echo "::error::push-with-retry: existing $_bro142_marker found before this run touched anything — refusing to fetch/rebase/merge on top of it." >&2
      marker_staleness_message "$(pwd)" "$_bro142_marker" "$_bro142_status" "${_bro142_result#* }" >&2
      exit 1
    fi
  done
fi
unset _bro142_result _bro142_status _bro142_marker

# ── Dirty-worktree autostash (BRO-3668/3669/3667/3687) ───────────────────────
# Callers sometimes arrive with TRACKED files modified but not committed: a
# write-early/commit-late step (data-health-check.yml, five incidents), an
# alert-ledger written before an earlier push (opening-night-broadcast.yml), or
# checkout-core-data's cp drift. Before this block that dirt (a) made `git rebase`
# refuse pre-flight, sending every retry down the clobber-prone `merge -X ours`
# path (BRO-3662), and (b) was silently DESTROYED by any of the `git reset --hard`
# sites below (conflict path, API-fallback restore, restore_head_if_moved).
#
# Snapshot it ONCE here (mutex held, no marker, nothing fetched yet) with
# `git stash create` (a commit object, no write to the stash stack that every
# worktree shares), pin it under refs/worktree/ (per-worktree, so parallel
# sessions never collide), start from a clean tree, and put it back in the EXIT
# trap. The restore is the same end state as today's happy path, where the first
# push succeeds and the dirt is never touched. Staged-but-uncommitted state
# comes back UNSTAGED (content is preserved; the caller re-stages before its
# own commit anyway). Fails OPEN: any snapshot error leaves the tree as it was
# and the run behaves exactly as before. Kill switch: PUSH_AUTOSTASH=0.
AUTOSTASH_SHA=""
AUTOSTASH_REF=""
AUTOSTASH_HEAD=""
AUTOSTASH_PATHS=()
if [ "${PUSH_AUTOSTASH:-1}" != "0" ] && git rev-parse --verify --quiet HEAD >/dev/null 2>&1; then
  _as_list=$(mktemp 2>/dev/null || echo "/tmp/push-retry-autostash.$$.$RANDOM")
  # Symlinks (120000) and submodules (160000) cannot be written back with
  # `git show >path`; if any dirty path is one, skip the autostash entirely and
  # keep the pre-BRO-3668 behaviour for this run (ship-check finding).
  if git diff --raw --no-renames HEAD -- 2>/dev/null | grep -qE '^:(120000|160000) |^:[0-7]{6} (120000|160000) '; then
    echo "::warning::push-with-retry: uncommitted symlink/submodule change present; autostash skipped for this run."
  elif git diff -z --name-only --no-renames HEAD -- >"$_as_list" 2>/dev/null && [ -s "$_as_list" ]; then
    while IFS= read -r -d '' _as_p; do AUTOSTASH_PATHS+=("$_as_p"); done <"$_as_list"
    # Staged content is about to leave the index; give the conflict-marker guard
    # its look at it first, exactly as the in-loop call would have.
    git diff --cached --quiet 2>/dev/null || assert_no_conflict_markers
    _as_sha=$(git stash create "push-with-retry autostash pid $$" 2>/dev/null || true)
    _as_ref="refs/worktree/push-autostash/$$-$(date +%s)-$RANDOM"
    if [ -n "$_as_sha" ] && ! git rev-parse --verify --quiet "$_as_ref" >/dev/null 2>&1 \
         && git update-ref "$_as_ref" "$_as_sha" "" 2>/dev/null; then
      if git reset -q --hard HEAD 2>/dev/null; then
        AUTOSTASH_SHA="$_as_sha"
        AUTOSTASH_REF="$_as_ref"
        AUTOSTASH_HEAD="$(git rev-parse HEAD)"
        echo "::warning::push-with-retry: caller left ${#AUTOSTASH_PATHS[@]} tracked file(s) modified but uncommitted; set aside for this push and restored on exit (BRO-3668). Commit them before calling to silence this. Paths: $(printf '%s ' ${AUTOSTASH_PATHS[@]+"${AUTOSTASH_PATHS[@]:0:20}"})"
        echo "  If this run is killed before restoring, recover with: git checkout $_as_sha -- <path>   (snapshot pinned at $_as_ref)"
      else
        git update-ref -d "$_as_ref" 2>/dev/null || true
        AUTOSTASH_PATHS=()
        echo "::warning::push-with-retry: autostash could not clean the worktree; continuing with the dirty tree (old behaviour)."
      fi
    else
      AUTOSTASH_PATHS=()
    fi
  fi
  rm -f "$_as_list" 2>/dev/null || true
  unset _as_list _as_p _as_sha _as_ref
fi

# BRO-4688: true when .gitattributes lists <path> as autostash=regenerated: a
# bot-written snapshot that a script rewrites in full every run (see the list
# and its rules there). Deliberately NOT inferred from merge=ours, which also
# covers hand-edited config and accumulating checkpoints.
autostash_is_regenerated() {
  case "$(git check-attr autostash -- "$1" 2>/dev/null)" in *": autostash: regenerated") return 0 ;; esac
  return 1
}

# Put the snapshot back onto whatever HEAD this run ended on. Per path:
#  - someone else edited it on disk during the run (local sessions can share a
#    worktree): leave theirs alone, keep the ref, say so;
#  - upstream did not touch it between the snapshot and now: restore exactly;
#  - upstream DID change it: 3-way merge (base = snapshot HEAD's version), so the
#    caller's next commit cannot silently revert a concurrent writer. On conflict
#    keep HEAD's version and keep the ref for manual recovery.
# Called from the EXIT trap with `|| true`; every step checks its own rc.
restore_autostash() {
  [ -n "${AUTOSTASH_SHA:-}" ] || return 0
  local p kept=0 merged=0 conflicted=0 tmpd base_f ours_f theirs_f union
  local -a restored=()
  # Paths are root-relative and may hold glob characters (ship-check findings).
  local -x GIT_LITERAL_PATHSPECS=1
  cd "$(git rev-parse --show-toplevel 2>/dev/null || pwd)" 2>/dev/null || true
  tmpd=$(mktemp -d 2>/dev/null || echo "/tmp/push-retry-autostash-merge.$$")
  mkdir -p "$tmpd" 2>/dev/null || true
  for p in ${AUTOSTASH_PATHS[@]+"${AUTOSTASH_PATHS[@]}"}; do
    # Current on-disk content must equal HEAD's (or be absent where HEAD lacks it).
    if git cat-file -e "HEAD:$p" 2>/dev/null; then
      if [ ! -f "$p" ] || ! git diff --quiet HEAD -- "$p" 2>/dev/null; then
        echo "::warning::push-with-retry: autostash: $p changed on disk during this run; not overwriting it. Snapshot copy: git show $AUTOSTASH_SHA:$p"
        kept=1; continue
      fi
    elif [ -e "$p" ]; then
      echo "::warning::push-with-retry: autostash: $p appeared on disk during this run; not overwriting it. Snapshot copy: git show $AUTOSTASH_SHA:$p"
      kept=1; continue
    fi
    if ! git cat-file -e "$AUTOSTASH_SHA:$p" 2>/dev/null; then
      # The caller had deleted it. If upstream edited it meanwhile, keep
      # upstream's copy: a later `git add -u` would otherwise delete their edit.
      if ! git diff --quiet "$AUTOSTASH_HEAD" HEAD -- "$p" 2>/dev/null; then
        echo "::warning::push-with-retry: autostash: you deleted $p but upstream changed it meanwhile; kept the upstream version."
        kept=1; continue
      fi
      if [ -e "$p" ] && ! rm -f -- "$p"; then kept=1; fi
      continue
    fi
    if git diff --quiet "$AUTOSTASH_HEAD" HEAD -- "$p" 2>/dev/null; then
      mkdir -p "$(dirname "$p")" 2>/dev/null || true
      if git show "$AUTOSTASH_SHA:$p" >"$p" 2>/dev/null; then restored+=("$p"); else kept=1; fi
      continue
    fi
    # Upstream changed it: 3-way.
    base_f="$tmpd/base"; ours_f="$tmpd/ours"; theirs_f="$tmpd/theirs"
    git show "$AUTOSTASH_HEAD:$p" >"$base_f" 2>/dev/null || : >"$base_f"
    git show "$AUTOSTASH_SHA:$p" >"$ours_f" 2>/dev/null || { kept=1; continue; }
    git show "HEAD:$p" >"$theirs_f" 2>/dev/null || : >"$theirs_f"
    # Honour merge=union from .gitattributes (append-only ledgers such as
    # stage-latency.jsonl): plain merge-file reports every both-sides append as
    # a conflict, which would drop the caller's rows.
    union=""
    # autostash=append (BRO-4688): append-only JSON array logs; the key-wise merge may union both sides' new rows.
    append_arrays=""
    case "$(git check-attr autostash -- "$p" 2>/dev/null)" in *": autostash: append") append_arrays="--append-arrays" ;; esac
    case "$(git check-attr merge -- "$p" 2>/dev/null)" in *": merge: union") union="--union" ;; esac
    if git merge-file -q $union "$ours_f" "$base_f" "$theirs_f" 2>/dev/null; then
      if cp -f "$ours_f" "$p" 2>/dev/null; then merged=1; restored+=("$p"); else kept=1; fi
    elif case "$p" in *.json) true ;; *) false ;; esac \
         && ! autostash_is_regenerated "$p" \
         && command -v node >/dev/null 2>&1 \
         && git show "$AUTOSTASH_SHA:$p" >"$tmpd/ours.json" 2>/dev/null \
         && _timeout 30 node "$SCRIPT_DIR/json-three-way-merge.js" "$base_f" "$tmpd/ours.json" "$theirs_f" "$tmpd/merged.json" $append_arrays 2>/dev/null \
         && cp -f "$tmpd/merged.json" "$p" 2>/dev/null; then
      # BRO-4688: a JSON file that conflicts as text but where no single value
      # changed on both sides (two rebuilds each auto-registering an outlet in
      # data/outlet-registry.json, which push-core-data commits later in the
      # same job). Key-wise 3-way against the snapshot's base; a true clash
      # fails and falls through to the conflict report below. Not for
      # autostash=regenerated files: a key-wise blend of two whole-file
      # regenerations is a snapshot no generator wrote.
      merged=1; restored+=("$p")
    elif ! autostash_is_regenerated "$p" \
         && command -v node >/dev/null 2>&1 \
         && git show "$AUTOSTASH_SHA:$p" >"$tmpd/ours.reg" 2>/dev/null \
         && _timeout 30 node "$SCRIPT_DIR/autostash-registry-merge.js" "$p" "$base_f" "$tmpd/ours.reg" "$theirs_f" "$tmpd/merged.reg" 2>/dev/null \
         && cp -f "$tmpd/merged.reg" "$p" 2>/dev/null; then
      # BRO-9564: files with a purpose-built merge in core-data-merge-registry.js
      # (alert-digest-queue.json, outlet-registry-staging.json, ...) use that same
      # merge here instead of recording an autostash-conflict row and losing the
      # caller's edit. Exit 1 (no registry merge, or it refused) falls through.
      merged=1; restored+=("$p")
    elif case "$(git check-attr autostash -- "$p" 2>/dev/null)" in *": autostash: latest-wins") true ;; *) false ;; esac \
         && command -v node >/dev/null 2>&1 \
         && git show "$AUTOSTASH_SHA:$p" >"$tmpd/ours.json" 2>/dev/null \
         && _timeout 30 node "$SCRIPT_DIR/merge-daily-totals.js" "$tmpd/ours.json" "$theirs_f" "$tmpd/merged.json" 2>/dev/null \
         && cp -f "$tmpd/merged.json" "$p" 2>/dev/null; then
      # BRO-4688: autostash=latest-wins is the per-day snapshot data/audit/exclusion-daily-totals.json
      # (one day per line, so the generic key-wise merge cannot rewrite it). Day-level union of
      # both sides; this run's copy wins a day both hold (the writer's "latest run wins").
      merged=1; restored+=("$p")
    elif [ "${GITHUB_ACTIONS:-}" = "true" ] && [ "${PUSH_AUTOSTASH_REGENERATED_QUIET:-1}" != "0" ] \
         && autostash_is_regenerated "$p"; then
      # BRO-4688: upstream's copy is an equally fresh regeneration of a file the
      # CI caller either committed before pushing or never commits, so keeping
      # it loses nothing. Not a conflict row: these were ~90% of the ~100/day
      # autostash-conflict rows that kept the deadman digest row red. CI only (a
      # local session may hand-edit one); kill switch PUSH_AUTOSTASH_REGENERATED_QUIET=0.
      echo "::notice::push-with-retry: autostash: $p is a regenerated snapshot; kept upstream's copy of it. Your version: git show $AUTOSTASH_SHA:$p"
      kept=1
    else
      echo "::error::push-with-retry: autostash: your uncommitted edit to $p conflicts with a concurrent upstream change; kept the upstream version on disk. Your version: git show $AUTOSTASH_SHA:$p"
      kept=1; conflicted=1
      _LAST_CONFLICT_PATHS="${_LAST_CONFLICT_PATHS:+$_LAST_CONFLICT_PATHS|}$p"
    fi
  done
  # Restore the executable bit git show cannot carry.
  for p in ${restored[@]+"${restored[@]}"}; do
    if [ -f "$p" ] && [ "$(git ls-tree "$AUTOSTASH_SHA" -- "$p" 2>/dev/null | cut -c1-6)" = "100755" ]; then chmod +x "$p" 2>/dev/null || true; fi
  done
  rm -rf "$tmpd" 2>/dev/null || true
  # In CI the snapshot ref dies with the runner, so a conflict would otherwise
  # leave no trace past the ::error:: line: record it in the durable failure
  # ledger (push-retry-failures branch) under its own reason. It is a separate
  # event from any push failure this run already recorded, so it gets its own
  # durable write (one more 15s-capped call at most) instead of being swallowed
  # by the once-per-run gate. push-retry-deadman.js counts this reason apart
  # from push failures.
  if [ "$conflicted" = "1" ] && command -v record_push_failure >/dev/null 2>&1; then
    _FAILURE_TELEMETRY_SENT=false
    _LAST_STALL_PHASE=autostash-restore
    _LAST_STALL_SERVICE=none
    record_push_failure "autostash-conflict" 0 >/dev/null 2>&1 || true
  fi
  if [ "$kept" = "0" ]; then
    git update-ref -d "$AUTOSTASH_REF" 2>/dev/null || true
    echo "  autostash: restored ${#AUTOSTASH_PATHS[@]} uncommitted file(s)$([ "$merged" = "1" ] && echo ' (some 3-way merged with upstream)')."
  else
    echo "::warning::push-with-retry: autostash: not every file was restored; snapshot kept at $AUTOSTASH_REF ($AUTOSTASH_SHA)."
  fi
  AUTOSTASH_SHA=""
  return 0
}

# ── Preserve-HEAD guard (task #543) ──────────────────────────────────────────
# Captured ONCE, before this script performs ANY fetch/rebase/merge/reset, so
# every abort (`exit 1`) below can prove — or forcibly restore — that local
# refs were left exactly as this script found them. Incident: 2026-07-26, a
# run that ended in the #466 shallow-ancestry-unrecoverable abort left local
# main missing two committed-but-unpushed commits, discovered only because
# they happened to also exist on a feature branch. The exact mutation was
# never pinned down (every read of the abort path shows it touching only
# remote-tracking refs), so this is deliberate defense-in-depth: whatever
# moves HEAD — this script's own resolution paths, a stale restore-on-failure,
# or something else entirely — every exit path now re-checks and repairs it
# before handing control back, instead of leaving a silently-shortened main.
SCRIPT_ENTRY_HEAD="$(git rev-parse HEAD 2>/dev/null || true)"
# Merge-base with origin as of script start — the "pre-edit" point for the
# content-survival check below (task #619). Computed once; a shallow/unborn
# history yields empty and the check fails OPEN (see push-content-survival.js).
SCRIPT_ENTRY_BASE=""
if [ -n "$SCRIPT_ENTRY_HEAD" ] && git rev-parse --verify --quiet "origin/$PULL_BRANCH" >/dev/null 2>&1; then
  SCRIPT_ENTRY_BASE="$(git merge-base "$SCRIPT_ENTRY_HEAD" "origin/$PULL_BRANCH" 2>/dev/null || true)"
fi
[ -n "$_BRANCH_RUN_BASE" ] && SCRIPT_ENTRY_BASE="$_BRANCH_RUN_BASE"  # BRO-9632: only this job's commits are ours

# BRO-2129: SCRIPT_ENTRY_BASE above is computed from the LOCAL origin ref with no
# fetch (a fetch here would run before the shallow-depth bounding and spend
# GIT_NET_TIMEOUT_SEC at entry on every depth-1 caller). When that ref is stale
# (job worktrees, long-lived checkouts), the merge-base is an old ancestor, so
# base..HEAD also contains foreign main commits already merged into the branch.
# push-content-survival.js then treats those foreign lines as "ours" and, once
# main churn rewrites them, reports reverted/superseded for content that was
# never ours — and the retry loop (reset -> rebase drops the commit as
# already-upstream -> "Everything up-to-date") repeats that verdict on every
# attempt. Called right after the retry loop's own bounded fetch has refreshed
# origin/$PULL_BRANCH (no extra network). Moves the base FORWARD only and never
# to empty/our own commit: an empty base would disable the survival check, API
# fallback and reconcile (all gate on non-empty), and a base equal to a tip that
# already contains SCRIPT_ENTRY_HEAD (an earlier attempt really pushed) would make
# the check vacuous.
refine_entry_base() {
  [ -n "$SCRIPT_ENTRY_BASE" ] && [ -n "$SCRIPT_ENTRY_HEAD" ] || return 0
  local ref="${1:-origin/$PULL_BRANCH}" new_base
  # Our commit already on origin (earlier attempt pushed): the fork point is no
  # longer derivable from origin, keep the entry base.
  git merge-base --is-ancestor "$SCRIPT_ENTRY_HEAD" "$ref" 2>/dev/null && return 0
  new_base="$(git merge-base "$SCRIPT_ENTRY_HEAD" "$ref" 2>/dev/null || true)"
  [ -n "$new_base" ] && [ "$new_base" != "$SCRIPT_ENTRY_BASE" ] || return 0
  git merge-base --is-ancestor "$SCRIPT_ENTRY_BASE" "$new_base" 2>/dev/null || return 0
  echo "  content-survival base advanced ${SCRIPT_ENTRY_BASE:0:12} -> ${new_base:0:12} (stale local origin/$PULL_BRANCH at entry; BRO-2129)"
  SCRIPT_ENTRY_BASE="$new_base"
}

# Same refinement for a first-attempt push that succeeds as a fast-forward and so
# never reaches the post-fetch call site: the remote's pre-push tip is then an
# ancestor of HEAD (already present locally), so a cheap ls-remote names it
# without any object transfer. Called once, before the first push. Tip not in
# local history (the push will be rejected and the loop's fetch path refines
# instead), ls-remote failure or timeout: no-op.
refine_entry_base_from_remote_tip() {
  local tip ls_timeout=10
  _set_net_op_timeout  # BRO-2800: called inside the loop (attempt 1)
  [ "$_LAST_NET_TIMEOUT" -lt "$ls_timeout" ] && ls_timeout="$_LAST_NET_TIMEOUT"
  tip="$(_timeout "$ls_timeout" git -c http.lowSpeedLimit=1000 -c "http.lowSpeedTime=${GIT_LOW_SPEED_TIME}" \
    ls-remote origin "refs/heads/$PULL_BRANCH" 2>/dev/null | awk 'NR==1{print $1}')" || tip=""
  # GIT_NO_LAZY_FETCH=1 (BRO-4688): in a blob:none CI clone a bare probe of an
  # unknown tip re-downloads the whole history (~52s), losing attempt 1's race.
  [ -n "$tip" ] && GIT_NO_LAZY_FETCH=1 git cat-file -e "${tip}^{commit}" 2>/dev/null || return 0
  refine_entry_base "$tip"
}

# Task #1847: is the Git Data API fallback (below) eligible for THIS run at
# all? Shared by both the early-trigger break (inside the retry loop) and the
# full-exhaustion fallback block, so the two can't drift onto different
# conditions. Eligible when:
#   - not explicitly disabled (PUSH_API_FALLBACK_DISABLE=1, the escape hatch
#     for any caller this rollout causes trouble for), AND
#   - the fallback script's own prerequisites are met (a resolvable merge
#     base, and push-via-git-api.sh present).
#
# DEFAULT-ON as of task #1847 (previously opt-in via PUSH_VIA_API_FALLBACK=1,
# task #707/#1792). Confirmed hitting 3 workflows in 4 days
# (audit-aggregator-gap.yml, data-health-check.yml, opening-night-express.yml)
# with the identical "restored HEAD ... before aborting" retries-exhausted
# failure — each one would otherwise need its own manual opt-in, diagnosed
# independently, as the automation fleet grows. Two things had to be true
# before this could default on for the ~130 non-canary callers:
#   1. Task #1793 fixed: a genuine no-op `git rebase -X theirs` (local HEAD
#      already a descendant of origin's tip, nothing to replay) used to be
#      indistinguishable from a real rewrite, wrongly flipping
#      HEAD_TRUSTED_CLEAN false and risking sync_restore_base_head() refusing
#      to adopt a legitimately-preserved concurrent commit right before this
#      fallback's own pre-diff reset (the BRO-259/#769 class). history_changed
#      is now computed once, after the whole resolution chain, from whether
#      HEAD actually moved — see that block's own comment above.
#   2. The MANAGED/data-audit/shows.json/reviews.json disqualifier check
#      (below, in the fallback block itself) was previously FAIL-OPEN when its
#      own prerequisites (node, reconcile-merged-json.js) were unavailable —
#      tolerable for 2 CI canaries where those always exist, not safe once
#      default-on reaches local/non-standard environments too. Now fails
#      CLOSED (disqualifies) instead.
# Rollback: this is a script default, not a live per-workflow toggle — a
# `git revert`/edit to this file lands on the very next job that checks out
# the repo, with no need to touch any of the ~130 caller workflows.
# PUSH_API_FALLBACK_DISABLE=1 remains available as an env-level override for
# any single caller that needs to opt back out without a revert.
#
# The private broadway-review-texts repo WAS excluded here (Codex ship-check
# P0): restore_protected_fields() (called after every LOCAL resolution branch
# above) restores manually-set fields — humanReviewScore,
# wrongProductionManualClear, etc. — that a concurrent writer may have set on a
# review file since SCRIPT_ENTRY_BASE, and the API fallback used to overlay our
# copy outright with no equivalent. BRO-5589 gave push-via-git-api.sh that step
# (its REVIEW-TEXTS MODE: three-way key merge + reconcileProtectedFields against
# the live tip each attempt, fail closed on modify/delete or a body/score group
# both sides changed), and the
# disqualifier now leaves failed-fetches.json and ADDED review files (the
# CROSS-SHOW OWNERSHIP GATE below needs the working tree) to this local flow.
# Detected via remote URL, matching that gate's pattern; exported so the
# fallback and the disqualifier take the same decision even if they would
# read a different remote.
case "$(git remote get-url origin 2>/dev/null || true)" in
  *broadway-review-texts*) export PUSH_API_REVIEW_TEXTS=1 ;;
esac
_PUSH_API_FALLBACK_ELIGIBLE=false
if [ "${PUSH_API_FALLBACK_DISABLE:-}" != "1" ] \
     && [ -n "$SCRIPT_ENTRY_BASE" ] && [ -f "$SCRIPT_DIR/push-via-git-api.sh" ]; then
  _PUSH_API_FALLBACK_ELIGIBLE=true
fi

# Does the outgoing diff touch a path the Git Data API fallback must not
# overlay? ONE definition, shared by the early-break gate inside the retry loop
# and the authoritative check in the fallback block below — see
# scripts/lib/api-fallback-disqualifier.js for the rules themselves.
#
# Returns 0 = no disqualifying path. NON-ZERO = disqualified, and the rc is the
# node exit code so the caller can print it. Callers MUST invoke this as
# `api_fallback_paths_ok ... || rc=$?` and never as `if ! api_fallback_paths_ok`
# — `$?` read inside an `if !` is always 0 (see the BRO-2413 note at the
# fallback block's own rc handling), which would silently turn every
# disqualification into "rc=0", i.e. fail OPEN.
# The offending path is captured into $_API_DISQUALIFY_DETAIL rather than
# discarded: before BRO-3663 this check's stderr went to /dev/null and BOTH
# warnings said only "touches a MANAGED/shows.json/reviews.json/unaudited path"
# without ever naming WHICH — so an operator had to reconstruct the diff by hand
# to act on it. The module prints exactly one line naming the path.
_API_DISQUALIFY_DETAIL=""
api_fallback_paths_ok() {
  _API_DISQUALIFY_DETAIL="$(node "$SCRIPT_DIR/api-fallback-disqualifier.js" "$1" "$2" 2>&1 >/dev/null)"
  return $?
}

# BRO-3663: memo for the early-break gate only. Empty = not yet evaluated.
# Deliberately NOT folded into $_PUSH_API_FALLBACK_ELIGIBLE: that variable also
# gates the whole post-loop fallback block, so a disqualifying verdict there
# would skip the authoritative re-check, the pre-fallback HEAD reset, and the
# operator-facing "skipping Git Data API fallback" warning. This verdict may
# only ever SUPPRESS the early break, never cancel the fallback attempt itself.
_PUSH_API_EARLY_BREAK_OK=""

# Shared ancestor predicate (BRO-259) — used by both sync_restore_base_head()
# below and restore_head_if_moved() so the two "is it safe to treat this HEAD
# advance as a clean append?" checks can't drift out of sync with each other.
_head_is_descendant() {
  git merge-base --is-ancestor "$1" "$2" 2>/dev/null
}

# BRO-3899: does our outgoing range contain a merge commit? A plain `git
# rebase` (no --rebase-merges) computes its replay range as "commits
# reachable from HEAD, not in upstream, excluding merges" — so a merge
# commit sitting in that range (e.g. the CALLER's own pre-existing `git
# merge feature-branch --no-edit`, made just before invoking this script) is
# silently DROPPED from history by the rebase. Confirmed live: local main
# with a merge commit MC, origin advanced on an unrelated file, `git rebase
# -X theirs origin/main` resolves with zero real conflicts ("Successfully
# rebased") yet `git merge-base --is-ancestor MC HEAD` afterward is false —
# MC's own object survives (reachable via reflog/`git log --all`) and its
# file CONTENT is usually still faithfully replayed (via the non-merge
# commits it merged in), which is exactly why this script's content-based
# safety nets (verify_content_survived, check-post-rebase-survival.js) never
# catch it: they diff file/tree content, not whether a specific commit
# object remains an ancestor of HEAD. The push can report SUCCESS while
# silently flattening the merge out of main's history — see
# scripts/lib/push-with-retry-ancestry.test.mjs.
#
# Range is `origin/$PULL_BRANCH..head` — the SAME range `git rebase
# <upstream>` itself computes (not RESTORE_BASE_HEAD, which in the exact
# incident shape already equals the merge commit itself, making
# RESTORE_BASE_HEAD..head the empty range A..A and this check a no-op).
_range_has_merge_commit() {  # _range_has_merge_commit <head>
  local range_base="${_BRANCH_RUN_BASE:-origin/$PULL_BRANCH}"
  git rev-parse --verify --quiet "$range_base" >/dev/null 2>&1 || return 1
  [ -n "$(git rev-list --merges --max-count=1 "$range_base..$1" 2>/dev/null || true)" ]
}

# The known-safe local commit to reset back to when this run needs to discard
# its own (possibly polluted) resolution attempt and retry cleanly. Starts
# equal to SCRIPT_ENTRY_HEAD but can ADVANCE — see sync_restore_base_head()
# below. SCRIPT_ENTRY_HEAD itself is NEVER reassigned: verify_content_
# survived()'s --before-sha and the API fallback's <base_sha> both need it to
# keep meaning "the original commit our own payload is built on," not
# "wherever it's currently safe to reset to."
RESTORE_BASE_HEAD="$SCRIPT_ENTRY_HEAD"

# True only when current local HEAD is KNOWN to be either RESTORE_BASE_HEAD
# itself or a clean, unmutated-by-us append on top of it — i.e. sync_
# restore_base_head() below is safe to call. Adversarial review (Codex,
# BRO-259) found that a plain ancestor check alone is NOT sufficient: a
# `git merge origin/$PULL_BRANCH -X ours` resolution produces a merge commit
# whose first parent IS RESTORE_BASE_HEAD, so it passes the ancestor check
# even though it's OUR OWN unverified resolution output, not a foreign
# commit — adopting it would let a later content-drop reset (or the API
# fallback) silently retry/diff that same possibly-bad tree forever instead
# of truly falling back to the original payload. (The rebase and reset+
# cherry-pick resolution paths don't have this problem: both replay onto
# origin's tip as brand-new commits, so RESTORE_BASE_HEAD is generally NOT
# even a graph ancestor of their result — the plain ancestor check already
# rejects those on its own.) Set false the moment this iteration's own
# resolution touches history (history_changed=true below); set true again
# only once HEAD is deliberately reset back to RESTORE_BASE_HEAD.
HEAD_TRUSTED_CLEAN=true

# BRO-259 (recurrence of #769): #769 taught restore_head_if_moved() (below)
# to preserve a HEAD that only ADVANCED past SCRIPT_ENTRY_HEAD — e.g. a
# concurrent writer on this shared local checkout committed to the same
# branch while this script ran (push_mutex_acquire fails OPEN under extreme
# contention — see the push_mutex_acquire comment above). But three OTHER
# call sites further down (the two "commit-dropped-post-push" resets in the
# retry loop, and the Git-Data-API fallback's pre-diff reset) did a DIRECT,
# unconditional `git reset --hard "$SCRIPT_ENTRY_HEAD"` with none of that
# protection — reported live: a session's already-merged commits were
# silently dropped THREE separate times in one run.
#
# Callers MUST gate on HEAD_TRUSTED_CLEAN (see above) before calling this —
# it does not check that itself, so a caller at the wrong point in the flow
# (e.g. right after this iteration's own merge) can still misuse it. Safe
# call sites: the top of every retry-loop iteration, and immediately before
# the pre-resolution reset — both gated by HEAD_TRUSTED_CLEAN in the loop
# body below.
#
# Residual TOCTOU (Codex, BRO-259): there is a small window between this
# function's `git rev-parse HEAD` read and the caller's subsequent
# `git reset --hard` where a concurrent writer could land yet another commit
# that then gets discarded unseen. Closing that completely would need an
# atomic compare-and-swap on the working-tree HEAD, which git doesn't offer;
# under the mutex (task #556) this window is sub-millisecond and only reached
# at all when the mutex has already failed open, so it's accepted as a
# known, narrow residual rather than engineered away.
sync_restore_base_head() {
  local current
  current="$(git rev-parse HEAD 2>/dev/null || true)"
  [ -n "$current" ] && [ "$current" != "$RESTORE_BASE_HEAD" ] || return 0
  _head_is_descendant "$RESTORE_BASE_HEAD" "$current" || return 0

  # Don't adopt a candidate that is itself corrupted (conflict markers or a
  # parentless commit) — adoption is meant ONLY for clean foreign appends. A
  # poisoned candidate must stay caught by assert_no_conflict_markers /
  # assert_no_orphan_commit, which already run right after every loop-top
  # call to this function — but those only work if RESTORE_BASE_HEAD is
  # STILL the last known-clean commit when they fire (their force-reset goes
  # through restore_head_if_moved, which no-ops the instant current_head ==
  # RESTORE_BASE_HEAD). Leaving RESTORE_BASE_HEAD unchanged here is what lets
  # that force-reset actually discard the poison instead of silently
  # treating it as the new normal (Codex finding, BRO-259).
  if command -v node >/dev/null 2>&1; then
    if [ -f "$SCRIPT_DIR/../check-orphan-commits.js" ] \
         && ! node "$SCRIPT_DIR/../check-orphan-commits.js" --range="${RESTORE_BASE_HEAD}..${current}" >/dev/null 2>&1; then
      echo "::warning::push-with-retry: HEAD advanced from $RESTORE_BASE_HEAD to $current but the new commit(s) include a parentless/orphan commit — NOT adopting as the restore point (BRO-259); the existing corruption guard will catch and reset it instead."
      return 0
    fi
    if [ -f "$SCRIPT_DIR/conflict-markers.js" ] && [ "${PUSH_SKIP_CONFLICT_CHECK:-}" != "1" ]; then
      # Same bypass assert_no_conflict_markers() honors (Codex finding,
      # BRO-259): without it, an intentional fixture/doc file that legitimately
      # embeds marker-like lines would get refused here even though the rest
      # of the pipeline (and PUSH_SKIP_CONFLICT_CHECK itself) explicitly
      # allows it — the foreign append would then be silently dropped by the
      # next reset instead of preserved.
      local candidate_files=()
      local f
      while IFS= read -r f; do
        [ -n "$f" ] && [ -f "$f" ] && candidate_files+=("$f")
      done < <(git diff --no-renames --name-only --diff-filter=ACM "$RESTORE_BASE_HEAD" "$current" 2>/dev/null || true)
      local candidate_rc=0
      [ ${#candidate_files[@]} -eq 0 ] || printf '%s\n' ${candidate_files[@]+"${candidate_files[@]}"} | _scan_conflict_markers >/dev/null 2>&1 || candidate_rc=$?
      # Only a marker that was actually found may leave these commits open to the
      # next reset; a scan that failed must not cost a concurrent writer a commit.
      if [ "$candidate_rc" -eq 1 ]; then
        echo "::warning::push-with-retry: HEAD advanced from $RESTORE_BASE_HEAD to $current but the new commit(s) contain unresolved conflict markers — NOT adopting as the restore point (BRO-259); the existing corruption guard will catch and reset it instead."
        return 0
      fi
    fi
  fi

  echo "::warning::push-with-retry: local HEAD advanced from $RESTORE_BASE_HEAD to $current (a concurrent writer on the shared checkout) — adopting it as the new restore point so a later reset never drops it (BRO-259, recurrence of #769)."
  git log --oneline "$RESTORE_BASE_HEAD".."$current" 2>/dev/null | sed 's/^/    adopted: /' || true
  RESTORE_BASE_HEAD="$current"
}

# Call immediately before every `exit 1` in the retry loop below. If local
# HEAD no longer matches what it was when this script started, force it back
# and name the at-risk commit(s) loudly — an abort must be a true no-op on
# local refs, never a silent partial rewrite.
restore_head_if_moved() {
  local reason="${1:-unknown}"
  local force="${2:-}"
  [ -n "$RESTORE_BASE_HEAD" ] || return 0
  local current_head
  current_head="$(git rev-parse HEAD 2>/dev/null || true)"
  [ -n "$current_head" ] && [ "$current_head" != "$RESTORE_BASE_HEAD" ] || return 0

  # Task #769: if the restore base is an ANCESTOR of the current HEAD,
  # nothing was lost — HEAD only ADVANCED (a parallel session committing to
  # this shared local branch mid-run, or this script's own merge fallback
  # folding origin in ON TOP of our commits). `reset --hard` back to the
  # restore base would DROP those newer commits — the exact silent-loss
  # failure this guard exists to prevent, self-inflicted by the guard. The
  # #543 invariant this function actually protects is "the entry commits
  # stay reachable", and in the descendant case they already are; so
  # preserve the newer commits and leave HEAD alone. Only a
  # rewritten/shortened history (restore base no longer reachable) still
  # triggers the forced restore below.
  #
  # EXCEPTION (ship-check adversarial finding): the CORRUPTION aborts —
  # conflict-markers / orphan-commit — fire precisely BECAUSE a descendant
  # commit is poisoned (this script's own merge fallback committed markers
  # or a parentless root). Preserving that descendant wedges the checkout:
  # the same assert re-fires on every future run, and the poisoned commit
  # becomes publishable by any other push path. Those call sites pass
  # force=1 to restore unconditionally; the discarded SHAs stay recoverable
  # via reflog and are logged loudly below either way.
  if [ "$force" != "1" ] && _head_is_descendant "$RESTORE_BASE_HEAD" "$current_head"; then
    echo "::warning::push-with-retry: local HEAD advanced from $RESTORE_BASE_HEAD to $current_head during this run (abort reason: $reason) — entry commits are intact ancestors; preserving the commits made during the run instead of resetting (task #769)."
    git log --oneline "$RESTORE_BASE_HEAD".."$current_head" 2>/dev/null | sed 's/^/    preserved: /' || true
    return 0
  fi

  echo "::error::push-with-retry: local HEAD moved from $RESTORE_BASE_HEAD to $current_head during this run (abort reason: $reason)."
  echo "::error::  Commit(s) unique to the current (about-to-be-discarded) HEAD:"
  git log --oneline "$RESTORE_BASE_HEAD".."$current_head" 2>/dev/null | sed 's/^/    /' || true
  echo "::error::  Commit(s) being restored (this run's original local history):"
  git log --oneline "$RESTORE_BASE_HEAD" -5 2>/dev/null | sed 's/^/    /' || true
  if git reset --hard "$RESTORE_BASE_HEAD" 2>/dev/null; then
    echo "::error::push-with-retry: restored HEAD to $RESTORE_BASE_HEAD before aborting — the commit(s) above are intact on local main again."
  else
    echo "::error::push-with-retry: FAILED to restore HEAD to $RESTORE_BASE_HEAD — recover manually with: git reset --hard $RESTORE_BASE_HEAD"
  fi
}

# Why the trap above (registered right after push_mutex_acquire, before this
# function even existed) needs restore_head_if_moved: an uncontrolled `set -e`
# exit (e.g. a non-`|| true`-guarded command failing right after a rebase/
# merge/cherry-pick has already moved HEAD, such as restore_protected_fields()'s
# `count=$(node ...)`) skips every explicit `restore_head_if_moved` call below
# — the script just dies mid-function with HEAD already moved and no repair
# ever runs. The EXIT trap fires on ALL exits, including these, so it closes
# the gap regardless of which line triggered it. Gated on non-zero exit status
# only: on a genuine successful push (exit 0), HEAD legitimately differs from
# SCRIPT_ENTRY_HEAD (the rebase/merge WAS supposed to move it and its result
# WAS just pushed) — resetting there would silently strand local main behind
# what was just pushed. Idempotent with the manual calls (restore_head_if_moved
# no-ops if HEAD already matches).

# is_modify_delete: see modify-delete-conflict.sh (sourced at the top, BRO-5494).

# Auto-resolve conflicts by keeping our run's version of state files.
# Args: $1 = "rebase" or "merge" (determines ours/theirs mapping)
#
# During rebase: our commits = "theirs", remote base = "ours"
# During merge:  our branch = "ours",   remote = "theirs"
# BRO-6866: <show>/<file>.json, show dir not _- or .-prefixed, not failed-fetches.json.
# Mirrors isReviewFilePath() in review-texts-api-fallback.js.
_is_review_text_path() {
  case "$1" in
    */*/*|failed-fetches.json|*/failed-fetches.json) return 1 ;;
    _*/*|.*/*) return 1 ;;
    */*.json) return 0 ;;
  esac
  return 1
}

resolve_conflicts() {
  local mode="${1:-merge}"
  local resolved=false
  local conflicted_files
  conflicted_files=$(git diff --name-only --diff-filter=U 2>/dev/null || true)

  if [ -z "$conflicted_files" ]; then
    return 1  # No conflicts to resolve
  fi

  echo "  Conflicted files ($mode mode):"
  echo "$conflicted_files" | sed 's/^/    /'

  # Determine the correct flag to keep "our run's data" vs "remote's data"
  local keep_local keep_remote
  if [ "$mode" = "rebase" ]; then
    keep_local="--theirs"   # In rebase: theirs = our commits being replayed
    keep_remote="--ours"    # In rebase: ours = the remote base
  else
    keep_local="--ours"     # In merge: ours = our branch
    keep_remote="--theirs"  # In merge: theirs = remote being merged
  fi

  while IFS= read -r file; do
    # BRO-6594: a conflicted path our outgoing commits never touched is a
    # rename-detection artifact (git paired an unrelated, similar-looking file
    # of ours with it, e.g. two runs that drained the same pending stub and each
    # added a different new one). Our run has no change to make there, so the
    # remote's version (or its absence) is correct by construction.
    if [ "$(_crosswire side "$file")" = "remote" ]; then
      if git cat-file -e "origin/$PULL_BRANCH:$file" 2>/dev/null; then
        echo "  Auto-resolving (untouched by this run, rename-detection artifact; keep remote): $file"
        git checkout "origin/$PULL_BRANCH" -- "$file" 2>/dev/null && git add -- "$file" 2>/dev/null && resolved=true
      else
        echo "  Auto-resolving (untouched by this run, rename-detection artifact; remote has no such file): $file"
        git rm -q -f -- "$file" 2>/dev/null && resolved=true
      fi
      continue
    fi
    # Handle modify/delete conflicts first — git checkout --ours/--theirs
    # fails when one side deleted the file (no version to checkout).
    # Common case: poller creates --unknown.json, LLM scoring renames to
    # --named-critic.json, so the --unknown file is deleted on remote.
    if is_modify_delete "$file" "$mode"; then
      if [ "$IS_DELETED_LOCALLY" = "true" ]; then
        # We deleted it, remote modified — keep remote's version
        echo "  Auto-resolving modify/delete (accept remote version): $file"
        git checkout $keep_remote "$file" 2>/dev/null && git add "$file" 2>/dev/null && resolved=true
      elif [ "$IS_LOCAL_ADDITION" = "true" ]; then
        # BRO-5494: remote never had this path (base lacked it too). git's
        # rename detection paired our NEW file with a file the remote deleted,
        # so this is our addition, not a remote deletion. Keep our version.
        echo "  Auto-resolving modify/delete (keep local addition, remote never had it): $file"
        mkdir -p "$(dirname "$file")" \
          && git show "$(modify_delete_local_ref "$mode"):$file" >"$file" 2>/dev/null \
          && git add -- "$file" 2>/dev/null && resolved=true
      else
        # Remote deleted (renamed), we modified — accept the deletion.
        # The renamed version already exists on remote with the correct data.
        echo "  Auto-resolving modify/delete (accept deletion): $file"
        git rm -f "$file" 2>/dev/null && resolved=true
      fi
      continue
    fi

    # BRO-6866: review-text file both runs wrote (add/add, or rename/delete
    # where the other run named the same file). Run 45298776421 lost 21 files
    # to a rescue branch here: the generic arm below refuses because our
    # blob differs. The field-wise merge (BRO-5211) keeps both sides' fields.
    # Gated on the review-texts remote and the exact <show>/<file>.json shape
    # the API fallback uses (review-texts-api-fallback.js isReviewFilePath).
    # Success is judged by the index, not the helper's exit status (it always
    # exits 0 and leaves paths it cannot merge unmerged).
    if [ "${PUSH_API_REVIEW_TEXTS:-}" = "1" ] && _is_review_text_path "$file"; then
      local _swap=""
      [ "$mode" = "rebase" ] || _swap="--swap-stages"
      node "$SCRIPT_DIR/review-json-three-way-merge.js" --only="$file" --tie=upstream $_swap 2>&1 | sed 's/^/    /' || true
      if [ -z "$(git ls-files -u -- "$file" 2>/dev/null)" ] && [ -f "$file" ]; then
        echo "  Auto-resolving (review-text field merge): $file"
        resolved=true
        continue
      fi
      echo "  ::warning::review-text field merge could not resolve $file; falling through to the generic arm"
    fi

    case "$file" in
      data/audit/feedback-request-ledger.json)
        # Unlike other data/audit/* files (per-run-independent logs, safe to
        # keep-local on conflict), this ledger accumulates entries across
        # runs and now has TWO independent writers (process-feedback.yml +
        # generate-remediation-plan.js via auto-fix-feedback-bug.yml, task
        # #1440) — a whole-file keep-local would silently drop the other
        # writer's newly-added or newly-flipped-to-live entries, recreating
        # the exact silent-loss bug this ledger exists to prevent. Same
        # per-key-union pattern as commercial.json/diary-shows.json below.
        echo "  Auto-resolving (feedback-ledger merge): $file"
        if node "$SCRIPT_DIR/merge-commercial-conflict.js" "$file" "$keep_local" "$keep_remote" 2>&1; then
          git add "$file" 2>/dev/null && resolved=true
        else
          echo "  ::warning::feedback-ledger merge failed for $file; falling back to keep-local"
          git checkout $keep_local "$file" 2>/dev/null && git add "$file" 2>/dev/null && resolved=true
        fi
        ;;
      data/audit/express-retry-queue.json)
        # Multi-writer (card #1889): opening-night-express.yml uses a
        # per-show concurrency group, so multiple shows opening the same
        # night can each append a retry entry around the same time. Unlike
        # the per-run-independent audit/ logs below, a whole-file keep-local
        # here would silently drop one show's queued retry — same class as
        # feedback-request-ledger.json above.
        echo "  Auto-resolving (express-retry-queue merge): $file"
        if node "$SCRIPT_DIR/merge-commercial-conflict.js" "$file" "$keep_local" "$keep_remote" 2>&1; then
          git add "$file" 2>/dev/null && resolved=true
        else
          echo "  ::warning::express-retry-queue merge failed for $file; falling back to keep-local"
          git checkout $keep_local "$file" 2>/dev/null && git add "$file" 2>/dev/null && resolved=true
        fi
        ;;
      data/audit/ob-venue-candidates.json)
        # BRO-158 ("the #788 class"): 4 independent producers, each in its
        # own GitHub Actions checkout. Falling to the generic keep-local case
        # below would silently drop every candidate the OTHER run staged or
        # pruned this push cycle — the exact real merge conflict this ticket
        # was filed against (2026-08-03). mergeObVenueCandidates unions both
        # sides by candidateHash; ours wins on shared keys. (The likelier
        # non-conflicting-rebase shape of this same race is covered by
        # reconcile_merged_json() instead — see this file's registry entry.)
        echo "  Auto-resolving (ob-venue-candidates merge): $file"
        if node "$SCRIPT_DIR/merge-commercial-conflict.js" "$file" "$keep_local" "$keep_remote" 2>&1; then
          git add "$file" 2>/dev/null && resolved=true
        else
          echo "  ::warning::ob-venue-candidates merge failed for $file; falling back to keep-local"
          git checkout $keep_local "$file" 2>/dev/null && git add "$file" 2>/dev/null && resolved=true
        fi
        ;;
      data/audit/alert-digest-queue.json)
        # BRO-257: 12+ independent workflows call queueDigestLine() and push
        # through this file (data-health-check.yml, scrape-new-aggregators.yml,
        # process-feedback.yml, audit-aggregator-gap.yml, check-arm-yield.yml,
        # affiliate-link-integrity.yml, promote-we-aggregator.yml,
        # opening-night-broadcast.yml, ...). Unlike the per-run-independent
        # audit/ logs in the generic arm below, this queue accumulates lines
        # across runs — a whole-file keep-local here would silently drop
        # whichever writer lost the rebase/push race's newly-queued (or
        # newly-cleared) digest line. Same class as feedback-request-ledger.json
        # and express-retry-queue.json above.
        echo "  Auto-resolving (alert-digest-queue merge): $file"
        if node "$SCRIPT_DIR/merge-commercial-conflict.js" "$file" "$keep_local" "$keep_remote" 2>&1; then
          git add "$file" 2>/dev/null && resolved=true
        else
          echo "  ::warning::alert-digest-queue merge failed for $file; falling back to keep-local"
          git checkout $keep_local "$file" 2>/dev/null && git add "$file" 2>/dev/null && resolved=true
        fi
        ;;
      data/collection-state/*|data/audit/*)
        # State files: keep our run's version (each run writes independently)
        echo "  Auto-resolving (keep local): $file"
        git checkout $keep_local "$file" 2>/dev/null && git add "$file" 2>/dev/null && resolved=true
        ;;
      data/commercial.json|data/commercial-pending-review.json|data/commercial-research-queue.json)
        # Per-slug JSON merge so concurrent writers don't lose entries. The
        # "accept remote" default in this block previously silently dropped
        # local writes to commercial-pending-review.json — caught by ship-check
        # CDX-P0-1. mergeCommercialJson preserves humanReviewed* flags from the
        # loser side; mergePendingReview unions per-slug pending entries by
        # newest researchedAt. commercial-research-queue.json is written by 5
        # different cron workflows and previously fell to the generic
        # "accept remote" case below, silently dropping local queue additions
        # on conflict (plan-review finding, 2026-07-19) — mergeResearchQueue
        # unions both sides' slug arrays instead.
        echo "  Auto-resolving (per-slug merge): $file"
        if node "$SCRIPT_DIR/merge-commercial-conflict.js" "$file" "$keep_local" "$keep_remote" 2>&1; then
          git add "$file" 2>/dev/null && resolved=true
        else
          echo "  ::warning::Commercial merge failed for $file; falling back to keep-local"
          git checkout $keep_local "$file" 2>/dev/null && git add "$file" 2>/dev/null && resolved=true
        fi
        ;;
      data/diary-shows.json)
        # Array-of-shows merge so concurrent Mezzanine writers (import-mezzanine-
        # historical, resolve-unmatched-imports, refresh-mezzanine-catalog) don't
        # lose each other's newly-added shows. The generic "accept remote" case
        # below would drop this run's additions wholesale (card #176, same class
        # as commercial.json CDX-P0-1). mergeDiaryShows unions both sides by
        # mezzanineId; ours wins on shared keys.
        echo "  Auto-resolving (diary-shows merge): $file"
        if node "$SCRIPT_DIR/merge-commercial-conflict.js" "$file" "$keep_local" "$keep_remote" 2>&1; then
          git add "$file" 2>/dev/null && resolved=true
        else
          echo "  ::warning::diary-shows merge failed for $file; falling back to keep-local"
          git checkout $keep_local "$file" 2>/dev/null && git add "$file" 2>/dev/null && resolved=true
        fi
        ;;
      data/awards.json)
        # Per-slug, deep-ceremony-key-union merge (BRO-76). awards.json is
        # DUAL-TRACKED (see .github/workflows/CLAUDE.md "Public Show JSON
        # Safety"): update-tony-awards.yml and update-precursor-awards.yml
        # both commit it straight to this repo on independent, overlapping
        # seasonal schedules (Apr-Jun), in addition to calling push-core-data
        # for the private repo copy. The generic "accept remote" case below
        # would silently drop this run's award data wholesale on conflict —
        # same data-loss class as commercial.json (CDX-P0-1) and diary-
        # shows.json (#176). mergeAwardsJson unions slugs, then deep-unions
        # ceremony keys within a shared slug (a Tony write and an Olivier
        # write for the same show both survive).
        echo "  Auto-resolving (awards merge): $file"
        if node "$SCRIPT_DIR/merge-commercial-conflict.js" "$file" "$keep_local" "$keep_remote" 2>&1; then
          git add "$file" 2>/dev/null && resolved=true
        else
          echo "  ::warning::awards merge failed for $file; falling back to keep-local"
          git checkout $keep_local "$file" 2>/dev/null && git add "$file" 2>/dev/null && resolved=true
        fi
        ;;
      data/newsletter-state.json)
        # BRO-5509: per-(weekStart, edition) issue merge. The Broadway and West
        # End newsletter runs (newsletter-draft.yml on per-edition concurrency
        # groups, the newsletter-draft-refresh.yml matrix, the daily
        # newsletter-state-reconcile.yml) each upsert their own edition's issue
        # and push in parallel. The generic arm below keeps one side whole and
        # drops the other edition's entry, so next week's issue can re-feature
        # the shows it already ran. mergeNewsletterState is three-way per key
        # (base = stage 1), capped like the writer at the newest 24 issues.
        echo "  Auto-resolving (newsletter-state merge): $file"
        if node "$SCRIPT_DIR/merge-commercial-conflict.js" "$file" "$keep_local" "$keep_remote" 2>&1; then
          git add "$file" 2>/dev/null && resolved=true
        else
          echo "  ::warning::newsletter-state merge failed for $file; falling back to keep-local"
          git checkout $keep_local "$file" 2>/dev/null && git add "$file" 2>/dev/null && resolved=true
        fi
        ;;
      _pending/*.json)
        # BRO-5716: broadway-review-texts pending stub written by two concurrent
        # poller runs that found the same review. Usually reported as
        # rename/delete (both runs drained the same older stub), which no -X
        # option settles, and the generic arm below refuses our differing blob,
        # so every attempt failed and the run lost all its new review files.
        # mergePendingStubs field-merges stubs for the SAME review; anything
        # else (different url, bad JSON) stays unresolved, as the arm below.
        if node "$SCRIPT_DIR/merge-pending-stub.js" "$file" "$keep_local" "$keep_remote" 2>&1; then
          echo "  Auto-resolving (pending-stub merge): $file"
          git add -- "$file" 2>/dev/null && resolved=true
        else
          echo "  ::warning::pending-stub merge refused for $file; leaving unresolved"
        fi
        ;;
      *)
        # Other data files: accept remote (other workflows' changes) — but
        # ONLY when doing so doesn't discard real content our own commit
        # introduced (task #619 P0). Confirmed via fault injection (a
        # type-change conflict, the one structural shape that survives -X
        # ours/theirs auto-resolution and reaches this arm): blindly
        # `checkout $keep_remote` here replaces the WHOLE file with the
        # remote/base side, with nothing downstream re-checking file
        # CONTENT — the post-rebase survival check only tracks ADDED files
        # (--diff-filter=A) and no-ops on a pure modification, and the
        # no-op-rebase guard only proves the remote tip became an ancestor
        # of HEAD, a different and insufficient direction. Compare what
        # we're about to accept against what OUR side actually has for this
        # file; if identical there's nothing to lose. If they differ, leave
        # this file's conflict UNRESOLVED instead of silently discarding
        # real content — the round loop / rebase --continue then fails for
        # THIS file and the caller cascades to the more careful fallbacks
        # (merge -X ours, then reset+cherry-pick, which replays our FULL
        # commit range with --strategy-option=theirs rather than
        # wholesale-accepting remote for one file). A second, independent
        # backstop for exactly this class now also runs post-push: see
        # verify_content_survived() / push-content-survival.js.
        local accept_ref our_ref accept_blob our_blob
        if [ "$mode" = "rebase" ]; then
          accept_ref="HEAD"; our_ref="REBASE_HEAD"
        else
          accept_ref="MERGE_HEAD"; our_ref="HEAD"
        fi
        # git rev-parse (blob OID), NOT `$(git show ...)` (ship-check/Codex
        # finding): command substitution strips ALL trailing newlines and
        # mangles binary/NUL content, so e.g. "x\n" and "x\n\n" would compare
        # equal even though they're genuinely different — silently accepting
        # remote's version was still "safe, identical" when it wasn't. Blob
        # OIDs are exact content identity, same as push-content-survival.js.
        accept_blob=$(git rev-parse --verify --quiet "$accept_ref:$file" 2>/dev/null || echo "__ABSENT__")
        our_blob=$(git rev-parse --verify --quiet "$our_ref:$file" 2>/dev/null || echo "__ABSENT__")
        if [ "$accept_blob" = "$our_blob" ]; then
          echo "  Auto-resolving (keep remote, content identical): $file"
          git checkout $keep_remote "$file" 2>/dev/null && git add "$file" 2>/dev/null && resolved=true
        else
          echo "  ::warning::Refusing to auto-accept remote for $file — our version differs from remote's and would be silently discarded (task #619). Leaving unresolved so a safer fallback (merge/cherry-pick) can integrate it instead."
        fi
        ;;
    esac
  done <<< "$conflicted_files"

  if [ "$resolved" = "true" ]; then
    return 0
  fi
  return 1
}

# After rebase/merge, restore any manually-set correction fields
# (humanReviewScore, manualContentTier, etc.) that -X theirs silently dropped.
# These fields are ONLY set by humans, never by CI — always safe to restore.
# BRO-6594: rename-detection cross-wiring guard (scripts/lib/rename-crosswire.js).
# _crosswire <side PATH|repair>: runs the helper against this iteration's
# merge-base, pre-resolution HEAD and remote tip. Prints nothing (and the
# callers treat that as "no opinion") when the merge-base is unavailable
# (shallow checkout) or node is missing.
_crosswire() {
  command -v node &>/dev/null || return 0
  [ -n "${PRE_REBASE_SHA:-}" ] || return 0
  local base
  base=$(git merge-base "$PRE_REBASE_SHA" "origin/$PULL_BRANCH" 2>/dev/null) || return 0
  [ -n "$base" ] || return 0
  node "$SCRIPT_DIR/rename-crosswire.js" "$@" --base "$base" --ours "$PRE_REBASE_SHA" --remote "origin/$PULL_BRANCH" 2>/dev/null || true
}

# After a strategy reports success, put every one-sided path back to its own
# side's version: git's rename guess can move our content into a path only the
# remote touched (silently losing the remote's file) without any conflict.
# No-op on a merge rename detection did not distort. Runs before the
# protected-field / union reconciliation passes so those still see the result.
undo_rename_crosswiring() {
  local out
  out=$(_crosswire repair)
  [ -n "$out" ] || return 0
  printf '%s\n' "$out" | grep -v '^REPAIRED=' || true
  if grep -q '^REPAIRED=[1-9]' <<<"$out"; then
    echo "::warning::push-with-retry: undid git rename-detection cross-wiring (BRO-6594) — see the paths above"
    bash "$SCRIPT_DIR/commit-or-amend.sh" "origin/$PULL_BRANCH" >/dev/null 2>&1 || true
  fi
}

restore_protected_fields() {
  undo_rename_crosswiring
  if ! command -v node &>/dev/null; then return 0; fi
  local remote_ref="origin/$PULL_BRANCH"
  local count
  count=$(node "$SCRIPT_DIR/restore-protected-fields.js" "$remote_ref")
  if [ "$count" -gt 0 ] 2>/dev/null; then
    echo "  Restored protected fields in $count file(s) after rebase"
    # -u, not -A (BRO-3668, same reasoning as reconcile_merged_json's task #574
    # note): restore-protected-fields.js only rewrites tracked files, and -A also
    # swept any untracked file in the worktree into the pushed commit.
    git add -u
    bash "$SCRIPT_DIR/commit-or-amend.sh" "origin/$PULL_BRANCH" >/dev/null 2>&1 || true
  fi
}

# Post-rebase reconciliation of the union-merged JSON files (task #420,
# ship-check/Codex finding). resolve_conflicts() knows to per-slug UNION
# commercial-pending-review.json et al., but it ONLY runs when the rebase
# actually conflicts — and `git rebase -X theirs` resolves conflicting hunks in
# favour of our replayed commits WITHOUT reporting a conflict. Measured on a
# fixture editing two different slugs three lines apart: "Successfully rebased",
# no conflict, remote slug's edit silently gone, merger never invoked.
#
# This pass re-merges those files against the remote tip after history moved,
# using the same union functions. OPT-IN (PUSH_RECONCILE_MERGED_JSON=1): ~114
# workflows push through this helper and flipping their conflict semantics
# wholesale is not a safe side effect of one card, so the default is unchanged.
# Fail-OPEN like restore_protected_fields — a reconciliation error must never
# block an otherwise-good push.
reconcile_merged_json() {
  command -v node >/dev/null 2>&1 || return 0
  [ -f "$SCRIPT_DIR/reconcile-merged-json.js" ] || return 0

  # ONE invocation per target set: stdout is one changed repo-relative path
  # per line (empty = nothing to do), stderr streams to the job log. Running
  # the SAME target set twice (once for the log, once for the list) would
  # report empty the second time — the first pass has already written the
  # merged files.
  # BRO-4484 / BRO-10321: PUSH_RECONCILE_BASE hands the mergers this attempt's
  # pre-rebase fork point. Their own `merge-base HEAD origin` would be
  # origin's tip by now (we just rebased onto it), i.e. base == remote. Set
  # inline per call, never exported. Empty (shallow/unborn entry) is fine:
  # reconcile-merged-json.js then falls back per merger.
  local out=""
  if [ "${PUSH_RECONCILE_MERGED_JSON:-}" = "1" ]; then
    out=$(PUSH_RECONCILE_BASE="$RECONCILE_BASE" node "$SCRIPT_DIR/reconcile-merged-json.js" "origin/$PULL_BRANCH") || out=""
  fi

  # BRO-257: unconditional — NOT gated behind PUSH_RECONCILE_MERGED_JSON like
  # the opt-in sweep above. data/audit/alert-digest-queue.json's own case arm
  # in resolve_conflicts() only fires when git actually reports a conflict,
  # but two writers appending a new entry at the same position (the common
  # case: queueDigestLine() always appends at the end) hit exactly the hole
  # this whole module exists for — `git rebase -X theirs` auto-resolves that
  # add/add hunk in favour of our replayed commit WITHOUT ever reporting a
  # conflict, so resolve_conflicts() never runs. Most of this file's 12+
  # writer workflows never set PUSH_RECONCILE_MERGED_JSON (confirmed via
  # grep across .github/workflows/*.yml), and its registry entry is
  # deliberately optInReconcile:false (reconciled via the case arm, not the
  # opt-in sweep) — so without this second, targeted call it would be
  # silently unprotected on the common path. Scoped to the files named in this one call (alert-digest-queue.json, feedback-request-ledger.json; BRO-2463);
  # does not change the opt-in default for any other MANAGED file or caller.
  # BRO-5204: alert-ledger.json and guard-escalation-state.json too. Both are
  # multi-writer keyed objects whose writers all append new keys at the end,
  # so the same clean -X theirs hunk dropped the other writer's keys: land.yml
  # commit de49618478c erased the 8 time-bomb-tests:* conditions
  # audit-time-bomb-tests.yml had added 5 min earlier (ea3aba1fe5d), leaving
  # their cards uncheckable. Both run additions-only (registry localReconcile):
  # only keys the base proves the remote added come back, shared keys keep the
  # rebase's own blend, and with no readable base nothing is added.
  # BRO-5310: include the router-attempt and breaker-transition JSONL logs.
  # Router attempts use the pre-rebase base to preserve 30-day retention prunes;
  # breaker transitions only append and use their registered union merger.
  # BRO-5955: the two Express hand-off files. Express runs per show, so on a
  # night with several openings one show's clean -X theirs hunk replaced
  # another's retry entry and completed marker (81788096e4 erased Imaginary
  # Invalid's 03:15Z retry). The queue uses its three-way merge (honours
  # pruneStale), the completed file runs additions-only under `shows`.
  local ledger_out
  ledger_out=$(PUSH_RECONCILE_BASE="$RECONCILE_BASE" node "$SCRIPT_DIR/reconcile-merged-json.js" "origin/$PULL_BRANCH" --always) || ledger_out=""
  if [ -n "$ledger_out" ]; then
    out="${out}${out:+$'\n'}${ledger_out}"
  fi

  [ -n "$out" ] || return 0

  # `git add` exactly the reconciled paths — NEVER `-A` (task #574 ship-check/
  # Codex finding: a blanket -A would also sweep up any OTHER untracked file
  # sitting in the job's working tree at this point, e.g. update-show-
  # status.yml's discovery-blocked audit JSON, which is deliberately pushed
  # to the PRIVATE repo only via a separate `gh api` step and must never land
  # in this public amended commit).
  local changed_files=()
  local line
  while IFS= read -r line; do
    [ -n "$line" ] && changed_files+=("$line")
  done <<< "$out"
  [ ${#changed_files[@]} -gt 0 ] || return 0

  echo "  Reconciled ${#changed_files[@]} union-merged JSON file(s) against origin/$PULL_BRANCH (task #420): ${changed_files[*]:-}"
  git add -- ${changed_files[@]+"${changed_files[@]}"}
  bash "$SCRIPT_DIR/commit-or-amend.sh" "origin/$PULL_BRANCH" >/dev/null 2>&1 || true
}

# Post-push CONTENT-survival check (task #619 P0). See scripts/lib/
# push-content-survival.js for the full rationale: neither the post-rebase
# survival check (ADDED files only) nor the no-op-rebase ancestor check can
# detect a rebase/merge/cherry-pick that silently discards a MODIFIED file's
# content while still producing a genuinely pushable (and pushed) commit.
# Called right after every point below that believes a push just succeeded.
# Re-fetches (bounded, best-effort) so the check reads the TRUE current tip,
# not a possibly-stale local tracking ref. Fails OPEN on the fetch itself (a
# network hiccup here must not manufacture a failure on an otherwise-good
# push) — never fails open on the content comparison, since that IS the
# signal this guard exists to catch.
#
# KNOWN RESIDUAL GAP (ship-check/Codex finding): this fetches AFTER our own
# push, so a third workflow that pushes to $PULL_BRANCH in the window between
# our push and this fetch can advance the file to yet another state — neither
# our intended content NOR the pre-edit base — which classifyFileSurvival()
# reports as "ambiguous" (assumed to be a legitimate concurrent edit) rather
# than "reverted". This is a real, accepted limitation: closing it completely
# would need a repo-wide lock across every one of the ~130 CI callers, which
# is out of scope for this fix. What this guard DOES catch reliably — and
# what neither pre-existing guard caught at all — is the exact task #619
# signature: our own resolution silently reverting to the pre-edit base with
# no OTHER concurrent write in between (the reproduced incident).
verify_content_survived() {
  # $1 (optional): the SHA that was actually pushed, when it is NOT local HEAD
  # — the Git Data API fallback builds its commit via plumbing without moving
  # HEAD, so its call site must pass $API_NEW_SHA explicitly. Everywhere else
  # HEAD IS the just-pushed commit and the default applies. The pushed SHA
  # lets push-content-survival.js tell "our own rebase integrated a sibling
  # pipeline's concurrent version of the same file" (superseded — warn, pass)
  # from "a write clobbered us after our push" (fail) — the distinction whose
  # absence made 6 Opening Night Poller runs go deterministically red Aug 7-9
  # while their pushes had actually landed.
  local pushed_sha="${1:-}"
  if [ -z "$pushed_sha" ]; then
    pushed_sha="$(git rev-parse HEAD 2>/dev/null || true)"
  fi
  # Emergency kill switch (ship-check/Codex finding) — this check is new and
  # globally affects every one of the ~130 workflows that push through this
  # helper, unlike the opt-in PUSH_RECONCILE_MERGED_JSON below. Mirrors the
  # existing PUSH_SKIP_CONFLICT_CHECK convention (conflict-marker guard
  # above) so a false-positive storm can be disabled without a code revert.
  [ "${PUSH_SKIP_CONTENT_SURVIVAL_CHECK:-}" = "1" ] && return 0
  [ -n "$SCRIPT_ENTRY_BASE" ] || return 0
  command -v node >/dev/null 2>&1 || return 0
  [ -f "$SCRIPT_DIR/push-content-survival.js" ] || return 0
  # MUST use the explicit-destination refspec (task #394 root cause): a bare
  # `git fetch origin $PULL_BRANCH` does not advance refs/remotes/origin/
  # $PULL_BRANCH under a SHA-pinned checkout refspec (actions/checkout), which
  # would make this check read a STALE tracking ref and false-positive
  # "REVERTED" on a change that actually landed fine (caught by the existing
  # noop-rebase integration test when this check was first wired in — it
  # reproduces exactly that pinned-refspec condition).
  # BRO-2800 review: these fetches decide whether a push that REPORTED success
  # really landed, so they keep the full GIT_NET_TIMEOUT_SEC even inside the
  # retry loop. Under the deadline clamp a slow fetch could time out, leave
  # origin/$PULL_BRANCH stale, and read a landed push as dropped
  # (commit-dropped-post-push + reset + a needless fallback).
  _pwr_in_loop_saved="$_PWR_IN_LOOP"
  _PWR_IN_LOOP=0
  git_fetch ${_BRANCH_RUN_FETCH_ARGS[@]+"${_BRANCH_RUN_FETCH_ARGS[@]}"} origin "+refs/heads/$PULL_BRANCH:refs/remotes/origin/$PULL_BRANCH" >/dev/null 2>&1 \
    || git_fetch ${_BRANCH_RUN_FETCH_ARGS[@]+"${_BRANCH_RUN_FETCH_ARGS[@]}"} origin "$PULL_BRANCH" >/dev/null 2>&1 || true
  _PWR_IN_LOOP="$_pwr_in_loop_saved"
  local survival_args=(
    --before-sha="$SCRIPT_ENTRY_HEAD"
    --base-sha="$SCRIPT_ENTRY_BASE"
    --check-ref="origin/$PULL_BRANCH"
  )
  [ -n "$pushed_sha" ] && survival_args+=(--pushed-sha="$pushed_sha")
  node "$SCRIPT_DIR/push-content-survival.js" ${survival_args[@]+"${survival_args[@]}"}
}

pushed=false
_pushed_via_api_fallback=false
# BRO-9632: a branch run skips the local loop below, which rebases and so would
# push the branch's own commits; the API fallback block after it does the push.
if [ "$_BRANCH_RUN_REWRITTEN" = "true" ]; then
  echo "::error::push-with-retry: this run was started from branch $GITHUB_REF_NAME and an earlier command rebased that branch's own commits onto $PULL_BRANCH, so pushing would land them unchecked. Nothing was pushed. Land the branch, then run the workflow on $PULL_BRANCH (BRO-9632)."
  exit 1
fi
if [ -n "$_BRANCH_RUN_BASE" ]; then
  if git diff --quiet "$_BRANCH_RUN_BASE" HEAD; then
    echo "push-with-retry: this run was started from branch $GITHUB_REF_NAME and committed nothing new; not pushing the branch itself to $PULL_BRANCH (BRO-9632)."
    exit 0
  fi
  assert_no_conflict_markers
  MAX_RETRIES=0
fi
# BRO-2839 loop-exit provenance. This loop has THREE exits and only one of them
# is real exhaustion, but every post-loop record_push_failure call below used to
# hardcode "$MAX_RETRIES" as the attempt count. Measured on the authoritative
# ledger (origin/push-retry-failures:failures.jsonl, 2,264 rows on 2026-09-06):
# all 2,156 retries-exhausted rows carry attempt exactly equal to some caller's
# MAX_RETRIES {3,5,7,8,14,15,20,25} and NOT ONE carries a mid-loop count, so a
# deadline abort after 3 real attempts was indistinguishable from a genuine
# 7-attempt exhaustion. That is the exact discrimination BRO-2839 needs, and the
# PUSH_DEADLINE_SEC comment above has documented the lie since task #458 without
# fixing it.
#   _LOCAL_ATTEMPTS_MADE - real completed local attempts at whichever exit ran.
#   _ABORT_QUALIFIER     - empty for true exhaustion, else why we left early,
#                          rendered as a (qualifier) suffix on the base reason
#                          token to match the existing grammar in this file
#                          (noop-rebase(...), commit-dropped-post-push(...),
#                          api-fallback-exhausted(timeout)). push-retry-deadman.js
#                          branches only on startsWith('noop-rebase') and its hint
#                          tells readers to read the reason, so keeping the base
#                          token holds this row in the retries-exhausted series
#                          instead of starting a new top-level one that falls
#                          outside both.
_LOCAL_ATTEMPTS_MADE="$MAX_RETRIES"
_ABORT_QUALIFIER=""
# Comma-separated inner term for reasons that ALREADY carry a parenthesised
# qualifier, so an api-fallback row reads api-fallback-exhausted(timeout,deadline)
# rather than losing which loop exit preceded it. Empty on true exhaustion.
_abort_inner() { printf '%s' "${_ABORT_QUALIFIER:+,$_ABORT_QUALIFIER}"; }
_PWR_IN_LOOP=1  # BRO-2800: clamps per-op network timeouts (see _set_net_op_timeout)
for ((i = 1; i <= MAX_RETRIES; i++)); do  # not seq: BSD seq counts down for `seq 1 0`
  # Overall wall-clock deadline (hang guard, task #183). $SECONDS counts from this
  # script's start. If a prior attempt's git op stalled up to its per-op timeout,
  # bail out here rather than starting another expensive round — the job must reach
  # a conclusion even under heavy churn. Failing here takes the SAME path as normal
  # retry exhaustion (pushed=false → exit 1) — no new failure mode: callers that
  # tolerate a failed push (health steps: `|| echo ::warning::`) still warn, and
  # callers that fail hard on exit 1 now get a bounded red in ~4 min instead of the
  # 6h hang. A commit resolved just before the deadline is still pushed: the
  # in-iteration push after conflict resolution (below) publishes it before we can
  # break here.
  # BRO-259: refresh the restore point BEFORE anything below can mutate HEAD.
  # Gated on HEAD_TRUSTED_CLEAN: at a fresh loop top after a successful reset
  # (or on the very first iteration), any HEAD delta can only be a concurrent
  # writer. But after a PLAIN-rejected (not content-dropped) post-resolution
  # push, this iteration's own merge/rebase result is deliberately left in
  # place for the next attempt to just retry (existing behavior, unchanged) —
  # HEAD_TRUSTED_CLEAN is false in that case, so this call correctly no-ops
  # instead of mistaking our own unverified merge result for a foreign commit
  # (Codex finding, BRO-259 — see HEAD_TRUSTED_CLEAN's own comment above).
  [ "$HEAD_TRUSTED_CLEAN" = "true" ] && sync_restore_base_head

  if [ "$SECONDS" -ge "$PUSH_DEADLINE_SEC" ]; then
    echo "::warning::push-with-retry: overall deadline ${PUSH_DEADLINE_SEC}s exceeded after $((i - 1)) attempt(s); giving up to avoid hanging the job"
    # This iteration never ran an attempt, so i-1 is the real completed count -
    # the same number the warning above has always printed accurately and the
    # post-loop telemetry has always discarded.
    _LOCAL_ATTEMPTS_MADE=$((i - 1))
    _ABORT_QUALIFIER="deadline"
    break
  fi

  # Re-scan before each attempt: catches both pre-existing committed markers (the
  # 09e78a7a corruption class) and any marker a prior iteration's rebase/merge
  # resolution might have left in the now-outgoing commits.
  assert_no_conflict_markers
  assert_no_orphan_commit
  # BRO-2732: bare assignment, NOT `local` — this is the top-level retry loop
  # (`for ((i = 1; ...))`), not a function, and `local` outside a
  # function aborts under this script's `set -euo pipefail` at line 29, which
  # would turn a transient push failure into a hard exit that skips every
  # remaining retry AND the Git Data API fallback. Same reason the fetch path's
  # explicit_fetch_rc/fetch_start (line ~1333) are bare too.
  push_start=$SECONDS
  [ "$i" -eq 1 ] && refine_entry_base_from_remote_tip
  if git_push_traced origin "$BRANCH"; then
    if verify_content_survived; then
      echo "Push succeeded on attempt $i"
      pushed=true
      break
    else
      echo "::error::push-with-retry: push on attempt $i reported success but our own commit's content is NOT what's on origin/$PULL_BRANCH afterward (task #619) — a prior iteration's conflict resolution silently discarded it. Resetting local HEAD back to our original commit and retrying instead of reporting false success."
      record_push_failure "commit-dropped-post-push" "$i"
      # BRO-259: re-sync immediately before resetting — git_push above did its
      # own network round-trip, the single most likely window in this whole
      # script for a concurrent writer to land a commit (see the fixture in
      # tests/unit/push-with-retry-abort-preserves-head.test.mjs that injects
      # exactly this). Gated on HEAD_TRUSTED_CLEAN for the same reason as the
      # loop-top call — if this push was HEAD_TRUSTED_CLEAN=false's own
      # unverified merge result (not a fresh reset), don't mistake it for a
      # foreign append. The reset itself always runs and always targets
      # RESTORE_BASE_HEAD (the last KNOWN-good point) regardless.
      [ "$HEAD_TRUSTED_CLEAN" = "true" ] && sync_restore_base_head
      git log --oneline "$RESTORE_BASE_HEAD"..HEAD 2>/dev/null | sed 's/^/    discarding (recover via reflog if foreign): /' || true
      # BRO-259 (Codex finding): only mark HEAD trusted if the reset actually
      # landed — a failed reset (e.g. a transient git lock) would otherwise
      # leave this iteration's unverified merge result checked out AND
      # flagged trusted, letting the next loop-top sync adopt it exactly
      # like the bug HEAD_TRUSTED_CLEAN exists to prevent.
      if git reset --hard "$RESTORE_BASE_HEAD" 2>/dev/null; then
        HEAD_TRUSTED_CLEAN=true
      fi
    fi
  else
    # BRO-2732: $? here is git_push's own status (an `if` condition's status is
    # not clobbered on entry to its `else`). This branch is reached ONLY when the
    # push itself failed — the push-succeeded-but-content-lost path above stays
    # inside the `then` arm and falls through untouched. Previously this was the
    # FIRST and most common push of every attempt and it reported nothing at all:
    # control fell straight to the generic "Push failed (attempt N/M)" line below,
    # which names neither the exit code nor the elapsed time, so a 1s rejection
    # and a 90s hang produced identical log text.
    pre_push_rc=$?
    echo "  Pre-resolution push (attempt $i) FAILED in $((SECONDS - push_start))s — $(describe_push_rc "$pre_push_rc")"
    abort_if_hook_rejected "$i"
  fi

  # BRO-2800: mid-iteration deadline check #1. Reached by BOTH failure shapes
  # above (push failed, or push "succeeded" but our content was dropped and
  # HEAD was reset). Nothing has been fetched or resolved in this iteration
  # yet, so leaving here abandons no resolved commit.
  if [ "$SECONDS" -ge "$PUSH_DEADLINE_SEC" ]; then
    echo "::warning::push-with-retry: overall deadline ${PUSH_DEADLINE_SEC}s exceeded during attempt $i (after its push, before fetch); giving up to avoid hanging the job"
    _LOCAL_ATTEMPTS_MADE="$i"
    _ABORT_QUALIFIER="deadline"
    break
  fi

  echo "Push failed (attempt $i/$MAX_RETRIES), fetching remote and rebasing..."
  # Task #394 ROOT-CAUSE FIX: fetch with an EXPLICIT destination refspec so
  # refs/remotes/origin/$PULL_BRANCH is force-advanced to the true remote tip.
  # A bare `git fetch origin $PULL_BRANCH` only guarantees FETCH_HEAD; under
  # actions/checkout's SHA-pinned fetch refspec it leaves the tracking ref STALE,
  # so `git rebase -X theirs origin/$PULL_BRANCH` (and EVERY other consumer of
  # origin/$PULL_BRANCH below — is_modify_delete, restore_protected_fields, the
  # survival check, the merge/cherry-pick fallbacks) operates on a stale base: the
  # rebase reports "Current branch is up to date", integrates nothing, and the push
  # is rejected ("fetch first") for all 7 attempts while the `|| echo ::warning::`
  # call site swallows it — so the alert-ledger (or any state file) NEVER persists
  # from CI. An explicit ":refs/remotes/origin/X" destination ALWAYS updates the
  # tracking ref regardless of the configured refspec. Falls back to the bare form
  # if the explicit refspec is rejected (fail-open) — but NOT if it timed out (see
  # task #464 below): a fast rejection (bad refspec) is a different remote under a
  # different condition than a timeout, so retrying the bare form after a rejection
  # is still worth it.
  #
  # Task #464 ROOT-CAUSE FIX: the explicit-refspec fetch above and the bare-form
  # fallback were BOTH hitting the full GIT_NET_TIMEOUT_SEC=90 cap back-to-back
  # under high main-branch churn (measured: exact 180s gaps in 3 real CI runs,
  # 2026-07-25/26 — 'Update Shows', 'Audit Aggregator Review Gap', 'Process
  # Feedback Submissions'). The low-speed guard (http.lowSpeedLimit/Time, 45s)
  # never fired in these runs, which rules out a stalled/idle connection — a
  # genuinely stalled transfer aborts at 45s, well under the 90s hard cap. So the
  # fetch was actively transferring data the whole time and still didn't finish in
  # 90s: a real, not stalled, slow fetch. Retrying the SAME operation (same repo,
  # same remote, same network path, seconds later) under the SAME slow condition
  # has near-zero chance of finishing faster, so the fallback was burning a second
  # full 90s for nothing — the doubled-timeout that starved PUSH_DEADLINE_SEC (see
  # task #458 above) down to ~1.3 real retry cycles instead of several. Fix: only
  # fall back to the bare form when the explicit form failed FAST (e.g. refspec
  # rejected) — exit 124 from the `timeout` wrapper means it hit the wall, so skip
  # straight to the outer retry loop's backoff+next-iteration, which gets a FRESH
  # 90s budget instead of doubling down on a doomed retry. Per-fetch wall-clock is
  # now logged so a future incident is directly measurable, not inferred from gaps.
  # Task #466 ROOT-CAUSE FIX: depth-bound the fetch when the checkout is SHALLOW.
  # Task #464 read the identical ~90s walls as "a real but slow transfer" and
  # only stopped the SECOND one. The measurement it inferred rather than took
  # shows something worse: it is not slow, it is unbounded. ~100 of the 129
  # workflows that push through this helper run on an actions/checkout with the
  # DEFAULT `fetch-depth: 1` — a shallow clone holding ONE commit (only 26 set
  # fetch-depth: 0). A `git fetch` that carries no depth bound asks upload-pack
  # for the ref's history with no cut-off, and from a shallow client the server
  # answers with the ENTIRE repository: 165k+ commits, ~2.1 GB. Measured
  # 2026-07-26 from depth-1 clones 30 min behind live main, all four identical
  # except the flags:
  #     bare      `git fetch origin main`                        300s rc=124 (>1.4 GB pulled, still going)
  #     explicit  `+refs/heads/main:refs/remotes/origin/main`     300s rc=124
  #     explicit + --depth=1                                        8s rc=0
  # So the explicit-destination refspec was NEVER the variable — the incident
  # report's central hypothesis (task #466's title) is refuted. Bare and
  # explicit fail identically; the missing depth bound is the whole story. That
  # is also why run 30191044729 hit the SAME ~90-91s wall on all 7 attempts with
  # essentially zero variance: a fixed structural cost, not jitter. And why the
  # low-speed guard never fired — the transfer really was moving data the whole
  # time, just ~2.1 GB of it.
  #
  # WHY NOT JUST --depth=1 (the 8s winner above): it is fast and WRONG. It makes
  # the fetched tip a parentless shallow root, so our base commit stops being an
  # ancestor of origin/$PULL_BRANCH and every consumer below (rebase -X theirs,
  # the merge fallback, is_modify_delete, the survival check) operates on an
  # unrelated history — `git rebase` would replay the shallow root's whole-tree
  # snapshot as if it were our change, reverting whatever else landed on main.
  # A fast fetch that loses ancestry is worse than a slow one, so the decision
  # helper deliberately does NOT emit --depth=1. See scripts/lib/shallow-fetch-
  # args.js (unit-tested, §15) for the full rationale; it emits --shallow-since
  # anchored 30 min BEFORE our own boundary commit, which bounds the transfer to
  # the churn window we actually need AND keeps the boundary commit inside it,
  # so ancestry survives. Self-tuning: a job pushing 3 min after checkout pulls
  # 3 min of history; one pushing an hour later pulls an hour.
  #
  # Complete (fetch-depth: 0) checkouts get NO extra flags — bounding them would
  # TRUNCATE a full clone into a shallow one and throw away history the job may
  # still need.
  # Task #1489 ROOT-CAUSE FIX: the block below (shallow-since bounding) was
  # designed for CI's DISPOSABLE actions/checkout — one shallow clone per job,
  # thrown away after. push-with-retry.sh is also called directly (not just
  # from workflows) by ~20 local scripts against the PERSISTENT shared
  # checkout, which all worktrees of this repo share one .git object DB with.
  # If that shared checkout is ever shallow, this block used to just keep
  # re-bounding it with --shallow-since forever — never restoring full
  # history — so `git merge-base --is-ancestor` (this script's own verify
  # step, and scripts/merge-worktree-to-main.sh) would silently report
  # "not landed" for commits that are genuinely on main once the graph got
  # truncated past them. Outside CI, try ONE unshallow before falling back to
  # the same bounded logic CI uses — never leave the shared checkout shallow
  # if a full fetch can fix it, but never go unbounded if it can't (that is
  # exactly the >2GB/rc=124 failure task #466 fixed in the first place).
  # PUSH_SKIP_UNSHALLOW=1 is an incident escape hatch (ship-check finding,
  # task #1489): GIT_NET_TIMEOUT_SEC bounds the unshallow attempt's DURATION,
  # not the amount of history it tries to transfer, so on a badly-drifted
  # checkout it can burn a full 90s doing nothing useful on every retry. Set
  # this to skip straight to the bounded fallback below without editing the
  # script mid-incident.
  # Capture the shallow boundary BEFORE the unshallow attempt below can touch
  # it — task #1723: 'git fetch --unshallow' can return rc=0 and flip
  # `git rev-parse --is-shallow-repository` to false even when it did NOT
  # actually restore ancestry to the remote's current tip (observed: origin
  # force-rewritten to unrelated history — the unshallow negotiation completes
  # trivially since the server has nothing to send for a boundary commit that
  # no longer exists on its side, silently clearing our local shallow marker
  # without connecting our history to the new tip). This used to be captured
  # AFTER the unshallow attempt (gated on is-shallow-repository still being
  # true at that point), which meant a lying unshallow made `_shallow_base_sha`
  # never get set at all — silently disabling the task #466 ancestry-escalation
  # abort below for exactly the case it exists to catch. Capturing here, before
  # the attempt runs, means that check still fires on the ORIGINAL boundary
  # even when the later unshallow lies about having fixed things.
  #
  # Computed ONCE for the whole run, not per iteration. This sits inside the
  # retry loop and each successful bounded fetch DEEPENS the repo, so the
  # boundary moves further back in time every pass. Recomputing would subtract
  # another SHALLOW_SINCE_SLACK_SEC from an already-older boundary each time —
  # the window would creep wider (and the fetch slower) with every retry, for
  # no benefit: the original boundary is the commit our outgoing work is built
  # on, and any later boundary is older, so the first window already covers
  # what ancestry needs. Memoising also keeps the decision deterministic across
  # a run, which is what the ancestry assert below reasons about.
  #
  # `|| true` on the rev-list is load-bearing under `set -euo pipefail`: with
  # pipefail a failing `git rev-list` (unborn HEAD) makes the whole pipeline —
  # and therefore this assignment — non-zero, and `set -e` would abort the
  # entire push mid-retry. Falling through with an empty value is correct: the
  # helper then returns the bounded --depth fallback.
  if [ -z "${_shallow_base_sha:-}" ] && [ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = "true" ]; then
    _shallow_base_sha=$(git rev-list HEAD 2>/dev/null | tail -1 || true)
    _shallow_base_epoch=$(git log -1 --format=%ct "${_shallow_base_sha:-HEAD}" 2>/dev/null || echo "")
  fi

  if [ -z "${GITHUB_ACTIONS:-}" ] && [ -z "${_unshallow_attempted:-}" ] \
     && [ "${PUSH_SKIP_UNSHALLOW:-}" != "1" ] \
     && [ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = "true" ]; then
    _unshallow_attempted=1
    echo "  ::warning::local checkout is SHALLOW outside CI — this should never happen on the persistent shared checkout. Attempting 'git fetch --unshallow' once to restore full history (task #1489); if this recurs, something is shallow-fetching the shared checkout directly."
    git_fetch --unshallow origin 2>/dev/null || true
    if [ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = "true" ]; then
      echo "  ::warning::unshallow did not restore full history (network issue or huge history) — falling back to the same bounded fetch CI uses so this push is never unbounded (task #1489). The shared checkout will STAY shallow until something runs 'git fetch --unshallow origin' successfully — ancestry checks against it are unreliable until then."
    fi
  fi

  FETCH_DEPTH_ARGS=()
  if [ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = "true" ]; then
    if [ "${_shallow_bound_escalated:-0}" = "1" ] && [ "${PUSH_SKIP_SHALLOW_ESCALATION:-}" != "1" ]; then
      # Task #1849: a PRIOR iteration's shallow-bounded fetch already failed
      # FAST (rejected outright — rc != 124, not a timeout) using this exact
      # memoized bound (_shallow_base_epoch is captured ONCE for the whole
      # run, see above and its "Computed ONCE" comment below) — reusing the
      # identical bound here would just repeat the identical rejection on
      # every remaining retry, which is exactly the incident this fixes
      # (data-health-check.yml run 32399332590: 25/25 identical rc=128
      # failures, main never pushed). Skip the node computation entirely and
      # widen with a single fixed --deepen instead: 2000, matching the
      # value the existing ancestry-escalation block below already uses for
      # its own "epoch unusable" widen case, not a bespoke number — one
      # rung, not a ladder (ship-check adversarial finding, task #1849: a
      # multi-level ladder guesses at how much wider is "enough" with zero
      # evidence a wider bound helps if 2000 doesn't — if the real rejection
      # cause isn't about window size at all, no amount of further widening
      # would fix it either). Not restarting at 200: the bare-form fallback
      # below already tries --deepen=200 once before this branch is ever
      # reached, so resetting to 200 here would just replay that already-
      # failed value (second-opinion review finding, task #1849). --deepen
      # never SHORTENS existing history (see shallow-fetch-args.js's
      # DEFAULT_FALLBACK_DEPTH comment), so it's safe to reissue verbatim on
      # later iterations too — once escalated we stay escalated for the rest
      # of this run, same as _shallow_base_sha/_shallow_base_epoch's own
      # memoization above. PUSH_SKIP_SHALLOW_ESCALATION=1 is an incident
      # escape hatch back to the pre-#1849 behavior, matching this file's
      # existing PUSH_SKIP_UNSHALLOW/PUSH_SKIP_CONFLICT_CHECK pattern.
      FETCH_DEPTH_ARGS=(--deepen=2000)
      echo "  fetch: SHALLOW checkout ($(git rev-list --count HEAD 2>/dev/null || echo '?') local commit(s)) — prior bound was REJECTED outright (not a timeout); escalating to ${FETCH_DEPTH_ARGS[*]:-} instead of repeating the identical failing bound (task #1849)"
    else
      # Oldest LOCAL commit = the shallow boundary (cheap: a shallow repo holds
      # only a handful of commits). This is the commit that must remain an
      # ancestor of the fetched tip. _shallow_base_sha/_shallow_base_epoch are
      # captured above, before the unshallow attempt — reused here, not
      # recomputed (still memoized the same way if this repo was never touched
      # by that block, e.g. inside GITHUB_ACTIONS).
      if command -v node >/dev/null 2>&1 && [ -f "$SCRIPT_DIR/shallow-fetch-args.js" ]; then
        # None of the emitted args can contain whitespace (asserted in the test),
        # so unquoted word-splitting into the array is safe here.
        # shellcheck disable=SC2207
        FETCH_DEPTH_ARGS=($(node "$SCRIPT_DIR/shallow-fetch-args.js" \
          --is-shallow=true \
          --oldest-epoch="${_shallow_base_epoch:-}" \
          --slack-sec="${SHALLOW_SINCE_SLACK_SEC:-1800}" 2>/dev/null || true))
      fi
      # Fail CLOSED, not open: if node is missing or the helper crashed, an empty
      # array would silently restore the unbounded fetch this block exists to
      # prevent. A fixed depth is still bounded (and the ancestry check below
      # escalates if that depth doesn't reach our base).
      if [ ${#FETCH_DEPTH_ARGS[@]} -eq 0 ]; then
        FETCH_DEPTH_ARGS=(--deepen=200)
      fi
      echo "  fetch: SHALLOW checkout ($(git rev-list --count HEAD 2>/dev/null || echo '?') local commit(s)) — bounding with ${FETCH_DEPTH_ARGS[*]:-} (task #466)"
    fi
  fi
  # NOTE on the ${arr[@]+"${arr[@]}"} expansions below: bash 3.2 (stock
  # /usr/bin/bash on macOS) treats "${arr[@]}" on an EMPTY array as an unbound
  # variable under `set -u`, which would abort the script on every non-shallow
  # checkout. Same guard scripts/hooks/pre-push uses for PUSH_SPECS.
  fetch_ok=false
  fetch_start=$SECONDS
  if _fetch_with_captured_stderr ${FETCH_DEPTH_ARGS[@]+"${FETCH_DEPTH_ARGS[@]}"} origin "+refs/heads/$PULL_BRANCH:refs/remotes/origin/$PULL_BRANCH"; then
    fetch_ok=true
    echo "  fetch(explicit-refspec) OK in $((SECONDS - fetch_start))s"
  else
    explicit_fetch_rc=$?
    # Two more shapes of "too slow", not "refused": `timeout -k` had to SIGKILL
    # (137), or git's own low-speed abort ended a stall (rc 128 after
    # GIT_LOW_SPEED_TIME). Read as a refusal, a stall would buy a second full
    # fetch now and the wide --deepen=2000 for the rest of the run (BRO-9632).
    # Elapsed time alone is not proof: a refusal that merely arrived late still
    # needs the bare form and the wider bound, so git's own text must say so.
    if [ "$explicit_fetch_rc" -eq 137 ] \
       || { [ "$_FETCH_STALLED" = "true" ] && [ $((SECONDS - fetch_start)) -ge "$GIT_LOW_SPEED_TIME" ] 2>/dev/null; }; then
      explicit_fetch_rc=124
    fi
    echo "  fetch(explicit-refspec) FAILED in $((SECONDS - fetch_start))s (rc=$explicit_fetch_rc)"
    if [ "$explicit_fetch_rc" -eq 124 ]; then
      echo "  Skipping bare-form fallback fetch: explicit form timed out (rc=124) — retrying the identical fetch under the same slow network condition would likely also burn the full ${_LAST_NET_TIMEOUT}s for nothing (task #464). Backing off to next retry attempt instead."
      case "$_FETCH_TIMEOUT_SEC" in
        ''|*[!0-9]*) ;;
        *)
          if [ "$_FETCH_TIMEOUT_SEC" -lt "$PUSH_FETCH_TIMEOUT_ESCALATED_SEC" ]; then
            echo "  fetch cap raised ${_FETCH_TIMEOUT_SEC}s -> ${PUSH_FETCH_TIMEOUT_ESCALATED_SEC}s for the remaining attempts (BRO-9632)"
            _FETCH_TIMEOUT_SEC="$PUSH_FETCH_TIMEOUT_ESCALATED_SEC"
          fi
          ;;
      esac
    else
      # The explicit form failed FAST (not a timeout). When we passed a shallow
      # bound, the BOUND may be exactly what the remote rejected — e.g. git
      # answers `fatal: no commits selected for shallow requests` (rc≠124) if
      # committer-clock skew puts the since-window past every remote commit.
      # Re-issuing the identical flag on the bare form would fail identically,
      # so degrade to the fixed depth instead. Still bounded — never unbounded,
      # which is the whole point of this block (ship-check finding).
      _fallback_depth_args=()
      if [ ${#FETCH_DEPTH_ARGS[@]} -gt 0 ]; then
        if [ "${_shallow_bound_escalated:-0}" = "1" ]; then
          # Already escalated to --deepen=2000 above (task #1849) — reissue
          # that same wider bound on the bare form instead of regressing to
          # --deepen=200, which already failed once before escalation.
          _fallback_depth_args=(${FETCH_DEPTH_ARGS[@]+"${FETCH_DEPTH_ARGS[@]}"})
          echo "  Bare-form fallback reuses the escalated bound ${_fallback_depth_args[*]:-} (not regressing to --deepen=200, which already failed — task #1849)"
        else
          _fallback_depth_args=(--deepen=200)
          echo "  Bare-form fallback degrades the bound ${FETCH_DEPTH_ARGS[*]:-} → --deepen=200 (the bound itself may be what was rejected)"
        fi
      fi
      fetch_start=$SECONDS
      if _fetch_with_captured_stderr ${_fallback_depth_args[@]+"${_fallback_depth_args[@]}"} origin "$PULL_BRANCH"; then
        fetch_ok=true
        echo "  fetch(bare-form fallback) OK in $((SECONDS - fetch_start))s"
      else
        echo "  fetch(bare-form fallback) FAILED in $((SECONDS - fetch_start))s (rc=$?)"
      fi
    fi
  fi

  # Task #1849: both fetch attempts above were shallow-bounded and both
  # failed FAST (not a 124 timeout — a timeout means "still too slow", not
  # "bound rejected", and already gets fresh network budget next iteration
  # via the ordinary retry/backoff path, no escalation needed). A repeat of
  # this exact iteration next time would recompute the identical memoized
  # bound and fail identically forever (the incident this whole block
  # exists to fix) — escalate so the NEXT iteration's FETCH_DEPTH_ARGS
  # computation above takes the widening branch instead.
  if [ "$fetch_ok" != "true" ] && [ ${#FETCH_DEPTH_ARGS[@]} -gt 0 ] && [ "${explicit_fetch_rc:-0}" -ne 124 ] \
     && [ "${_shallow_bound_escalated:-0}" != "1" ]; then
    _shallow_bound_escalated=1
    echo "  ::warning::push-with-retry: shallow-bounded fetch failed fast (rc=${explicit_fetch_rc:-?}, not a timeout) — the bound itself was likely rejected, not just slow. Escalating to --deepen=2000 for the next retry instead of repeating this identical bound (task #1849)."
  fi

  # Ancestry escalation (task #466). A depth-bounded fetch is only correct if it
  # reached back far enough to keep our boundary commit an ancestor of the new
  # tip; otherwise every resolution path below sees an unrelated history and the
  # no-op guard further down aborts the whole push. --shallow-since anchored
  # before the boundary should always satisfy this (its window contains the
  # boundary by construction), so reaching here means either the --deepen=200
  # fallback ran and 200 commits didn't span the gap (this repo lands ~150
  # commits/hour, so ~80 min of headroom), or a committer-date skew pushed an
  # intermediate commit outside the window. Widen to a full day — still ~1% of
  # the 165k-commit history, and still bounded by the per-op timeout. One
  # escalation only: if it
  # still fails we treat the whole fetch as FAILED rather than spiralling.
  #
  # That last part is load-bearing, not tidiness (ship-check P0): if this block
  # merely warned and fell through, `fetch_ok` would still be true, so
  # FETCHED_REMOTE_SHA below would be read from a STALE FETCH_HEAD and the
  # update-ref would force refs/remotes/origin/$PULL_BRANCH onto a tip our base
  # is provably NOT an ancestor of — then `rebase -X theirs origin/$PULL_BRANCH`
  # replays against unrelated history. That is exactly the --depth=1 disaster
  # this design rejects. Setting fetch_ok=false routes us down the existing,
  # already-safe "fetch failed" path: no tracking-ref write, no no-op guard,
  # just backoff and retry with a fresh budget.
  #
  # Gated on `_shallow_base_sha` alone (task #1723) — NOT also on
  # `${#FETCH_DEPTH_ARGS[@]} -gt 0`. FETCH_DEPTH_ARGS reflects whether the fetch
  # ABOVE was depth-bounded, which depends on `is-shallow-repository` AFTER the
  # task #1489 unshallow attempt; that flag can go false even when the
  # unshallow did not actually connect our history to the new tip (see the
  # capture comment above). `_shallow_base_sha` is set once, before that
  # attempt, from whether the checkout WAS shallow at entry — the correct
  # invariant for "does this run need an ancestry safety check at all".
  if [ "$fetch_ok" = "true" ] && [ -n "${_shallow_base_sha:-}" ]; then
    if ! git merge-base --is-ancestor "$_shallow_base_sha" FETCH_HEAD 2>/dev/null; then
      # Pick a widening that is actually REACHABLE on both paths. Gating this on
      # a non-empty epoch (as the first cut did) made it dead code precisely
      # when it mattered: the --depth fallback is chosen BECAUSE the epoch was
      # unusable, so the epoch-only escalation could never run for it
      # (ship-check P0). --deepen is relative, so it works with no date at all.
      if [ -n "${_shallow_base_epoch:-}" ]; then
        _widen_args=(--shallow-since="@$((_shallow_base_epoch - 86400))")
      else
        _widen_args=(--deepen=2000)
      fi
      # "fetch could not restore ancestry" not "depth-bounded fetch" (task
      # #1723): this branch also fires after a post-unshallow fetch that was
      # NOT depth-bounded (FETCH_DEPTH_ARGS may be empty here) — the invariant
      # being checked is the shallow checkout's ORIGINAL boundary, not whether
      # the fetch that just ran happened to carry a --depth/--shallow-since flag.
      echo "  ::warning::shallow checkout's original boundary $_shallow_base_sha is NOT an ancestor of the fetched tip — widening with ${_widen_args[*]:-} and refetching (task #466)"
      fetch_start=$SECONDS
      if git_fetch ${_widen_args[@]+"${_widen_args[@]}"} \
           origin "+refs/heads/$PULL_BRANCH:refs/remotes/origin/$PULL_BRANCH" 2>/dev/null; then
        echo "  fetch(widened ${_widen_args[*]:-}) OK in $((SECONDS - fetch_start))s"
      else
        echo "  fetch(widened ${_widen_args[*]:-}) FAILED in $((SECONDS - fetch_start))s"
      fi
      # Re-assert on the (possibly refreshed) FETCH_HEAD. Note a widened fetch
      # that FAILS leaves the previous successful FETCH_HEAD in place, so this
      # re-check — not the fetch's exit status — is what decides.
      if ! git merge-base --is-ancestor "$_shallow_base_sha" FETCH_HEAD 2>/dev/null; then
        # ABORT — do not fall through, and do not merely retry.
        #
        # First cut set fetch_ok=false here, assuming that was enough to keep
        # the resolution paths away from unrelated history. Fault injection
        # (forcing the ancestry-breaking --depth=1 bound) proved it is NOT: the
        # explicit-destination refspec writes refs/remotes/origin/$PULL_BRANCH
        # as part of the fetch itself, so the tracking ref is ALREADY poisoned
        # before this check runs. fetch_ok only gates our own update-ref and the
        # no-op guard; `git rebase -X theirs origin/$PULL_BRANCH` below reads the
        # tracking ref directly and happily replayed the shallow-root snapshot
        # (observed: 2 commits ahead instead of 1). Backing off and retrying is
        # no better — the next iteration re-poisons the same ref.
        #
        # There is no safe local recovery: we cannot know a good tip, and every
        # onward path either corrupts main or burns the retry budget to reach
        # the same failure. So take the same exit the no-op guard takes — loud,
        # logged, non-zero — and leave main untouched. `if: always()` steps and
        # the failure telemetry still run.
        record_push_failure "shallow-ancestry-unrecoverable" "$i"
        echo "::error::push-with-retry: fetch could not restore ancestry to the shallow checkout's original boundary — base $_shallow_base_sha is still NOT an ancestor of the fetched tip after widening with ${_widen_args[*]:-}. refs/remotes/origin/$PULL_BRANCH now points at a tip with unrelated history, so rebase/merge would replay this shallow checkout's whole-tree snapshot over whatever else landed on $PULL_BRANCH. Aborting instead (task #466). Re-run the job; if this repeats, the checkout needs fetch-depth: 0. Logged to data/audit/push-retry-failures.jsonl."
        restore_head_if_moved "shallow-ancestry-unrecoverable"
        exit 1
      fi
    fi
  fi
  # Authoritative remote tip for the post-resolution progress assertion below.
  # ONLY capture it when THIS iteration's fetch succeeded — otherwise FETCH_HEAD may
  # be a leftover from a prior iteration (ship-check #394 Codex finding), which could
  # make the guard reason about the wrong commit (false abort, or missed no-op) on a
  # transient network failure. Leaving it empty skips the guard so the loop simply
  # backs off and retries — the correct behaviour for a failed fetch. Prefer
  # FETCH_HEAD (always written by a successful fetch) over the tracking ref.
  FETCHED_REMOTE_SHA=""
  if [ "$fetch_ok" = "true" ]; then
    FETCHED_REMOTE_SHA=$(git rev-parse --verify --quiet FETCH_HEAD 2>/dev/null \
      || git rev-parse --verify --quiet "origin/$PULL_BRANCH" 2>/dev/null || echo "")
    # Belt-and-suspenders (ship-check #394 Codex residual): if the explicit-dest
    # fetch above was rejected and only the bare fallback ran, refs/remotes/origin/
    # $PULL_BRANCH may still be stale even though FETCH_HEAD is fresh — and the
    # resolution paths below all rebase/merge/reset against origin/$PULL_BRANCH.
    # Force the tracking ref onto the authoritative fetched tip so every path gets a
    # fresh base (not just a loud no-op abort). Local, fail-open.
    if [ -n "$FETCHED_REMOTE_SHA" ]; then
      git update-ref "refs/remotes/origin/$PULL_BRANCH" "$FETCHED_REMOTE_SHA" 2>/dev/null || true
      refine_entry_base
    fi
  fi

  # BRO-2800: mid-iteration deadline check #2, after the fetch phase (explicit,
  # bare-fallback and widen fetches) and before any rebase/merge — still
  # nothing resolved in this iteration, so breaking abandons nothing.
  if [ "$SECONDS" -ge "$PUSH_DEADLINE_SEC" ]; then
    echo "::warning::push-with-retry: overall deadline ${PUSH_DEADLINE_SEC}s exceeded during attempt $i (after fetch, before rebase); giving up to avoid hanging the job"
    _LOCAL_ATTEMPTS_MADE="$i"
    _ABORT_QUALIFIER="deadline"
    break
  fi

  # Capture pre-rebase HEAD so the post-rebase survival check (Sprint 5)
  # can diff against the commit we expect to preserve. Guards against
  # -X theirs auto-resolution silently discarding local additions.
  PRE_REBASE_SHA=$(git rev-parse HEAD)
  # BRO-10321: an earlier rejected push may already have adopted remote keys.
  # Compare the next reconciliation with this attempt's fork point, or an
  # adopted value looks like our edit and can undo a later remote purge.
  # Keep SCRIPT_ENTRY_BASE unchanged for survival checks and the API fallback,
  # which still compare against the original run. Empty means no proven base.
  RECONCILE_BASE=$(git merge-base "$PRE_REBASE_SHA" "origin/$PULL_BRANCH" 2>/dev/null || true)

  # Attempt 1: rebase with theirs strategy (= keep our commits' content)
  # In rebase context: "theirs" = our commits being replayed
  # history_changed: tracks whether ANY conflict-resolution path produced a
  # new HEAD this iteration. The post-rebase survival check fires on every
  # path that changed history, not just the happy rebase path — merge -X ours
  # and reset+cherry-pick are MORE likely to silently drop files than the
  # rebase path.
  #
  # Task #1793 fix: history_changed is NOT set inside the branches below —
  # `git rebase -X theirs` exits 0 both on a real rebase AND on a genuine
  # NO-OP (local HEAD already a descendant of origin's tip, nothing to
  # replay), and the two are indistinguishable from that exit code alone. A
  # no-op wrongly flagged as "history changed" flips HEAD_TRUSTED_CLEAN false
  # (line ~1402 below) with nothing to justify distrusting HEAD, which can
  # make sync_restore_base_head() refuse to adopt a legitimately-preserved
  # concurrent commit (BRO-259/#769 class) at any of its 3 gated call sites,
  # including the Git Data API fallback's pre-diff reset. Instead,
  # history_changed is computed ONCE below, after this whole if/elif chain,
  # by comparing HEAD to PRE_REBASE_SHA — correct by construction for all 4
  # branches (rebase-clean, rebase-resolved, merge variants, reset+cherry-
  # pick) without requiring each branch to reason about whether IT can ever
  # be a no-op. The other 3 branches always create a new commit by
  # construction, so this is behavior-preserving for them.
  rebase_ok=false
  history_changed=false
  # RESOLUTION_PATH records which strategy produced the new HEAD, so the
  # survival-check failure log pinpoints the exact path that dropped a file
  # (rebase-clean vs rebase-resolved vs merge vs cherry-pick). Diagnostics only.
  RESOLUTION_PATH=none
  # BRO-3899: skip rebase entirely (not even attempted — deliberately NOT
  # folded into the _REBASE_REFUSAL_REASON branch below, which is reset only
  # INSIDE _rebase_with_captured_stderr and would otherwise read as a STALE
  # reason from an earlier iteration's real refusal) when our outgoing range
  # contains a merge commit a plain rebase would silently drop. Falls
  # through to the merge fallback just below instead, which merges origin
  # INTO current HEAD (keeping HEAD as first parent), correctly preserving
  # the merge commit's ancestry by construction.
  if _range_has_merge_commit "$PRE_REBASE_SHA"; then
    echo "  Skipping rebase: outgoing range contains a merge commit that a plain \`git rebase\` (no --rebase-merges) would silently drop from history (BRO-3899). Going straight to the merge fallback, which preserves it via first-parent ancestry."
  elif _rebase_with_promisor_retry; then
    rebase_ok=true
    RESOLUTION_PATH="rebase-clean(-X theirs)"
    restore_protected_fields
    reconcile_merged_json
  elif [ -n "$_REBASE_REFUSAL_REASON" ]; then
    # BRO-3662: the rebase never started, so there is nothing to auto-resolve
    # and nothing to --abort. Say so LOUDLY with the real git error and the
    # dirty paths — the caller left a tracked file modified and unstaged, and
    # that is a bug in the CALLER's staging, not a conflict here. Falls through
    # to the same merge fallback as before: behaviour is unchanged, only the
    # diagnosis and the skipped no-op loop differ.
    # Deliberately does NOT set RESOLUTION_PATH: that variable means "the
    # strategy that produced the new HEAD", and this path produced none. The
    # merge fallback below sets it if it succeeds.
    echo "::warning::push-with-retry: rebase REFUSED before it started (NOT a conflict): $_REBASE_REFUSAL_REASON"
    echo "  dirty tracked paths: $(git status --porcelain --untracked-files=no 2>/dev/null | head -20 | tr '\n' ' ')"
    echo "  Skipping conflict auto-resolution (zero conflicted files) and going straight to the merge fallback."
    # Belt-and-braces (ship-check finding): the classifier above only reaches
    # here once both state-dir lookups RESOLVED and showed no directory, so
    # there is provably no rebase to abort and this is a no-op today. Kept so
    # that a future edit which loosens the classifier cannot silently
    # reintroduce "skipped the abort a half-started rebase needed".
    git rebase --abort 2>/dev/null || true
  else
    echo "  Rebase had conflicts, attempting auto-resolution..."
    # Try up to 4 rounds of conflict resolution (one per conflicting commit)
    for _round in 1 2 3 4; do
      if resolve_conflicts rebase; then
        if GIT_EDITOR=true git -c "$(_keep_run_driver B)" rebase --continue 2>/dev/null; then
          rebase_ok=true
          RESOLUTION_PATH="rebase-resolved(${_round} round(s))"
          _drop_orphan_rebase_head || true
          echo "  Rebase completed after $_round round(s) of conflict resolution"
          restore_protected_fields
          reconcile_merged_json
          break
        fi
      else
        break  # No more conflicts to resolve but rebase still stuck
      fi
    done

    if [ "$rebase_ok" != "true" ]; then
      echo "  Rebase could not be completed, aborting..."
      git rebase --abort 2>/dev/null || true
    fi
  fi

  # Attempt 2: merge fallback (more robust for complex JSON conflicts)
  if [ "$rebase_ok" != "true" ]; then
    echo "  Trying merge fallback..."
    # -X ours in merge context = keep our branch's version
    if git -c "$(_keep_run_driver A)" merge "origin/$PULL_BRANCH" -X ours --no-edit 2>/dev/null; then
      echo "  Merge succeeded"
      RESOLUTION_PATH="merge(-X ours)"
      restore_protected_fields
      reconcile_merged_json
    elif resolve_conflicts merge && git commit --no-edit 2>/dev/null; then
      echo "  Merge succeeded after auto-resolving conflicts"
      RESOLUTION_PATH="merge-resolved"
      restore_protected_fields
      reconcile_merged_json
    else
      echo "  Merge also failed, aborting..."
      git merge --abort 2>/dev/null || true
      # Last resort: reset to remote, then cherry-pick our commit(s) on top.
      # This guarantees we end up ahead of remote with our changes applied.
      # BRO-3899 residual note: `git cherry-pick <range>` below has the same
      # merge-commit blind spot as rebase (it errors on a merge commit
      # without -m rather than silently dropping it, so this is a hard
      # failure here, not a silent loss) — low risk in practice since the
      # merge fallback just above runs first and should resolve almost every
      # case before reaching this branch. Not guarded separately; revisit if
      # this path is ever seen to fire on a merge-containing range.
      echo "  Trying reset + cherry-pick approach..."
      OUR_HEAD=$(git rev-parse HEAD 2>/dev/null || true)
      if [ -n "$OUR_HEAD" ]; then
        # Range-replay EVERY outgoing commit, not just the tip (task #543
        # root cause, 2026-07-26). `git cherry-pick "$OUR_HEAD"` replays only
        # that ONE commit's diff; `git reset --hard origin/$PULL_BRANCH` just
        # above throws away the ENTIRE local branch first. With 2+ outgoing
        # commits this silently dropped every commit except the last —
        # "success" was reported, the push landed, and the earlier commit(s)
        # were gone from main with no error anywhere. Computed BEFORE the
        # reset (which only moves the local branch ref, not origin/$PULL_
        # BRANCH) so it reflects what OUR_HEAD was actually built on.
        MERGE_BASE=$(git merge-base "$OUR_HEAD" "origin/$PULL_BRANCH" 2>/dev/null || true)
        git reset --hard "origin/$PULL_BRANCH" 2>/dev/null || true
        if [ -n "$MERGE_BASE" ] && git -c "$(_keep_run_driver B)" cherry-pick "${MERGE_BASE}..${OUR_HEAD}" --strategy-option=theirs 2>/dev/null; then
          echo "  Cherry-pick succeeded (our changes on top of remote)"
          RESOLUTION_PATH="reset+cherry-pick(-X theirs)"
          restore_protected_fields
          reconcile_merged_json
        else
          git cherry-pick --abort 2>/dev/null || true
          # Restore must be LOUD (task #543): the old `|| true` here silently
          # swallowed a failed restore, leaving main stuck at the remote tip
          # with every outgoing commit missing — and nothing to report it. A
          # later retry iteration could then trivially "succeed" pushing that
          # commit-less state, so this must fail the WHOLE run, not just fall
          # through to another attempt.
          if git reset --hard "$OUR_HEAD" 2>/dev/null && [ "$(git rev-parse HEAD 2>/dev/null)" = "$OUR_HEAD" ]; then
            echo "  All conflict resolution strategies failed for this attempt"
          else
            echo "::error::push-with-retry: reset+cherry-pick fallback failed AND could not restore HEAD to $OUR_HEAD — local main may be stranded at the remote tip with outgoing commit(s) missing. Recover manually with: git reset --hard $OUR_HEAD"
            restore_head_if_moved "reset-cherry-pick-restore-failed"
            exit 1
          fi
        fi
      fi
    fi
  fi

  # Task #1793: history_changed is the ONE computed signal for whether this
  # iteration's resolution attempt actually moved HEAD — checked here, once,
  # after every branch above has had its chance to run (and after
  # restore_protected_fields/reconcile_merged_json, which can also amend
  # HEAD). A rebase/merge/cherry-pick that reports success but leaves HEAD
  # unchanged (the rebase-clean no-op case) correctly reads as "nothing
  # changed" instead of wrongly distrusting a HEAD nothing actually touched.
  if [ "$(git rev-parse HEAD 2>/dev/null)" != "$PRE_REBASE_SHA" ]; then
    history_changed=true
  fi

  # BRO-259: this iteration's resolution may have moved HEAD to output that
  # hasn't been push-verified yet (most notably a merge commit, which stays
  # a graph descendant of RESTORE_BASE_HEAD and would otherwise look
  # indistinguishable from a clean foreign append to sync_restore_base_head's
  # plain ancestor check). Mark it untrusted until a deliberate reset (above)
  # or a verified successful push proves it good.
  [ "$history_changed" = "true" ] && HEAD_TRUSTED_CLEAN=false

  # Post-resolution survival check (Sprint 5 + Sprint 2.7 ship-check fix).
  # Fires on ANY path that changed history this iteration (rebase, merge
  # -X ours, reset+cherry-pick). The merge -X ours and cherry-pick paths
  # are MORE dangerous than rebase: they routinely drop local additions
  # when the strategy keeps the remote side of a conflict.
  if [ "$history_changed" = "true" ] && [ -n "${PRE_REBASE_SHA:-}" ] && [ -f "$SCRIPT_DIR/../check-post-rebase-survival.js" ]; then
    # check-post-rebase-survival requires beforeSha~1 to be an ancestor of
    # HEAD. Reset+cherry-pick may have broken that invariant — verify first.
    if git merge-base --is-ancestor "${PRE_REBASE_SHA}~1" HEAD 2>/dev/null; then
      if ! node "$SCRIPT_DIR/../check-post-rebase-survival.js" --before-sha="$PRE_REBASE_SHA" --remote-ref="origin/$PULL_BRANCH"; then
        echo "::error::Post-rebase survival check failed (resolution path: ${RESOLUTION_PATH:-unknown}) — aborting push to avoid shipping a corrupt state"
        echo "::error::See per-file diagnosis above: PRESENT-ON-REMOTE/RENAMED = likely legitimate concurrent change; ABSENT-EVERYWHERE = genuine loss."
        restore_head_if_moved "post-rebase-survival-check-failed"
        exit 1
      fi
    else
      echo "::warning::PRE_REBASE_SHA~1 is no longer an ancestor of HEAD (reset+cherry-pick likely ran); survival check skipped"
    fi
  fi

  # CROSS-SHOW OWNERSHIP GATE (2026-07-12, Notion 39b637c5-416f-8134): after a
  # resolution path brought remote history in, the tree finally reflects any
  # manual cross-show move that landed after this run checked out. Files our
  # commits ADD whose URL is live under another show are stale-checkout-race
  # re-creations (the tender poller incident pushed through THIS helper, not
  # the push-review-texts action) — git-rm + commit them before the next push
  # attempt. Review-texts repo only; fail-open (a validator crash must never
  # block a data push).
  if [ "$history_changed" = "true" ] && [ -f "$SCRIPT_DIR/../validate-added-review-ownership.js" ]; then
    _remote_url=$(git remote get-url origin 2>/dev/null || true)
    case "$_remote_url" in
      *broadway-review-texts*)
        node "$SCRIPT_DIR/../validate-added-review-ownership.js" --base="origin/$PULL_BRANCH" \
          || echo "::warning::validate-added-review-ownership crashed (non-blocking)"
        ;;
    esac
  fi

  # ── Post-resolution progress assertion (task #394) ───────────────────────────
  # The push at the top of this iteration was rejected because the remote advanced.
  # If a resolution path CLAIMED success (history_changed=true) yet our HEAD still
  # does NOT contain the fetched remote tip, the rebase/merge was a SILENT NO-OP —
  # it reported "up to date"/"Successfully rebased" but integrated nothing, so the
  # push below and every remaining retry can only be rejected again ("fetch first").
  # That is exactly how the alert-ledger commit failed on all 7 attempts and NEVER
  # persisted from CI (the router's cooldown/dedup state stayed dead). Abort LOUDLY
  # and record it instead of burning the rest of the retry budget on an impossible
  # push. When history_changed=false (a genuine unresolved conflict, or nothing to
  # integrate) we deliberately fall through to the normal backoff/retry — only the
  # "claimed success but did nothing" case is the abort signal. The decision lives
  # in scripts/lib/push-rebase-progress.js (unit-tested, §15). Fail-open if node/git
  # introspection is unavailable — the real fix is the explicit-destination fetch
  # above; this is defense-in-depth against any future stale-ref regression.
  if [ "$history_changed" = "true" ] && [ -n "${FETCHED_REMOTE_SHA:-}" ] \
       && command -v node >/dev/null 2>&1 && [ -f "$SCRIPT_DIR/push-rebase-progress.js" ]; then
    _remote_in_history=false
    git merge-base --is-ancestor "$FETCHED_REMOTE_SHA" HEAD 2>/dev/null && _remote_in_history=true
    # NOTE: the CLI prints NOOP and exits 3 on a no-op (exit code is the .test.mjs
    # contract). Use `|| true`, NOT `|| echo OK` — the latter APPENDS "OK" to the
    # captured "NOOP" (→ "NOOP\nOK") on the non-zero exit, so the guard would never
    # match and ship inert (ship-check #394 finding). `|| true` fails open: a node
    # crash yields "" (≠ NOOP), a real no-op yields exactly "NOOP".
    if [ "$(node "$SCRIPT_DIR/push-rebase-progress.js" --remote-in-history="$_remote_in_history" --history-changed="$history_changed" 2>/dev/null || true)" = "NOOP" ]; then
      record_push_failure "noop-rebase(${RESOLUTION_PATH:-unknown})" "$i"
      echo "::error::push-with-retry: rebase/merge was a NO-OP (resolution path: ${RESOLUTION_PATH:-unknown}) — the fetched remote tip ${FETCHED_REMOTE_SHA} is still NOT in HEAD's history, so every push attempt will be rejected with 'fetch first'. This is the task-#394 silent-forever failure (a stale refs/remotes/origin/$PULL_BRANCH under a SHA-pinned checkout refspec). Aborting instead of burning $MAX_RETRIES retries. Logged to data/audit/push-retry-failures.jsonl."
      restore_head_if_moved "noop-rebase(${RESOLUTION_PATH:-unknown})"
      exit 1
    fi
  fi

  # If this iteration rewrote history to be pushable, publish it NOW rather than
  # looping back to the top — the deadline guard there could otherwise break after
  # a successful resolution but before the now-pushable commit is ever pushed
  # (ship-check finding, task #183). Bounded by the same per-op timeout; a failure
  # just falls through to the normal backoff + next attempt.
  if [ "$history_changed" = "true" ]; then
    # BRO-2732: see the identical bare-assignment note at the pre-resolution push.
    push_start=$SECONDS
    if git_push_traced origin "$BRANCH"; then
      if verify_content_survived; then
        echo "Push succeeded after conflict resolution (attempt $i)"
        pushed=true
        break
      else
        echo "::error::push-with-retry: push after conflict resolution (path: ${RESOLUTION_PATH:-unknown}, attempt $i) reported success but our own commit's content is NOT what's on origin/$PULL_BRANCH afterward (task #619) — this iteration's resolution silently discarded it. Resetting local HEAD back to our original commit and retrying instead of reporting false success."
        record_push_failure "commit-dropped-post-push(${RESOLUTION_PATH:-unknown})" "$i"
        # BRO-259: resets to RESTORE_BASE_HEAD (the best known-good point as of
        # the last sync_restore_base_head() call, at loop-top or before the
        # pre-resolution push above), NOT the stale original SCRIPT_ENTRY_HEAD
        # — see the "Task #769 residual" this replaces at the pre-resolution
        # reset above. NOT re-syncing here: HEAD right now is THIS iteration's
        # own rebase/merge/cherry-pick result, not a clean append, so it isn't
        # safe to treat as adoptable (a rebase rewrites history — HEAD is
        # generally not even a descendant of RESTORE_BASE_HEAD any more). A
        # foreign commit landing during the few seconds this iteration's own
        # resolution took is a known, accepted residual (see
        # sync_restore_base_head()'s header). The discard stays LOUD instead of
        # silent — the SHAs stay recoverable via reflog.
        git log --oneline "$RESTORE_BASE_HEAD"..HEAD 2>/dev/null | sed 's/^/    discarding (recover via reflog if foreign): /' || true
        # BRO-259 (Codex finding): only mark HEAD trusted if the reset actually
        # landed — see the identical comment at the pre-resolution reset above.
        if git reset --hard "$RESTORE_BASE_HEAD" 2>/dev/null; then
          HEAD_TRUSTED_CLEAN=true
        fi
      fi
    else
      # task #1810: this branch used to be silent (bare `&&` short-circuit,
      # no else) — a 90s GIT_NET_TIMEOUT_SEC hang here printed NOTHING,
      # which is why update-show-status.yml's identical hang on this exact
      # push call went undiagnosed in CI logs for 4+ days.
      # BRO-2732: the message alone was still not diagnosable. In run
      # 33674821020's sibling 33678227543 ("Rebuild Reviews (Fast)"), attempt 3
      # fetched origin/main at 20:25:17Z and printed this line at 20:26:48Z —
      # 91s, i.e. exactly GIT_NET_TIMEOUT_SEC — while origin/main took ZERO
      # commits in that window (20:25:12Z, then 20:28:04Z). So it was a
      # transport hang, not the lost write race it looked like. The rc makes
      # that readable directly off the log instead of by timestamp archaeology.
      post_push_rc=$?
      echo "  Post-resolution push (attempt $i) FAILED in $((SECONDS - push_start))s — $(describe_push_rc "$post_push_rc")"
      abort_if_hook_rejected "$i"
      echo "  will retry after backoff"
    fi
  fi

  # Task #1792: auto-trigger the Git Data API fallback sooner than full
  # $MAX_RETRIES/deadline exhaustion, instead of burning the whole local
  # budget on a flow that's already lost $PUSH_API_FALLBACK_AFTER_ATTEMPTS
  # attempts in a row. Only reached on a failed-attempt path (never
  # short-circuits a successful push, which already `break`s above). Falls
  # through to the SAME fallback block below as ordinary exhaustion — this is
  # strictly an earlier entry point into existing logic, not new fallback
  # behavior.
  # BRO-3663: the trade above is only sound if the fallback can ACTUALLY run.
  # $_PUSH_API_FALLBACK_ELIGIBLE is repo/config-level (PUSH_API_FALLBACK_DISABLE,
  # repo identity, a resolvable SCRIPT_ENTRY_BASE, script present) — it says
  # nothing about which PATHS the outgoing diff touches, and the path
  # disqualifier only runs later, inside the fallback block. So a caller whose
  # diff touches an unregistered data/audit/ path broke out of this loop at
  # attempt $PUSH_API_FALLBACK_AFTER_ATTEMPTS, discovered the fallback was
  # disqualified, and hard-failed with its remaining local attempts unspent —
  # "Audit Aggregator Review Gap" run 34855239166 lost attempts 4 and 5 that way
  # while the underlying failures were transport HANGS, exactly what retries
  # exist to ride out. BRO-3071 registered 86 data/audit/ files as
  # apiFallbackSafe, but 360 remain unregistered, so the cliff is still live for
  # any caller staging one.
  #
  # Evaluated lazily and memoised: a push that succeeds on attempt 1 (the
  # overwhelming majority across ~130 call sites, several pushes per job) pays
  # nothing. Fails CLOSED — a node crash means "don't break early", which costs
  # only some extra local attempts that today are burned for nothing anyway.
  #
  # NOT identical to the fallback block's own check: this diffs our commits as
  # of loop entry, while that one diffs from RESTORE_BASE_HEAD, which
  # sync_restore_base_head() may have advanced to adopt a concurrent writer's
  # commit (deliberately — it rides along in the pushed diff). The two ranges are
  # therefore INDEPENDENT, not nested: an adopted commit can add paths this gate
  # never saw, and a later commit can revert one it did. So this gate NARROWS the
  # budget-loss hole rather than closing it — a run whose disqualifying path
  # arrives only via an adopted commit still breaks early and still forfeits its
  # remaining attempts. That residual case is acceptable because the direction of
  # error is safe: this verdict may only ever SUPPRESS a break. It can cost some
  # extra local attempts; it can never authorise a fallback, because the
  # authoritative check below still runs on the real pushed range and is the only
  # thing that can permit one.
  if [ "$_PUSH_API_FALLBACK_ELIGIBLE" = "true" ] && [ "$i" -ge "$PUSH_API_FALLBACK_AFTER_ATTEMPTS" ] \
       && [ -z "$_PUSH_API_EARLY_BREAK_OK" ]; then
    _early_break_rc=0
    api_fallback_paths_ok "$SCRIPT_ENTRY_BASE" "$SCRIPT_ENTRY_HEAD" || _early_break_rc=$?
    if [ "$_early_break_rc" = "0" ] && _range_has_merge_commit "$SCRIPT_ENTRY_HEAD"; then
      # BRO-3899: the post-loop fallback block disqualifies a merge commit in
      # range (push-via-git-api.sh would squash it to single-parent), so
      # breaking out early here would forfeit the remaining local attempts for
      # a fallback that cannot run — the same cliff BRO-3663 closed for paths.
      _PUSH_API_EARLY_BREAK_OK=false
      echo "::warning::push-with-retry: NOT breaking out early for the Git Data API fallback — our outgoing range contains a merge commit the fallback would squash into a single-parent commit (BRO-3899). Spending the remaining local attempts instead."
    elif [ "$_early_break_rc" = "0" ]; then
      _PUSH_API_EARLY_BREAK_OK=true
    else
      _PUSH_API_EARLY_BREAK_OK=false
      echo "::warning::push-with-retry: NOT breaking out early for the Git Data API fallback — our outgoing diff touches a path the fallback's own disqualifier rejects (rc=$_early_break_rc${_API_DISQUALIFY_DETAIL:+; $_API_DISQUALIFY_DETAIL}). Spending the remaining local attempts instead — breaking early would forfeit them for a fallback that cannot run (BRO-3663). Register the path in scripts/lib/core-data-merge-registry.js to make the fallback available here."
    fi
  fi
  if [ "$_PUSH_API_FALLBACK_ELIGIBLE" = "true" ] && [ "$_PUSH_API_EARLY_BREAK_OK" = "true" ] \
       && [ "$i" -ge "$PUSH_API_FALLBACK_AFTER_ATTEMPTS" ]; then
    echo "::warning::push-with-retry: $i failed local attempt(s) reached (PUSH_API_FALLBACK_AFTER_ATTEMPTS=$PUSH_API_FALLBACK_AFTER_ATTEMPTS) — breaking out of the local fetch+rebase+push loop early to try the Git Data API fallback instead of waiting for full exhaustion"
    # Unlike the deadline break above, THIS iteration's attempt ran and failed,
    # so the real completed count is i, not i-1. This is the more common of the
    # two early exits: PUSH_API_FALLBACK_AFTER_ATTEMPTS floors at 3 while the
    # default MAX_RETRIES is 7, so a fallback-eligible caller reaches it first.
    _LOCAL_ATTEMPTS_MADE="$i"
    _ABORT_QUALIFIER="early-fallback"
    break
  fi

  # Backoff before retry. Shaped fast-then-growing instead of the old flat
  # 10-44s: pushes against the busy public main almost always succeed within
  # 2-3 attempts (a single bot commit landed between our fetch and push, so a
  # quick re-fetch+push slips in), so the early attempts must be cheap. The old
  # flat jitter spent ~27s avg per attempt — with up to 7 attempts and several
  # push calls per job, that alone pushed jobs (update-show-status, fetch-
  # todaytix, commercial-weekly) past their timeouts mid-push (2026-06-25→28,
  # 5+ days of daily cancellations). Now: attempt 1 ≈5-9s … attempt 7 ≈17-21s,
  # cutting typical (2-3 attempt) sleep time ~65% while keeping random jitter to
  # avoid thundering-herd clustering and longer backoff on persistent contention.
  #
  # BRO-2974: only when a next attempt exists. The final iteration used to sleep
  # its ~17-21s here too, pure latency before the exhaustion path and the Git
  # Data API fallback even started (same bug class push-via-git-api.sh's TIMEOUT
  # branch fixed under BRO-2951).
  if [ "$i" -lt "$MAX_RETRIES" ]; then
    WAIT=$(( 3 + i * 2 + RANDOM % 5 ))
    if [ $(( SECONDS + WAIT )) -ge "$PUSH_DEADLINE_SEC" ]; then
      # BRO-2800: the loop-top deadline check would break right after this
      # sleep, so sleeping first is pure latency past the deadline. Break
      # here: skipping only the sleep started a new attempt with NO backoff
      # (the loop top still saw time left) that then ran its fetch/rebase/
      # push past the deadline (BRO-5261 retro-review). A last attempt that
      # might still have fit goes to the API fallback instead.
      echo "::warning::push-with-retry: overall deadline ${PUSH_DEADLINE_SEC}s exceeded by the ${WAIT}s backoff after attempt $i (it would end past the deadline); giving up to avoid hanging the job"
      _LOCAL_ATTEMPTS_MADE="$i"
      _ABORT_QUALIFIER="deadline"
      break
    else
      echo "  Waiting ${WAIT}s before retry..."
      sleep "$WAIT"
    fi
  else
    echo "  No local attempts remain (attempt $i of $MAX_RETRIES) — skipping backoff"
  fi
done
_PWR_IN_LOOP=0

# ── Git Data API fallback (task #707, generalizes the task #698 live fix) ───
# The local flow above (git fetch + rebase/merge replay + push) has a floor
# cost per attempt — a fetch, a rebase replay, a push. Under sustained high
# main-branch churn that floor cost can be comparable to or slower than
# origin's own advance interval, so the loop above can lose EVERY attempt
# regardless of MAX_RETRIES/PUSH_DEADLINE_SEC (task #698: 20/20 non-fast-
# forward losses across 2 runs). scripts/lib/push-via-git-api.sh never
# checks out a working tree or rebases — it builds a small set of git
# objects on top of whatever the remote tip currently is and attempts a
# compare-and-swap ref update, so a lost race costs a few small git calls
# instead of a full rebase. On the incident this generalizes, it won on the
# FIRST attempt after 20 failed local-flow attempts.
#
# This changes push semantics for the fallback attempt only — every file OUR
# outgoing commit(s) touched wins outright over whatever's on the remote tip
# (no per-line JSON merge; see the script's own header for why that's the
# right call for the state/audit-ledger files this targets). Requires
# SCRIPT_ENTRY_BASE (computed near the top of this script) to know what our
# outgoing diff is relative to — skips silently if that's unavailable (e.g.
# no origin ref resolvable at script start).
#
# Eligibility is `$_PUSH_API_FALLBACK_ELIGIBLE` (computed near the top of this
# script, right after SCRIPT_ENTRY_BASE — see that comment for the full
# rationale): default-on as of task #1847, opt-out via
# PUSH_API_FALLBACK_DISABLE=1. Task #1792 added the early-trigger threshold
# and shows.json/reviews.json carve-out below.
_api_fallback_ok=false
if [ "$pushed" != "true" ] && [ "$_PUSH_API_FALLBACK_ELIGIBLE" = "true" ]; then
  _api_fallback_ok=true

  # Task #1792 fix (bug found by widening fallback eligibility onto the
  # existing #769/BRO-259 test fixtures): this call was documented as one of
  # BRO-259's three protected call sites (see HEAD_TRUSTED_CLEAN's own
  # comment above, "the Git-Data-API fallback's pre-diff reset") but was
  # never actually wired in here — a concurrent writer's commit landing on
  # this shared local checkout between loop exhaustion and this point (e.g.
  # exactly the scenario a `git push` side effect can trigger, per
  # tests/unit/push-with-retry-abort-preserves-head.test.mjs's "#769:
  # abort-restore preserves commits made DURING the run" fixture) was
  # silently discarded by the unconditional reset below instead of being
  # adopted into RESTORE_BASE_HEAD first. Same gate as the other two sites.
  [ "$HEAD_TRUSTED_CLEAN" = "true" ] && sync_restore_base_head

  # Force local HEAD back to the pristine original commit before diffing
  # (ship-check/Codex adversarial-review finding). The retry loop above may
  # have left HEAD at an INTERMEDIATE rebase/merge/cherry-pick result from
  # its last failed attempt — not at SCRIPT_ENTRY_HEAD — since
  # restore_head_if_moved is only called on the hard `exit 1` paths, not on
  # ordinary loop exhaustion. Diffing SCRIPT_ENTRY_BASE..HEAD against a
  # polluted HEAD would bundle in whatever an earlier iteration's "keep
  # local" conflict resolution already absorbed from a THEN-current (now
  # possibly stale) remote tip, and push-via-git-api.sh would replay that
  # stale bundle — not just our own edits — onto the live tip. Resetting
  # here guarantees the diff handed to the fallback is exactly our original
  # commit(s), nothing an intermediate rebase attempt picked up along the way.
  #
  # BRO-259: resets to RESTORE_BASE_HEAD, not the stale SCRIPT_ENTRY_HEAD —
  # same rationale as the in-loop resets above. If a foreign commit was
  # adopted earlier in this run, it rides along in the base_sha..HEAD diff
  # push-via-git-api.sh builds next, so it gets pushed too instead of
  # silently dropped. Note: push-via-git-api.sh already has a pre-existing,
  # logged caveat for this shape (multiple outgoing commits get squashed into
  # one API commit "with the message taken from HEAD's") — an adopted foreign
  # commit is just one more commit in that same, already-accepted squash.
  git log --oneline "$RESTORE_BASE_HEAD"..HEAD 2>/dev/null | sed 's/^/    discarding before API-fallback diff (recover via reflog if foreign): /' || true
  if ! git reset --hard "$RESTORE_BASE_HEAD" 2>/dev/null; then
    echo "::warning::push-with-retry: could not reset HEAD to $RESTORE_BASE_HEAD before the Git Data API fallback — skipping fallback rather than diffing a possibly-polluted HEAD"
    _api_fallback_ok=false
  elif [ ! -f "$SCRIPT_DIR/reconcile-merged-json.js" ] || ! command -v node >/dev/null 2>&1; then
    # Task #1847 fail-closed fix (Codex plan-review P0 finding): the
    # MANAGED/audit/shows.json/reviews.json disqualifier check below needs
    # node + reconcile-merged-json.js to run at all. The PREVIOUS shape made
    # that requirement an `elif` guard around the whole check, so a missing
    # prerequisite silently SKIPPED the check and left _api_fallback_ok=true
    # from above — fail OPEN, letting the fallback's coarse "ours wins"
    # whole-file overwrite run unchecked on exactly the paths this guard
    # exists to protect. That was a tolerable latent gap while eligibility
    # was opt-in for 2 CI canaries (node is always present on those
    # runners) — it stops being tolerable once eligibility defaults on for
    # ~130 callers, including local/non-standard environments where a
    # missing prerequisite is no longer a theoretical case. A missing
    # prerequisite now DISQUALIFIES the fallback instead of silently
    # skipping the guard; the caller falls back to the existing, safe local
    # fetch+rebase+push path.
    echo "::warning::push-with-retry: skipping Git Data API fallback — cannot run the MANAGED/audit/shows.json/reviews.json disqualifier check (node or reconcile-merged-json.js unavailable), so refusing to risk an unchecked fallback push."
    _api_fallback_ok=false
  else
    # Union-merge-MANAGED files (commercial*.json, diary-shows.json,
    # bww-roundup-miss-ledger.jsonl) need a
    # per-slug/per-line merge (reconcile-merged-json.js) — this fallback's
    # coarse "our version wins outright" would silently discard a concurrent
    # writer's entry for exactly these files, the #574/#692 class those
    # mergers exist to prevent. Skip the fallback for them; PUSH_RECONCILE_
    # MERGED_JSON=1 through the normal local flow is the safe path instead.
    # Reuses the canonical MANAGED list (no second copy to drift out of
    # sync). Fails OPEN (proceeds) if node/require breaks — a broken guard
    # must never block an otherwise-legitimate push; push-via-git-api.sh's
    # own semantics are the backstop for this narrow case.
    # `cmd || rc=$?` (not `if ! cmd; then ... $? ...`) is load-bearing here
    # under `set -euo pipefail`: (a) a bare failing command outside a
    # conditional context would trip set -e before this line even finishes;
    # (b) `$?` read from INSIDE an `if ! cmd; then` block is the exit status
    # of the negated `!` expression (always 0), not node's actual exit code
    # — that would make the "=1" check below permanently unreachable.
    #
    # Whole-`data/audit/` fail-closed (plan-review finding, 2026-08-16): the
    # per-file MANAGED list only names 10 paths, but `data/audit/` holds
    # 1,200+ tracked files (300+ at the top level alone) written by dozens
    # of independent workflows/crons — auditing each for correct union-merge
    # semantics is its own multi-session project, not something to guess at
    # here. Until that audit lands, ANY changed path under `data/audit/` not
    # itself in MANAGED (or explicitly cleared per the API_FALLBACK_SAFE
    # paragraph below) also disqualifies the fallback (in addition to the
    # existing itemized MANAGED check above) — "ours wins, squash" is unsafe
    # for a directory this write-heavy and this unaudited. This makes the
    # fallback a no-op for callers whose diff always touches `data/audit/`
    # (e.g. rebuild-fast.yml, rebuild-reviews.yml stage `data/audit/*.json`
    # on every run) until that follow-up audit narrows or clears specific
    # paths — expected and intentional, not a bug in this guard.
    #
    # API_FALLBACK_SAFE carve-out (task: data-health-check.yml push-race
    # hardening, session 2026-08-22, plan-reviewed — six independent
    # reviewers, one of whom caught a wrong seed candidate before it shipped;
    # see scripts/lib/core-data-merge-registry.js's `apiFallbackSafe` header
    # comment for the full verification bar). UNLIKE MANAGED, these files
    # have NO merge function and need none — each is hand-verified to have
    # exactly one writing workflow, which itself declares a `concurrency`
    # group that serializes overlapping runs of ITSELF (so "ours wins
    # outright" can't let a stale run of the same workflow clobber a fresher
    # one — the failure mode 4 of 6 plan-review reviewers independently
    # flagged for any "single-writer" claim that skips this check). Grown
    # ONE registry entry at a time, each independently re-verified by
    # grepping ALL workflow files (not trusting one workflow's own inline
    # comment — that mistake nearly shipped data/audit/alert-digest-queue.json
    # into this exact list during this task's own plan-review, and it has
    # 12+ real writers).
    #
    # data/shows.json + data/reviews.json fail-closed (task #1792 round-2
    # review finding): the two hottest, most-concurrently-written files in
    # the repo, written by 60+ non-canary workflows through this script, and
    # NOT in MANAGED or under data/audit/ — so neither existing check above
    # disqualifies them. "Ours wins outright" on a whole-file basis would
    # silently discard a concurrent writer's edit to a DIFFERENT show/review
    # entry in the same file, not just a real conflict on the same key — the
    # local rebase flow's actual line-level merge doesn't have this failure
    # mode. Named explicitly rather than folded into MANAGED because they
    # need no reconciliation LOGIC (nothing to merge them with here) — they
    # just need the fallback to never touch them; PUSH_RECONCILE_MERGED_JSON
    # is not applicable, and the local fetch+rebase+push path (unaffected by
    # this change) remains the only route for these two files.
    # ship-check/Codex adversarial finding (2026-08-16): this check MUST diff
    # against the range push-via-git-api.sh will actually replay, not
    # SCRIPT_ENTRY_HEAD. The git reset just above lands HEAD at
    # RESTORE_BASE_HEAD, which — per the BRO-259 comment above — may already
    # include an adopted foreign commit (deliberately: "it rides along in
    # the base_sha..HEAD diff push-via-git-api.sh builds next, so it gets
    # pushed too instead of silently dropped"). push-via-git-api.sh is
    # invoked below as `push-via-git-api.sh "$PULL_BRANCH" "$SCRIPT_ENTRY_BASE"
    # ...` — i.e. it diffs SCRIPT_ENTRY_BASE against CURRENT HEAD, not
    # SCRIPT_ENTRY_HEAD. Checking the stale SCRIPT_ENTRY_HEAD range here let
    # a foreign commit's MANAGED/data-audit edit bypass this guard entirely
    # (found before this diff-range mismatch ever shipped to a live
    # workflow — no incident, but the same bug task #707's own MANAGED
    # check already had). Use HEAD (current, post-reset) so this check's
    # range is byte-identical to what actually gets pushed.
    # BRO-2413: a MANAGED file that ALSO carries an apiFallbackMerge entry
    # (core-data-merge-registry.js's apiFallbackMergeEntriesFor()) no longer
    # disqualifies — push-via-git-api.sh looks up and runs that same merge
    # function against the live remote tip on every retry instead of doing
    # a plain whole-file overlay for that path (see its own "apiFallbackMerge
    # paths" section). isManaged(f) && !isApiFallbackMergeable(f) is the
    # actual disqualifying condition now, not isManaged(f) alone.
    # BRO-3663: the rules themselves now live in
    # scripts/lib/api-fallback-disqualifier.js so this authoritative check and
    # the early-break gate inside the retry loop share ONE definition. The
    # range is unchanged — SCRIPT_ENTRY_BASE..HEAD, where HEAD is current and
    # post-reset, which is exactly what push-via-git-api.sh replays.
    _managed_check_rc=0
    api_fallback_paths_ok "$SCRIPT_ENTRY_BASE" "HEAD" || _managed_check_rc=$?
    # Fail CLOSED on any non-zero exit, not just exactly "1" (Codex adversarial
    # finding, BRO-2413): a syntax error, thrown exception, or missing-node
    # edge case exits with a DIFFERENT non-zero code, and the old `= "1"`
    # check let those cases silently proceed as if the diff were clean —
    # exactly backwards for a guard whose whole job is to fail closed.
    if [ "$_managed_check_rc" != "0" ]; then
      echo "::warning::push-with-retry: skipping Git Data API fallback — our outgoing diff touches a union-merge-MANAGED file (without apiFallbackMerge coverage), shows.json/reviews.json, an unaudited data/audit/ path (not in API_FALLBACK_SAFE either), or the disqualifier check itself failed unexpectedly (rc=$_managed_check_rc, failing closed).${_API_DISQUALIFY_DETAIL:+ Offending path — $_API_DISQUALIFY_DETAIL.} See PUSH_RECONCILE_MERGED_JSON=1 for the safe path for MANAGED files, scripts/lib/core-data-merge-registry.js's apiFallbackSafe entries for a hand-verified single-writer path, or its apiFallbackMerge entries for a genuinely multi-writer path with real reconciliation."
      _api_fallback_ok=false
    fi
    # BRO-3899 (adversarial-review finding): push-via-git-api.sh SQUASHES every
    # outgoing commit into a single API commit by plumbing (its own header
    # calls this out: "squashing N outgoing commits into one API commit, message
    # taken from HEAD's") — a documented, accepted tradeoff for ordinary
    # multi-commit pushes, but fatal to a MERGE commit specifically: squashing
    # collapses it to a single-parent commit, discarding the second-parent
    # ancestry entirely. Unlike the local rebase path fixed above, there is no
    # "fall through to a safer strategy" for the API fallback itself — it only
    # has one strategy (squash-via-plumbing) — so a merge in range disqualifies
    # the fallback outright and the caller falls back to the existing, safe
    # local fetch+rebase+push path (now itself merge-aware). Checked against
    # HEAD (current, post-reset), same range convention as the managed-file
    # check just above.
    if [ "$_api_fallback_ok" = "true" ] && _range_has_merge_commit "HEAD"; then
      echo "::warning::push-with-retry: skipping Git Data API fallback — our outgoing diff contains a merge commit, which push-via-git-api.sh would squash into a single-parent commit, discarding its ancestry (BRO-3899). The push fails here and local HEAD is left at its merge-intact restore point rather than pushing a squashed history."
      _api_fallback_ok=false
    fi
  fi
fi
if [ "$_api_fallback_ok" = "true" ]; then
  # $i is not the completed-attempt count here (and a branch run makes none);
  # _LOCAL_ATTEMPTS_MADE is assigned before the loop and is the real count.
  if [ -n "$_BRANCH_RUN_BASE" ]; then
    echo "::notice::push-with-retry: this run was started from branch $GITHUB_REF_NAME, so only the files this job committed go to $PULL_BRANCH, not the branch's own commits (BRO-9632)"
  else
    echo "::warning::push-with-retry: local fetch+rebase+push failed after $_LOCAL_ATTEMPTS_MADE of $MAX_RETRIES budgeted attempt(s) — trying the Git Data API fallback (task #707)"
  fi
  # Task #1847 (Codex plan-review P1 finding): push-via-git-api.sh's own
  # retry budget (PUSH_API_MAX_RETRIES, default 6) is NOT bounded by this
  # script's PUSH_DEADLINE_SEC — each fallback attempt can cost up to
  # ~3 * GIT_NET_TIMEOUT_SEC (ls-remote + fetch + push), so a full 6 retries
  # can add several more minutes on top of a budget some callers (e.g. the
  # 5-10 min job timeouts named in the PUSH_DEADLINE_SEC comment above) have
  # already spent most of. Scale the DEFAULT retry count down by how much of
  # the overall wall-clock budget is left, so a tight-timeout caller gets a
  # bounded couple of fallback attempts instead of open-ended extra minutes.
  # A caller that explicitly sets PUSH_API_MAX_RETRIES keeps its own choice.
  # BRO-2951: a TIMEOUT-classified push attempt inside push-via-git-api.sh
  # now also sleeps an escalating PUSH_API_TIMEOUT_BACKOFF_BASE/MAX_SEC
  # backoff (defaults 5s/15s, so ≤~15s per gap, skipped entirely on the
  # last attempt) before its next retry — kept small relative to this
  # comment's ~3 * GIT_NET_TIMEOUT_SEC per-attempt cost model rather than
  # invalidating it. Since BRO-4688 a roomy budget gets more attempts
  # (api_fallback_max_retries: one per 5s left, 2-20), but the
  # fallback stops at the PUSH_API_DEADLINE_SEC handed to it below, so the
  # extra attempts only run inside time the caller already granted.
  _api_remaining_sec=$(( PUSH_DEADLINE_SEC - SECONDS ))
  [ "$_api_remaining_sec" -lt 0 ] && _api_remaining_sec=0
  # BRO-4688: a roomy budget scales past the old flat 6 (lost ref races on a
  # busy main used to end the fallback with most of the deadline unspent).
  _api_max_retries_default=$(api_fallback_max_retries "$_api_remaining_sec" "$GIT_NET_TIMEOUT_SEC")
  # Command substitution only captures stdout — push-via-git-api.sh writes
  # ONLY the new commit sha there on success, so API_NEW_SHA is clean.
  # Its progress/diagnostic lines go to stderr, which flows through here
  # uncaptured (this job's normal log output), matching how every other
  # `node "$SCRIPT_DIR/..."` call in this file surfaces its own logging.
  # BRO-2824: hand the fallback our remaining wall-clock budget so its retry
  # loop stops at the caller's deadline instead of running MAX_RETRIES *
  # ~400s/attempt. A caller-set PUSH_API_DEADLINE_SEC wins. push-via-git-api.sh
  # always runs at least one attempt, so a spent budget (0) is not a no-op.
  # PUSH_OP_MIN_TIMEOUT_SEC is passed explicitly (it is not exported) so the
  # fallback clamps its ops to the same floor as this script's (BRO-3125).
  if API_NEW_SHA=$(PUSH_API_REFUSE_IF_TIP_CHANGED="${_BRANCH_RUN_BASE:+1}" PUSH_API_FETCH_TIMEOUT_SEC="$_FETCH_TIMEOUT_SEC" PUSH_API_DEADLINE_SEC="${PUSH_API_DEADLINE_SEC:-$_api_remaining_sec}" PUSH_OP_MIN_TIMEOUT_SEC="$PUSH_OP_MIN_TIMEOUT_SEC" bash "$SCRIPT_DIR/push-via-git-api.sh" "$PULL_BRANCH" "$SCRIPT_ENTRY_BASE" "${PUSH_API_MAX_RETRIES:-$_api_max_retries_default}"); then
    echo "  Git Data API fallback succeeded: $API_NEW_SHA"
    git_fetch ${_BRANCH_RUN_FETCH_ARGS[@]+"${_BRANCH_RUN_FETCH_ARGS[@]}"} origin "+refs/heads/$PULL_BRANCH:refs/remotes/origin/$PULL_BRANCH" >/dev/null 2>&1 || true
    # HEAD was reset to SCRIPT_ENTRY_HEAD above and the API commit never moved
    # it — pass the actually-pushed SHA explicitly, or the default (HEAD) would
    # tautologically equal --before-sha and the superseded check would be
    # meaningless on this branch.
    if verify_content_survived "$API_NEW_SHA"; then
      # The commit push-via-git-api.sh built has a DIFFERENT parent lineage
      # than local HEAD (it was built on top of the remote tip via plumbing,
      # not via a local rebase of our commits) — local main must be moved to
      # match what's now actually on origin. Safe: its tree IS our content
      # (that's what verify_content_survived just confirmed) merged onto the
      # fetched tip, which is exactly what a successful local rebase+push
      # would have left behind.
      # A branch run keeps its checkout, or later steps would lose the branch's
      # code; the marker makes the job's next push start after this one.
      if [ -n "$_BRANCH_RUN_BASE" ]; then
        git update-ref "$_BRANCH_RUN_MARKER" HEAD
      else
        git reset --hard "origin/$PULL_BRANCH" 2>/dev/null || true
      fi
      pushed=true
      _pushed_via_api_fallback=true
    else
      echo "::error::push-with-retry: Git Data API fallback push succeeded but our commit's content is NOT what's on origin/$PULL_BRANCH afterward (task #619 class) — treating the fallback as failed."
      record_push_failure "api-fallback-content-dropped${_ABORT_QUALIFIER:+($_ABORT_QUALIFIER)}" "$_LOCAL_ATTEMPTS_MADE"
    fi
  else
    # MUST be the first statement in this branch: $? here is the fallback's
    # exit status, and any command run before it would overwrite it.
    _api_rc=$?
    # Record WHY the fallback died, not just that it did. Falling through to
    # the generic "retries-exhausted" below files a timeout-dominated death
    # identically to a lost-race death, and _FAILURE_TELEMETRY_SENT is
    # first-write-wins, so this must fire BEFORE that one to reach the durable
    # push-retry-failures branch. Without this the reason lives only in a GHA
    # log, which is the dead end that let a refuted cause ("remote tip kept
    # advancing") stand as the accepted diagnosis across several days.
    # rc=3 is push-via-git-api.sh's timeout-dominated exhaustion.
    if [ "$_api_rc" = "5" ]; then
      _api_fallback_ok=false  # refused (branch runs only): reported by the block below
    elif [ "$_api_rc" = "3" ]; then
      # "at least as many timeouts as races", not "dominated": rc=3 is also
      # returned on a tie, where both did fire. Overclaiming here would repeat
      # in miniature the exact defect this change exists to remove. The exact
      # counts are in push-via-git-api.sh's breakdown line above.
      echo "::warning::push-with-retry: Git Data API fallback also failed — at least as many TIMEOUTS as lost races (rc=3); see the exhaustion breakdown above for exact counts"
      record_push_failure "api-fallback-exhausted(timeout$(_abort_inner))" "$_LOCAL_ATTEMPTS_MADE"
    else
      echo "::warning::push-with-retry: Git Data API fallback also failed (rc=$_api_rc)"
      record_push_failure "api-fallback-exhausted(race-or-other$(_abort_inner))" "$_LOCAL_ATTEMPTS_MADE"
    fi
  fi
fi

# BRO-9632: refused, not lost: no push-retry-failures row (that ledger counts races).
if [ "$pushed" != "true" ] && [ -n "$_BRANCH_RUN_BASE" ] && [ "$_api_fallback_ok" != "true" ]; then
  echo "::error::push-with-retry: this run was started from branch $GITHUB_REF_NAME and its changes cannot be put on $PULL_BRANCH without the branch's own commits (see the message above for the file or reason). Nothing was pushed. Land the branch, then run the workflow on $PULL_BRANCH (BRO-9632)."
  exit 1
fi

if [ "$pushed" != "true" ]; then
  # BRO-2839: name the exit that actually happened. _ABORT_QUALIFIER is empty
  # only on true exhaustion, in which case this renders the historical
  # "retries-exhausted" verbatim and the 2,156-row series is unbroken.
  _EXHAUSTION_REASON="retries-exhausted${_ABORT_QUALIFIER:+($_ABORT_QUALIFIER)}"
  record_push_failure "$_EXHAUSTION_REASON" "$_LOCAL_ATTEMPTS_MADE"
  echo "::error::All push attempts failed after $_LOCAL_ATTEMPTS_MADE of $MAX_RETRIES budgeted attempt(s) (${_ABORT_QUALIFIER:-retries-exhausted})"
  # Task #1792/#1847 (discoverability): a session hitting this had no way to
  # know WHY the fallback (default-on since #1847) didn't run unless it
  # already knew to look. Only add the pointer when the fallback did NOT run
  # (_api_fallback_ok never true) — if it DID run and also failed, that's
  # already logged above ("Git Data API fallback also failed" / the
  # content-dropped error) and repeating the pointer here would read as "try
  # the thing that was just tried and failed."
  if [ "$_api_fallback_ok" != "true" ]; then
    echo "::error::push-with-retry: the Git Data API fallback (default-on) did NOT run this attempt — either PUSH_API_FALLBACK_DISABLE=1 was set, no origin merge-base could be resolved at script start (SCRIPT_ENTRY_BASE empty), scripts/lib/push-via-git-api.sh is missing, the pre-fallback HEAD reset itself failed, the diff touched a MANAGED/shows.json/reviews.json/unaudited-data-audit path not on API_FALLBACK_SAFE or API_FALLBACK_MERGE, in the broadway-review-texts repo the diff touched failed-fetches.json or ADDED a review file (BRO-5589), or the outgoing range contains a merge commit the fallback would squash (BRO-3899) (see the warnings above for which). It has landed on the first attempt in confirmed production incidents where this local fetch+rebase+push flow lost 20-100+ consecutive attempts (tasks #707, #1791) — see scripts/lib/push-via-git-api.sh if none of the disqualifying reasons above apply."
  fi
  restore_head_if_moved "$_EXHAUSTION_REASON"
  exit 1
fi

# ── CI-side delayed re-verification ledger (task #677) ──────────────────────
# The content-survival check above (task #619) only proves this push landed
# AT THIS INSTANT. The #668 incident class — verified, then silently reverted
# minutes later by a concurrent operation — is unmitigated here because this
# CI runner terminates the moment the job ends; unlike a local Claude Code
# session (scripts/verify-merge-landed.js), it cannot spawn a background
# process to re-check after a delay. Recording the pushed sha to a durable
# ledger lets a SEPARATE scheduled workflow (check-push-ledger.yml) do that
# re-check later. Best-effort and fail-open by design (scripts/record-push-
# ledger.js): never blocks or reports failure on this script — the caller's
# actual push already succeeded by this point. Kill switch: PUSH_SKIP_LEDGER=1.
if [ "${PUSH_SKIP_LEDGER:-}" != "1" ] && command -v node >/dev/null 2>&1 && [ -f "$SCRIPT_DIR/../record-push-ledger.js" ]; then
  _ledger_sha="$(git rev-parse HEAD 2>/dev/null || true)"
  [ -n "$_BRANCH_RUN_BASE" ] && _ledger_sha="$API_NEW_SHA"  # HEAD stayed on the branch
  if [ -n "$_ledger_sha" ]; then
    # 60s hard cap: the recorder's own worst case on a degraded remote is
    # ~2.5 min of git timeouts across 4 CAS attempts — never let best-effort
    # telemetry add that to ~130 callers' runtime (ship-check finding).
    _timeout 60 node "$SCRIPT_DIR/../record-push-ledger.js" --sha="$_ledger_sha" --branch="$PULL_BRANCH" --fallback-used="$_pushed_via_api_fallback" || true
  fi
fi
