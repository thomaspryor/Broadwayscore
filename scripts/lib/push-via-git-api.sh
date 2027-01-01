#!/usr/bin/env bash
# Push our outgoing file changes onto the CURRENT remote tip via git's Git
# Data API primitives (blob -> tree -> commit -> compare-and-swap ref
# update) instead of a local fetch+rebase+push cycle. Task #707, the
# generalization of the task #698 live fix — see
# memory/feedback_gh_api_emergency_commit.md for the incident this
# fallback exists for.
#
# WHY: push-with-retry.sh's local flow (git fetch, replay our commits on
# top via rebase, push) has a floor cost per attempt. Under sustained high
# main-branch churn that floor cost can be comparable to or slower than
# origin's own advance interval, so the local flow can lose the race
# indefinitely regardless of retry count or deadline (task #698: 20/20
# non-fast-forward losses across 2 runs, each with a 300s deadline and 10
# retries). This script never checks out a working tree and never rebases —
# every retry is: ask the remote for its current tip, build a small set of
# git objects on top of it, then attempt an atomic ref update. Losing that
# race costs a few small git operations, not a full rebase replay.
#
# EQUIVALENCE TO GITHUB'S REST GIT DATA API: the incident that motivated
# this (task #698) used `gh api repos/{owner}/{repo}/git/{blobs,trees,
# commits,refs}` directly (see the memory file above for that exact
# transcript). This script achieves the identical algorithm — and the
# identical benefit (no local checkout, cheap per-retry object
# construction, compare-and-swap ref update) — using git's own plumbing
# against the local object database instead of GitHub's REST endpoints:
#   createBlob   -> objects already exist locally (git ls-tree gives their sha)
#   createTree   -> git read-tree <base> into a scratch index, overlay our
#                   changed paths with update-index, git write-tree
#   createCommit -> git commit-tree
#   updateRef    -> git push <new-sha>:refs/heads/<branch> (git itself
#                   rejects this non-fast-forward if the remote moved,
#                   which IS the force=false compare-and-swap semantic)
# Using git plumbing rather than REST is what makes this script testable
# end-to-end against a real local bare-repo fixture (see
# tests/unit/push-via-git-api.test.mjs) with no live network dependency and
# no GitHub credentials. THAT is the property worth protecting here.
#
# CORRECTION (BRO-2951, 2026-09-08): this block used to also claim the shape
# was "deliberately provider-agnostic (works identically against the private
# review-texts/aggregator-archive remotes, not just GitHub-hosted public
# repos)". That justification was simply false, and it was load-bearing in a
# proposed design before plan-review caught it. Every remote this repo
# pushes to is GitHub — github.com/thomaspryor/broadway-review-texts and
# github.com/thomaspryor/broadway-scorecard-data. (Review-texts was then
# hard-excluded by push-with-retry.sh's _PUSH_API_REPO_EXCLUDED gate because
# this path had no restore_protected_fields() step; BRO-5589 added that step,
# see REVIEW-TEXTS MODE below, and removed the exclusion.) So "we must stay provider-agnostic for the
# non-GitHub remotes" can never justify a design decision here: there are no
# non-GitHub remotes. The local-fixture testability above is the real
# constraint, and any GitHub-specific path added later must keep the
# git-plumbing path alive and exercised for it.
#
# CONFLICT STRATEGY: every path touched between <base_sha> and HEAD wins
# outright — our version replaces whatever the current remote tip has for
# that path. Untouched paths keep the remote tip's content unchanged. This
# mirrors the "keep local" resolution push-with-retry.sh's local flow
# already applies to data/audit/* and data/collection-state/* in
# resolve_conflicts() — it is NOT a per-line/per-key JSON merge (that's
# PUSH_RECONCILE_MERGED_JSON's job, a distinct concern for files like
# commercial.json that need per-slug union semantics). If a file this
# script overwrites also needs union-merge semantics, that reconciliation
# must happen in the LOCAL diff we're replaying (i.e. before base_sha..HEAD
# is computed) — this script has no working tree to run a merge in.
# Exceptions: apiFallbackMerge registry paths (BRO-2413) and REVIEW-TEXTS MODE.
#
# REVIEW-TEXTS MODE (BRO-5589): against the broadway-review-texts remote (URL
# match, or PUSH_API_REVIEW_TEXTS=1) every path is decided per attempt by
# rt_apply_path(): modify/delete handling (keep remote's edit; fail closed on a
# remote deletion of a file we changed), our
# blob verbatim when the tip's copy is unchanged since base, and for a JSON file
# both sides changed a three-way key merge plus reconcileProtectedFields() (the
# restore_protected_fields() step) via review-texts-api-fallback.js, failing
# closed on any error. failed-fetches.json and ADDED review files are refused
# (left to the local flow and its cross-show ownership gate).
#
# Usage:
#   bash scripts/lib/push-via-git-api.sh <branch> <base_sha> [max_retries]
#
# <base_sha> is the ancestor our outgoing commit(s) are built on — pass the
# caller's already-computed merge-base with the remote (push-with-retry.sh
# passes its SCRIPT_ENTRY_BASE). The diff base_sha..HEAD is what gets
# replayed on top of the live remote tip on every attempt.
#
# Prints the new commit sha to stdout on success. Exits 0 on success, 1 if
# every retry lost the compare-and-swap ref update (or on a non-race
# error), 5 if PUSH_API_REFUSE_IF_TIP_CHANGED=1 and main's copy of a path moved. Never touches the caller's working tree, index, or local branch
# ref — the caller is responsible for reconciling local state afterward
# (e.g. `git fetch` + `git reset --hard origin/<branch>`), since the
# commit built here has a different parent lineage than local HEAD.
set -euo pipefail

# BRO-2413: this script's own directory, needed to locate its sibling helper
# scripts (reconcile-merged-json.js, push-via-git-api-merge.js) for the
# apiFallbackMerge path below. Computed here rather than inherited from a
# caller — push-with-retry.sh's own $SCRIPT_DIR is a plain (non-exported)
# shell variable, so a caller invoking `bash push-via-git-api.sh ...` as a
# subprocess (which is how it's ALWAYS invoked, including by every existing
# test in this file) never actually receives it.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

BRANCH="${1:?usage: push-via-git-api.sh <branch> <base_sha> [max_retries]}"
BASE_SHA="${2:?usage: push-via-git-api.sh <branch> <base_sha> [max_retries]}"
MAX_RETRIES="${3:-6}"
REMOTE="${PUSH_API_REMOTE:-origin}"

# BRO-2824: wall-clock budget for this script's own retry loop, in seconds
# from script start (bash's $SECONDS starts at 0 here). push-with-retry.sh
# exports it from its own remaining PUSH_DEADLINE_SEC. Without it, treating
# rc=124/137 as retryable (BRO-2823) let a chronically slow push run the full
# MAX_RETRIES at ~400s/attempt, past a caller's job timeout, which skips the
# caller's failure telemetry. Unset/empty/non-numeric = no deadline (direct
# callers keep the MAX_RETRIES-only bound). Checked at the top of each retry
# AFTER the first attempt, so at least one attempt always runs. It is only
# checked BETWEEN attempts, so one in-flight attempt (~3 * GIT_NET_TIMEOUT_SEC)
# plus a backoff can still overrun it: a bound on attempts, not a hard cap.
# A caller-set value is measured from THIS script's start, not the caller's.
# SECONDS=0 because bash imports SECONDS from the environment: an exported
# value would start this clock mid-count and fire the deadline early.
SECONDS=0
PUSH_API_DEADLINE_SEC="${PUSH_API_DEADLINE_SEC:-}"
if ! [[ "$PUSH_API_DEADLINE_SEC" =~ ^[0-9]+$ ]]; then
  PUSH_API_DEADLINE_SEC=""
else
  # Force base 10: $(( )) below would read 08/09 as bad octal (BRO-3125 review).
  PUSH_API_DEADLINE_SEC=$((10#$PUSH_API_DEADLINE_SEC))
fi
DEADLINE_HIT=0

# Hard per-op network timeout + git-native low-speed abort (ship-check/Codex
# adversarial-review finding) — this file has no working-tree cost, but its
# network calls (ls-remote/fetch/push) are otherwise UNBOUNDED, reintroducing
# exactly the hang risk push-with-retry.sh's own GIT_NET_TIMEOUT_SEC/
# GIT_LOW_SPEED_TIME hardening (task #183) exists to close. Duplicated here
# (not sourced from push-with-retry.sh) deliberately — this script needs to
# stay a standalone, independently-testable unit with no dependency on that
# file's mutex/trap/EXIT-handler side effects. Same env var names/defaults
# so a caller tuning one tunes both consistently.
GIT_NET_TIMEOUT_SEC=${GIT_NET_TIMEOUT_SEC:-90}
case "$GIT_NET_TIMEOUT_SEC" in ''|*[!0-9]*) GIT_NET_TIMEOUT_SEC=90 ;; *) GIT_NET_TIMEOUT_SEC=$((10#$GIT_NET_TIMEOUT_SEC)) ;; esac  # "0090" is 90, not octal
GIT_LOW_SPEED_TIME=${GIT_LOW_SPEED_TIME:-45}

# BRO-3125: PUSH_API_DEADLINE_SEC used to be checked only BETWEEN attempts, so
# one in-flight attempt (ls-remote + fetch + push at GIT_NET_TIMEOUT_SEC each,
# backoff sleeps) could run ~5 min past the caller's deadline and turn a clean
# job failure into a job-timeout cancel. Now the attempt's tip lookups get
# min(cap, max(time left, PUSH_OP_MIN_TIMEOUT_SEC)) (mirroring push-with-
# retry.sh's _set_net_op_timeout, BRO-2800, same floor variable) and sleeps
# stop at the deadline. The ref update itself (git push, or the REST
# attempt-push) keeps its full cap on attempt 1: it is the step this fallback
# exists to retry, it is slow under contention, and attempt 1 always runs.
# Later attempts clamp it too. Blob uploads (REST path, before the loop) are
# unchanged: 20s per call, up to 5 tries per file.
# Worst case past a spent deadline with the defaults (90s cap, 20s floor):
# ls-remote 30s + up to two fetches 60s + push 100s (REST: 70s) = ~3 min,
# plus the REST blob uploads, versus ~5 min+ before. No deadline set (direct
# callers) = every cap unchanged.
PUSH_OP_MIN_TIMEOUT_SEC=${PUSH_OP_MIN_TIMEOUT_SEC:-20}
case "$PUSH_OP_MIN_TIMEOUT_SEC" in ''|0|0*|*[!0-9]*) PUSH_OP_MIN_TIMEOUT_SEC=20 ;; esac
_deadline_passed() {
  [ -n "$PUSH_API_DEADLINE_SEC" ] && [ "$SECONDS" -ge "$PUSH_API_DEADLINE_SEC" ]
}
# Sets _API_OP_TIMEOUT (no subshell, so log lines can print the cap used).
# _API_NO_CLAMP=1 (set by the caller for attempt 1's ref update) keeps the cap.
_API_NO_CLAMP=0
_set_api_op_timeout() {
  _API_OP_TIMEOUT="$1"
  [ "$_API_NO_CLAMP" = "1" ] && return 0
  [ -n "$PUSH_API_DEADLINE_SEC" ] || return 0
  local left=$(( PUSH_API_DEADLINE_SEC - SECONDS ))
  [ "$left" -lt "$PUSH_OP_MIN_TIMEOUT_SEC" ] && left="$PUSH_OP_MIN_TIMEOUT_SEC"
  [ "$left" -lt "$1" ] && _API_OP_TIMEOUT="$left"
  return 0
}
# Range of caps the timed-out ops ran under, for the exhaustion summary.
_MIN_TIMEOUT_CAP=""; _MAX_TIMEOUT_CAP=""
_note_timeout_cap() {
  { [ -z "$_MIN_TIMEOUT_CAP" ] || [ "$1" -lt "$_MIN_TIMEOUT_CAP" ]; } && _MIN_TIMEOUT_CAP="$1"
  { [ -z "$_MAX_TIMEOUT_CAP" ] || [ "$1" -gt "$_MAX_TIMEOUT_CAP" ]; } && _MAX_TIMEOUT_CAP="$1"
  return 0
}
_api_sleep() {  # sleep, but never past the deadline
  local secs="$1" left
  if [ -n "$PUSH_API_DEADLINE_SEC" ]; then
    left=$(( PUSH_API_DEADLINE_SEC - SECONDS ))
    [ "$left" -le 0 ] && return 0
    [ "$secs" -gt "$left" ] && secs="$left"
  fi
  sleep "$secs"
}

# BRO-2233/BRO-2951 Phase 2: opt-in REST ref-update path. The `git push`
# ref update above times out at GIT_NET_TIMEOUT_SEC on EVERY attempt under
# this repo's main-branch contention (confirmed live, data-health-check.yml
# run 34690587066: 4/4 attempts, rc=124, 0 lost ref races) while a
# diagnostic REST blob-write from the same actor in the same job completes
# in ~400ms (github-rest-write-probe.js) — the bottleneck is receive-pack
# itself, not GitHub API throttling. scripts/lib/push-via-git-api-rest.js
# lands the SAME commit via GitHub's Git Data API (blob -> tree -> commit
# -> ref PATCH) instead of a git-push transport, so the ref update never
# touches receive-pack.
#
# OFF BY DEFAULT, deliberately NOT gated on remote/token alone (two
# plan-review rounds both flagged a default-on rollout across
# push-with-retry.sh's ~155 callers as unsafe with zero canary). Engages
# ONLY when the CALLER explicitly sets PUSH_API_REST_REF_UPDATE=1 in its
# own env: block. As of this change that is exactly 2 steps in one
# workflow — data-health-check.yml's "Commit digest snapshot" and "Commit
# health check audit snapshots" (both apiFallbackSafe, single-writer,
# verified via core-data-merge-registry.js). Its THIRD commit step
# ("Commit health check + triage data") is deliberately NOT opted in: it
# stages 4 genuinely multi-writer, unregistered paths and is already
# structurally disqualified from ANY Git Data API fallback (old or new) —
# see that step's own comment in data-health-check.yml. Fixing that step
# needs apiFallbackMerge registration + real reconciliation for those 4
# files, a separate problem tracked independently. Every OTHER
# push-with-retry.sh caller is completely unaffected by this change —
# same behavior as before, since none of them set this variable.
PUSH_API_REST_REF_UPDATE_EXPERIMENTAL="${PUSH_API_REST_REF_UPDATE:-0}"

# BRO-2951: escalating backoff for a TIMEOUT-classified push failure only
# (the ref-race branch below keeps its short flat jitter — a lost
# compare-and-swap means the remote genuinely just moved, and retrying fast
# against the new tip is correct; a timeout is a different failure mode).
#
# WHY THIS EXISTS — two failure signatures were confirmed distinct by a live
# local repro (a server that accepts the push body then never responds):
# that genuine dead-hang case is caught CLEANLY by the http.lowSpeedLimit/
# lowSpeedTime guard above at ~46s, with `curl 28 Operation too slow` on
# stderr. Real production failures (data-health-check run 34145757217,
# 2026-09-07) instead hit the FULL ${GIT_NET_TIMEOUT_SEC}s cap via a bare
# SIGTERM (rc=124, EMPTY stderr) on 4/4 attempts, 0 lost races — a
# categorically different signature. Since a truly dead connection is
# already proven to abort in ~45s, something must be trickling enough bytes
# to keep the low-speed average above threshold for the full 90s — i.e. the
# connection is alive, not hung. That, plus the same job's LOCAL (non-API)
# push-with-retry.sh push independently hitting the identical ~91s wall in
# the same window, and dozens of other jobs landing commits to main every
# 5-10s during that window, points at GitHub-side serialization/throttling
# of receive-pack traffic under sustained concurrent push volume from the
# same actor — not a client-side hang this script can fix directly. The
# retry loop was hammering straight back into that state with only a 1-3s
# gap (near-zero backoff), which is the one part of this that IS a bug:
# GitHub's own guidance for secondary rate limits is to back off, not retry
# immediately. Bounds are kept small relative to GIT_NET_TIMEOUT_SEC by
# design — push-with-retry.sh sizes this script's MAX_RETRIES off a
# "~3 * GIT_NET_TIMEOUT_SEC per attempt" cost model (see its own comment
# above the push-via-git-api.sh invocation); at the default MAX_RETRIES=6
# this backoff can add roughly a minute across the full run (5 gaps,
# ~5-19s each) — noticeable but still small next to 6 * 90s of timeouts,
# and push-with-retry.sh only ever grants 6 when there's ample deadline
# left. The scaled-down 2/4-retry paths a tight deadline actually grants
# add well under that.
PUSH_API_TIMEOUT_BACKOFF_BASE_SEC=${PUSH_API_TIMEOUT_BACKOFF_BASE_SEC:-5}
PUSH_API_TIMEOUT_BACKOFF_MAX_SEC=${PUSH_API_TIMEOUT_BACKOFF_MAX_SEC:-15}
# A misconfigured (non-integer, e.g. an accidentally-empty or garbage env
# var) BASE/MAX must never propagate into the arithmetic below: `$((VAR *
# n))` on a non-numeric BASE throws an unbound-variable error under this
# file's `set -u` and aborts the WHOLE retry loop mid-flight (verified via
# a ship-check subagent's repro), and a non-numeric MAX silently defeats the
# `-gt` comparison's clamp instead of erroring — two different failure
# shapes for the same root mistake. Coerce anything that isn't a plain
# integer back to the default rather than either crashing or silently
# misbehaving; a backoff feature degrading to its own default is a fine
# outcome for a bad config, aborting the push fallback entirely is not.
if ! [[ "$PUSH_API_TIMEOUT_BACKOFF_BASE_SEC" =~ ^[0-9]+$ ]]; then
  PUSH_API_TIMEOUT_BACKOFF_BASE_SEC=5
fi
if ! [[ "$PUSH_API_TIMEOUT_BACKOFF_MAX_SEC" =~ ^-?[0-9]+$ ]]; then
  PUSH_API_TIMEOUT_BACKOFF_MAX_SEC=15
fi
# escalating_backoff_sec <cumulative-timeout-count-this-run> -> prints a
# sleep duration to stdout. "Cumulative", not strictly "consecutive": a
# race-classified retry in between two timeouts does not reset the count —
# deliberate, since an intervening race doesn't mean the throttle (if any)
# cleared, so treating the run's timeouts as one escalating series is the
# more conservative reading. Floor-clamped to 1: a misconfigured
# PUSH_API_TIMEOUT_BACKOFF_MAX_SEC of 0 or negative must never reach `sleep`
# with a non-positive argument — `sleep` errors on a negative arg, which
# under this file's `set -euo pipefail` would abort the whole retry loop
# mid-flight instead of just skipping a backoff.
escalating_backoff_sec() {
  local count="$1" backoff
  backoff=$((PUSH_API_TIMEOUT_BACKOFF_BASE_SEC * count))
  if [ "$backoff" -gt "$PUSH_API_TIMEOUT_BACKOFF_MAX_SEC" ]; then
    backoff="$PUSH_API_TIMEOUT_BACKOFF_MAX_SEC"
  fi
  [ "$backoff" -lt 1 ] && backoff=1
  echo "$((backoff + RANDOM % 5))"
}
_TIMEOUT_BIN="$(command -v timeout 2>/dev/null || command -v gtimeout 2>/dev/null || true)"
_timeout() {  # fail-open (run directly) if no timeout binary on this box
  local secs="$1"; shift
  if [ -n "$_TIMEOUT_BIN" ]; then
    "$_TIMEOUT_BIN" -k 10 "$secs" "$@"
  else
    "$@"
  fi
}
_git_net() {
  # BRO-9632: push-with-retry.sh passes the fetch cap it raised after a fetch
  # timeout, so the tip fetch here is not killed at the cap already proven short.
  local cap="$GIT_NET_TIMEOUT_SEC"
  if [ "${1:-}" = "fetch" ]; then
    case "${PUSH_API_FETCH_TIMEOUT_SEC:-}" in ''|*[!0-9]*) ;; *) cap="$PUSH_API_FETCH_TIMEOUT_SEC" ;; esac
  fi
  _set_api_op_timeout "$cap"
  _API_NO_CLAMP=0
  _timeout "$_API_OP_TIMEOUT" \
    git -c "http.lowSpeedLimit=1000" -c "http.lowSpeedTime=${GIT_LOW_SPEED_TIME}" "$@"
}

# ---------------------------------------------------------------------------
# BRO-2951 diagnostics: GitHub REST write-latency probe.
#
# Everything below is DIAGNOSTIC ONLY. It never changes which push path runs,
# never mutates a ref, and every failure in it is swallowed — a probe that
# breaks must never break a push. See github-rest-write-probe.js for why a
# blob create (and not a ref read, and emphatically not a scratch-ref push)
# is the measurement that discriminates ref-lock contention from
# actor-level receive-pack throttling.
# ---------------------------------------------------------------------------

# Resolve a GitHub token WITHOUT assuming the caller's step declared one.
#
# THIS IS THE PART THAT WOULD OTHERWISE MAKE ALL OF THIS A NO-OP. The step
# whose failure motivated this card — .github/workflows/data-health-check.yml
# "Commit digest snapshot" — declares ONLY PUSH_DEADLINE_SEC and
# PUSH_API_FALLBACK_AFTER_ATTEMPTS in its env: block. There is no GH_TOKEN and
# no GITHUB_TOKEN. Its pushes authenticate purely off the credential
# actions/checkout persisted into the local git config, and plan-review found
# 51 of 155 push-with-retry.sh callers are in the same shape. Any REST work
# gated on `env has a token` would therefore silently never run in exactly
# the jobs it was built for, and the card would close "fixed" with zero
# behavior change.
#
# actions/checkout stores that credential as
#   http.https://github.com/.extraheader = AUTHORIZATION: basic <base64>
# where the decoded payload is `x-access-token:<token>`.
#
# The resolved value is a SECRET: it is only ever exported into a child
# process's environment, never echoed, never interpolated into a logged
# command line, and never written to a file.
# The two parsers live in a sibling sourceable file so a test can exercise
# the REAL implementations (CLAUDE.md §15) — this script cannot be sourced to
# reach a function, since it runs top-to-bottom under `set -euo pipefail` and
# requires its positional args. Sourced defensively: an absent file must
# degrade the DIAGNOSTIC, never break the push.
_REMOTE_PARSE_OK=0
if [ -f "$SCRIPT_DIR/github-remote-parse.sh" ]; then
  # shellcheck source=./github-remote-parse.sh
  . "$SCRIPT_DIR/github-remote-parse.sh" && _REMOTE_PARSE_OK=1
fi

_resolve_github_token() {
  # Suppress xtrace here too, not only inside the parser. A function's
  # ARGUMENTS are expanded and traced at the CALL SITE, before the callee's
  # body can turn tracing off — so `github_token_from_extraheader "$hdr"`
  # below would print the base64 credential under `bash -x` even though the
  # parser guards its own body. Verified with a canary: guarding only the
  # parser left the base64 blob in the trace; guarding here removes it.
  local _xt=0
  case "$-" in *x*) _xt=1; set +x ;; esac
  _rgt_ret() { [ "$_xt" = "1" ] && set -x; return "$1"; }

  if [ -n "${GH_TOKEN:-}" ]; then printf '%s' "$GH_TOKEN"; _rgt_ret 0; return 0; fi
  if [ -n "${GITHUB_TOKEN:-}" ]; then printf '%s' "$GITHUB_TOKEN"; _rgt_ret 0; return 0; fi
  if [ "$_REMOTE_PARSE_OK" != "1" ]; then _rgt_ret 1; return 1; fi
  local hdr rc=0
  hdr="$(git config --get 'http.https://github.com/.extraheader' 2>/dev/null || true)"
  github_token_from_extraheader "$hdr" || rc=$?
  _rgt_ret "$rc"
  return "$rc"
}

# owner/repo for the remote, but ONLY when it is really github.com. Prints
# nothing (rc 1) for the local filesystem remotes the fixture tests use, so
# the probe can never fire inside a test.
_github_repo_slug() {
  [ "$_REMOTE_PARSE_OK" = "1" ] || return 1
  local url
  url="$(git remote get-url "$REMOTE" 2>/dev/null || true)"
  github_repo_slug_from_url "$url"
}

# Resolve the REST ref-update opt-in ONCE, up front — every retry attempt
# and the one-time blob-upload phase below both need REST_SLUG/REST_TOKEN,
# and re-resolving per attempt would waste a git-config read for no benefit
# (neither can change mid-invocation).
# BRO-5589: review-texts mode. The broadway-review-texts repo needs the local
# flow's protected-field reconciliation (restore_protected_fields) and its
# modify/delete arm, which a plain overlay skips — see the per-path block in the
# retry loop and scripts/lib/review-texts-api-fallback.js. Detected from the
# remote URL (the same match push-with-retry.sh uses) or PUSH_API_REVIEW_TEXTS=1,
# which push-with-retry.sh exports when it detected it. The env var can only
# switch the mode ON, never off.
REVIEW_TEXTS_MODE=false
[ "${PUSH_API_REVIEW_TEXTS:-}" = "1" ] && REVIEW_TEXTS_MODE=true
case "$(git remote get-url "$REMOTE" 2>/dev/null || true)" in
  *broadway-review-texts*) REVIEW_TEXTS_MODE=true ;;
esac
if [ "$REVIEW_TEXTS_MODE" = "true" ] && [ "$PUSH_API_REST_REF_UPDATE_EXPERIMENTAL" = "1" ]; then
  # The REST path pre-uploads blobs once and has no per-attempt delete entry
  # for an accepted remote deletion. No review-texts caller opts in; refuse
  # the combination rather than teach it a second reconciliation route.
  echo "::warning::push-via-git-api: PUSH_API_REST_REF_UPDATE=1 ignored in review-texts mode — using the git-push path (BRO-5589)" >&2
  PUSH_API_REST_REF_UPDATE_EXPERIMENTAL=0
fi

USE_REST_REF_UPDATE=false
REST_SLUG=""
REST_TOKEN=""
# Test-only seam: tests/unit/push-via-git-api-rest-integration.test.mjs
# points this at a fake module (real git plumbing standing in for GitHub's
# object store, no live network) to exercise the bash<->node wiring
# end-to-end. Never overridden outside tests.
REST_MODULE_PATH="${PUSH_API_REST_MODULE_PATH:-$SCRIPT_DIR/push-via-git-api-rest.js}"
if [ "$PUSH_API_REST_REF_UPDATE_EXPERIMENTAL" = "1" ]; then
  # PUSH_API_REST_REPO_SLUG: same test-only seam as REST_MODULE_PATH above —
  # lets the integration fixture use a real local bare repo (not an actual
  # github.com URL) while still exercising the REST branch. Unset in
  # production, where _github_repo_slug's real remote-URL parse is used.
  REST_SLUG="${PUSH_API_REST_REPO_SLUG:-}"
  if [ -z "$REST_SLUG" ]; then
    REST_SLUG="$(_github_repo_slug || true)"
  fi
  if [ -n "$REST_SLUG" ]; then
    REST_TOKEN="$(_resolve_github_token || true)"
    if [ -n "$REST_TOKEN" ]; then
      USE_REST_REF_UPDATE=true
    else
      echo "::warning::push-via-git-api: PUSH_API_REST_REF_UPDATE=1 set but no token resolved from GH_TOKEN, GITHUB_TOKEN, or the checkout extraheader — falling back to the git-push path for this run" >&2
    fi
  else
    echo "::warning::push-via-git-api: PUSH_API_REST_REF_UPDATE=1 set but remote is not github.com — falling back to the git-push path for this run" >&2
  fi
fi

# Fires at most ONCE per script invocation — a diagnostic that ran on every
# retry would itself add API writes to a repo we may already be throttled on.
# A branch name is caller-supplied and ends up inside a JSON-shaped log
# line, so strip it to a charset that cannot terminate the string or inject
# a newline. Refs cannot legally contain a double quote or backslash anyway;
# this makes the log line structurally safe regardless.
_json_safe() { printf '%s' "${1:-}" | tr -cd '[:alnum:]._/@+-'; }

_REST_PROBE_DONE=0
_rest_write_probe() {
  [ "${PUSH_API_REST_PROBE:-1}" = "1" ] || return 0
  [ "$_REST_PROBE_DONE" = "0" ] || return 0

  # Defense in depth: a caller running this script under `bash -x` / set -x
  # would otherwise print the expanded token assignments below straight into
  # a CI log. `2>/dev/null` suppresses a CHILD's stderr, not the parent
  # shell's xtrace, so suppressing the trace is the only thing that closes
  # it (ship-check/Codex finding). Restored to whatever it was on the way
  # out, including on every early return below.
  local _xt=0
  case "$-" in *x*) _xt=1; set +x ;; esac
  _restore_xt() { [ "$_xt" = "1" ] && set -x; return 0; }

  local slug token out
  slug="$(_github_repo_slug)" || { _restore_xt; return 0; }
  token="$(_resolve_github_token || true)"
  if [ -z "$token" ]; then
    # Loud, because a silent skip here is indistinguishable from "the probe
    # ran and found nothing" — and that ambiguity is what this whole card is
    # about. Names the condition without ever naming the value.
    echo "::warning::push-via-git-api: REST write probe SKIPPED — remote is github.com ($slug) but no token resolved from GH_TOKEN, GITHUB_TOKEN, or the checkout extraheader (BRO-2951)" >&2 || true
    _restore_xt; return 0
  fi
  [ -f "$SCRIPT_DIR/github-rest-write-probe.js" ] || { _restore_xt; return 0; }

  # Only NOW is the single opportunity actually spent. Setting the flag up
  # front (the first draft) let a transient missing precondition permanently
  # consume the run's one diagnostic (ship-check finding).
  _REST_PROBE_DONE=1

  # 20s outer cap against the probe's own 15s socket timeout. This runs only
  # after the retry loop is over (see the call site), so it cannot eat a
  # retry's deadline — but it still must not hang a finished job.
  out="$(GH_TOKEN="$token" _timeout 20 node "$SCRIPT_DIR/github-rest-write-probe.js" "$slug" 2>/dev/null || true)"
  _restore_xt
  if [ -z "$out" ]; then
    # A probe that produced nothing within 20s is itself the slow-REST
    # signal, not an absence of data — say so rather than reporting a bare
    # skip that reads as "we learned nothing".
    out="{\"ok\":false,\"skipped\":true,\"reason\":\"no output within the 20s probe cap (itself evidence REST writes are NOT fast for this actor)\"}"
  fi
  echo "  push-via-git-api: push-api-probe rest_write $out" >&2 || true

  # A measurement nobody reads is not a measurement. A /what-else sweep found
  # that NOTHING in scripts/ or .github/ greps for this handle, and
  # push-ledger.js records no duration — so on the stderr line alone this
  # verdict would only ever be seen by someone manually opening a failed
  # run's raw log, which is exactly how the original 90s timeouts went unread
  # "for days" (see the comment above GIT_NET_TIMEOUT_SEC).
  #
  # ::notice:: puts it in the run's annotation list, and the step summary puts
  # it on the run page permanently — both visible without opening any log.
  # Guarded so this stays a no-op outside Actions (and in the fixture suite).
  echo "::notice title=BRO-2951 REST write probe::$out" >&2 || true
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ] && [ -w "${GITHUB_STEP_SUMMARY}" ]; then
    {
      echo "### BRO-2951 push fallback exhausted — REST write probe"
      echo ""
      echo "Ref update over receive-pack timed out ${FAIL_TIMEOUT}x. One REST write, same actor, same window:"
      echo ""
      echo '```json'
      echo "$out"
      echo '```'
      echo ""
      echo "Fast (\`ms\` well under 1000) => the throttle is NOT actor-wide; the cost is specific to the contended ref, and a REST ref-update path is the fix."
      echo "Slow or failed => this actor's writes are throttled generally; the answer is BRO-2983 / moving the state off main, NOT a REST ref update."
    } >> "$GITHUB_STEP_SUMMARY" 2>/dev/null || true
  fi
  return 0
}

HEAD_SHA="$(git rev-parse HEAD)"

git rev-parse --verify --quiet "${BASE_SHA}^{commit}" >/dev/null || {
  echo "::error::push-via-git-api: base_sha '$BASE_SHA' is not a valid local commit" >&2
  exit 1
}

# Snapshot the base_sha..HEAD diff ONCE — every retry replays the same
# file list, only the tree we overlay it onto changes.
CHANGED_STATUS=()  # e.g. "M path" / "D path" / "A path"
while IFS= read -r -d '' status && IFS= read -r -d '' path1; do
  case "$status" in
    R*|C*)
      # Rename/copy: name-status emits a THIRD NUL field (new path). Treat
      # as delete-old + add-new so the tree overlay doesn't need to know
      # about renames as a distinct op.
      IFS= read -r -d '' path2
      CHANGED_STATUS+=("D $path1")
      CHANGED_STATUS+=("A $path2")
      ;;
    D)
      CHANGED_STATUS+=("D $path1")
      ;;
    *)
      # A, M, T, etc. — anything else that leaves a real blob at HEAD:path.
      CHANGED_STATUS+=("A $path1")
      ;;
  esac
done < <(git diff --name-status -z "$BASE_SHA" "$HEAD_SHA")

if [ ${#CHANGED_STATUS[@]} -eq 0 ]; then
  echo "::error::push-via-git-api: no file changes between $BASE_SHA and $HEAD_SHA — nothing to push" >&2
  exit 1
fi

# ship-check finding: REST_BLOB_CACHE/MERGE_BLOB_CACHE use TAB/newline as
# field separators (path<TAB>sha), looked up via awk — unlike the
# git-plumbing path, which passes paths through git plumbing byte-for-byte
# with no delimiter-based parsing. A legal git path containing a literal
# tab or newline would silently corrupt that lookup (wrong/no match). Fail
# closed rather than risk a mismatched cache hit; this repo's own paths
# never contain either character, so this is a defensive assertion, not a
# live case.
if [ "$USE_REST_REF_UPDATE" = "true" ]; then
  for entry in ${CHANGED_STATUS[@]+"${CHANGED_STATUS[@]}"}; do
    _rest_path_check="${entry#* }"
    case "$_rest_path_check" in
      *$'\t'*|*$'\n'*)
        echo "::error::push-via-git-api: path '$_rest_path_check' contains a tab or newline — the REST path's cache lookups cannot safely key on it, refusing rather than risking a corrupted match" >&2
        exit 1
        ;;
    esac
  done
fi

COMMIT_MSG="$(git log -1 --format=%B "$HEAD_SHA")"
COMMIT_COUNT="$(git rev-list --count "${BASE_SHA}..${HEAD_SHA}")"
if [ "$COMMIT_COUNT" -gt 1 ]; then
  echo "  push-via-git-api: squashing $COMMIT_COUNT outgoing commits into one API commit (message taken from HEAD's)" >&2
fi

# BRO-2413: apiFallbackMerge paths (core-data-merge-registry.js's
# apiFallbackMergeEntriesFor('public-repo'), e.g. the multi-writer alert
# ledgers) get REAL reconciliation against the live remote tip instead of
# the plain "ours wins outright" blob overlay every other path below gets —
# see that registry's own comment for why (a genuinely multi-writer file's
# whole-file overwrite would silently drop another writer's entries, which
# is exactly why these paths used to be disqualified from this script
# entirely). Classified ONCE here — our OWN changed-path list never varies
# across retries, only the remote content each attempt merges against does
# (that's computed fresh inside the loop below, per attempt, against
# whatever CURRENT_TIP is that time). Delete ops are classified too: there is
# nothing to merge, but a concurrent writer's newer copy must survive (BRO-9916).
MERGE_CANDIDATE_PATHS=()
for entry in ${CHANGED_STATUS[@]+"${CHANGED_STATUS[@]}"}; do
  op="${entry%% *}"
  path="${entry#* }"
  MERGE_CANDIDATE_PATHS+=("$path")
done
MERGE_PATHS=()
# BRO-5589: in review-texts mode the public-repo registry does not apply (its
# endsWith() matching could even pick a public merge fn for a review file);
# every JSON path goes through review-texts reconciliation instead. Paths that
# reconciliation cannot handle are refused here too (defense in depth: the
# caller's disqualifier already ran the same check), failing closed.
if [ "$REVIEW_TEXTS_MODE" = "true" ]; then
  RT_DQ_RC=0
  node "$SCRIPT_DIR/review-texts-api-fallback.js" disqualify "$BASE_SHA" "$HEAD_SHA" || RT_DQ_RC=$?
  if [ "$RT_DQ_RC" -ne 0 ]; then
    echo "::error::push-via-git-api: review-texts mode refuses this diff (rc=$RT_DQ_RC, see above) — leave it to push-with-retry.sh's local flow" >&2
    exit 1
  fi
fi
if [ ${#MERGE_CANDIDATE_PATHS[@]} -gt 0 ] && [ "$REVIEW_TEXTS_MODE" != "true" ]; then
  # Fail CLOSED on a classification error (Codex adversarial ship-check P0
  # finding, BRO-2413 round-2): the old `2>/dev/null || true` swallowed ANY
  # failure (missing helper, thrown exception, registry syntax error) into a
  # silently-empty MERGE_PATHS — which would make every apiFallbackMerge
  # candidate fall through to the plain "ours wins outright" overlay below,
  # exactly the hazard this whole mechanism exists to close, with no error
  # surfaced anywhere. A classification failure now aborts the script
  # entirely instead of silently downgrading genuinely multi-writer paths to
  # an unmerged overlay.
  MERGE_CLASSIFY_ERR="$(mktemp)"
  MERGE_CLASSIFY_RC=0
  MERGE_PATHS_RAW="$(node -e '
      const { apiFallbackMergerFor } = require(process.argv[1]);
      for (const p of process.argv.slice(2)) if (apiFallbackMergerFor(p)) console.log(p);
    ' "$SCRIPT_DIR/reconcile-merged-json.js" ${MERGE_CANDIDATE_PATHS[@]+"${MERGE_CANDIDATE_PATHS[@]}"} 2>"$MERGE_CLASSIFY_ERR")" || MERGE_CLASSIFY_RC=$?
  if [ "$MERGE_CLASSIFY_RC" -ne 0 ]; then
    echo "::error::push-via-git-api: apiFallbackMerge path classification failed (rc=$MERGE_CLASSIFY_RC) — aborting rather than silently treating candidate multi-writer paths as safe for a plain overlay:" >&2
    cat "$MERGE_CLASSIFY_ERR" >&2
    rm -f "$MERGE_CLASSIFY_ERR"
    exit 1
  fi
  rm -f "$MERGE_CLASSIFY_ERR"
  while IFS= read -r line; do
    [ -n "$line" ] && MERGE_PATHS+=("$line")
  done <<< "$MERGE_PATHS_RAW"
fi
# A multi-writer path we deleted that changed on the tip since our base stays
# (modify/delete, same as review-texts mode and a local rebase).
remote_changed_deleted_path() {
  is_merge_path "$1" || return 1
  local tip base
  tip="$(git rev-parse --verify --quiet "${CURRENT_TIP}:$1" || true)"
  base="$(git rev-parse --verify --quiet "${BASE_SHA}:$1" || true)"
  [ -n "$tip" ] && [ "$tip" != "$base" ]
}
# BRO-9632: true when main's copy of a path we would overwrite is neither the
# one our change started from nor already ours. Only with
# PUSH_API_REFUSE_IF_TIP_CHANGED=1 (a run started from an unlanded branch, whose
# copy can be older than main's). A tree that cannot be read counts as changed.
tip_changed_under_us() {
  [ "${PUSH_API_REFUSE_IF_TIP_CHANGED:-}" = "1" ] || return 1
  is_merge_path "$1" && return 1
  local tip base ours
  tip="$(git ls-tree "$CURRENT_TIP" -- "$1")" || return 0
  base="$(git ls-tree "$BASE_SHA" -- "$1")" || return 0
  ours="$(git ls-tree "$HEAD_SHA" -- "$1")" || return 0
  [ "$tip" != "$base" ] && [ "$tip" != "$ours" ]
}
is_merge_path() {
  local needle="$1" p
  for p in "${MERGE_PATHS[@]:-}"; do
    [ "$p" = "$needle" ] && return 0
  done
  return 1
}

# --- BRO-2233/BRO-2951 Phase 2: REST ref-update helpers ---------------------
# Only exercised when USE_REST_REF_UPDATE=true (see the opt-in resolution
# near the top of this file) — a dead branch for every other caller.

# _rest_json_get <json> <field> -> the field's value as a bare string, or
# empty if absent/null/unparseable. Reads the small, flat JSON objects
# push-via-git-api-rest.js's CLI prints (ok/outcome/sha/reason/retryAfter)
# without a fragile hand-rolled bash/awk JSON parse.
_rest_json_get() {
  node -e '
    let d = {};
    try { d = JSON.parse(process.argv[1] || "{}"); } catch { d = {}; }
    const v = d[process.argv[2]];
    process.stdout.write(v === undefined || v === null ? "" : String(v));
  ' "$1" "$2"
}

# One-time, pre-loop upload of every non-merge-path blob this push touches.
# Content is invocation-invariant for these paths — CHANGED_STATUS is
# snapshotted once at the top of this script and git ls-tree at HEAD_SHA
# never changes mid-invocation — so uploading once and reusing the
# resulting REST blob sha across every retry attempt is correct, not an
# optimization being gambled on (this was the first plan-review round's P0:
# the first draft re-uploaded every blob on every retry, 15 files x 6
# retries = 90 content-mutating calls for the real "Commit health check
# audit snapshots" step, exactly the shape that trips secondary rate
# limiting). apiFallbackMerge paths are the deliberate exception: their
# content is recomputed fresh each attempt (merged against whatever the
# current remote tip is that attempt, via push-via-git-api-merge.js,
# unchanged from the git-plumbing path below), so THEIR blob upload stays
# inside the retry loop, not here.
#
# Writes "path<TAB>rest-blob-sha" lines to REST_BLOB_CACHE. A failure here
# aborts the whole script (exit 1) rather than falling through to the
# git-push path mid-invocation — half-REST, half-git-push is not a state
# this script reconciles.
REST_BLOB_CACHE=""
upload_non_merge_blobs_once() {
  REST_BLOB_CACHE="$(mktemp)"
  local entry op path lstree_line blob_sha content_file attempt result ok outcome rest_sha
  for entry in ${CHANGED_STATUS[@]+"${CHANGED_STATUS[@]}"}; do
    op="${entry%% *}"
    path="${entry#* }"
    [ "$op" = "D" ] && continue
    is_merge_path "$path" && continue

    lstree_line="$(git ls-tree "$HEAD_SHA" -- "$path")"
    if [ -z "$lstree_line" ]; then
      echo "::error::push-via-git-api: '$path' not found in HEAD's tree (REST blob upload phase)" >&2
      return 1
    fi
    blob_sha="$(printf '%s' "$lstree_line" | awk '{print $3}')"

    content_file="$(mktemp)"
    git cat-file blob "$blob_sha" | base64 > "$content_file"

    ok=false
    for attempt in 1 2 3 4 5; do
      result="$(GH_TOKEN="$REST_TOKEN" _timeout 20 node "$REST_MODULE_PATH" create-blob "$content_file" "$REST_SLUG" 2>/dev/null || true)"
      [ -z "$result" ] && result='{"outcome":"timeout","reason":"CLI produced no output within its timeout"}'
      ok="$(_rest_json_get "$result" ok)"
      if [ "$ok" = "true" ]; then
        rest_sha="$(_rest_json_get "$result" sha)"
        printf '%s\t%s\n' "$path" "$rest_sha" >> "$REST_BLOB_CACHE"
        break
      fi
      outcome="$(_rest_json_get "$result" outcome)"
      if [ "$outcome" = "fatal" ] || [ "$attempt" = "5" ]; then
        echo "::error::push-via-git-api: REST blob upload failed for '$path' after $attempt attempt(s), outcome=$outcome: $(_rest_json_get "$result" reason)" >&2
        rm -f "$content_file"
        return 1
      fi
      # ship-check finding: a throttled outcome here used to get the SAME
      # flat 2/4/6s backoff as any other retryable failure, ignoring
      # retryAfter entirely — asymmetric with how the main retry loop
      # treats throttling below (which honors retryAfter, capped). This is
      # a single small batch of blob creates (not the repeated churn the
      # main loop absorbs), so a real secondary-rate-limit hit here should
      # back off by what GitHub actually asked for, not a fixed guess.
      if [ "$outcome" = "throttled" ]; then
        _blob_retry_after="$(_rest_json_get "$result" retryAfter)"
        if ! [[ "$_blob_retry_after" =~ ^[0-9]+$ ]] || [ "$_blob_retry_after" -gt 60 ]; then
          _blob_retry_after=15
        fi
        [ "$_blob_retry_after" -lt 1 ] && _blob_retry_after=1
        sleep "$_blob_retry_after"
      else
        sleep $((2 * attempt))
      fi
    done
    rm -f "$content_file"
    if [ "$ok" != "true" ]; then
      return 1
    fi
  done
  return 0
}

# _rest_blob_for <path> -> the cached REST blob sha for a non-merge path
# uploaded above. Empty (and non-zero rc) if not found — callers only ask
# for add/modify, non-merge paths, all of which upload_non_merge_blobs_once
# guarantees a row for or the script has already exited.
_rest_blob_for() {
  awk -F'\t' -v p="$1" '$1 == p { print $2; found=1 } END { if (!found) exit 1 }' "$REST_BLOB_CACHE"
}

# BRO-2413 round-2 (Codex adversarial ship-check P0 finding): reads
# <commit>:<path> into <outfile>, distinguishing "path genuinely does not
# exist in <commit>'s tree" (a real, expected case the merge functions
# already handle — writes empty and returns 0) from "the path IS in the
# tree but its blob failed to read" (object-store corruption, a transient
# I/O error — NOT legitimate absence; returns 1 with nothing written, so
# the caller can fail closed instead of silently treating a live commit's
# actual content as empty). Used for CURRENT_TIP's remote read below, where
# that distinction changes the merge's outcome (a real absence vs. a
# missed real entry are not the same thing for a multi-writer file).
read_blob_or_absent() {
  local commit="$1" path="$2" outfile="$3"
  local lstree_line blob_sha errfile
  lstree_line="$(git ls-tree "$commit" -- "$path" 2>/dev/null)"
  if [ -z "$lstree_line" ]; then
    : > "$outfile"
    return 0
  fi
  blob_sha="$(printf '%s' "$lstree_line" | awk '{print $3}')"
  errfile="$(mktemp)"
  if git cat-file blob "$blob_sha" > "$outfile" 2>"$errfile"; then
    rm -f "$errfile"
    return 0
  fi
  echo "::error::push-via-git-api: '$path' exists in ${commit}'s tree but its blob $blob_sha failed to read:" >&2
  cat "$errfile" >&2
  rm -f "$errfile"
  return 1
}

# BRO-5589: one changed path, review-texts mode, against this attempt's
# CURRENT_TIP, into $TMP_INDEX (which starts as CURRENT_TIP's tree). Mirrors
# what the local flow would leave after its rebase:
#   - we deleted it, remote changed it since our base -> keep remote's
#     (push-with-retry.sh is_modify_delete: "We deleted it, remote modified")
#   - we changed it, remote deleted it since our base -> FAIL CLOSED. The
#     local flow accepts the deletion only because its rebase follows the
#     rename to the new path; plumbing cannot, so dropping our change here
#     could lose it. Leave the push to the local flow.
#   - remote's copy is absent, unchanged since base, or already ours -> our
#     blob, byte for byte (no concurrent writer on this file: nothing to
#     reconcile, identical to the plain overlay)
#   - a JSON file BOTH sides changed -> review-texts-api-fallback.js merge:
#     three-way key merge + reconcileProtectedFields, the restore_protected_
#     fields() equivalent whose absence kept this repo excluded (fails closed
#     when both sides changed the content or scoring group differently)
#   - a non-JSON file both sides changed -> our blob (archive snapshots)
# Called inside `if !`, so errexit is OFF here: every step checks its own
# status. Returns 1 on ANY read/parse/merge error; the caller then aborts the
# whole script. It never falls back to the overlay for a JSON path.
rt_apply_path() {
  local op="$1" path="$2" tip_line base_line ours_line tip_sha base_sha ours_sha mode
  local rt_ours rt_remote rt_base rt_merged rt_err base_present merged_sha
  if ! tip_line="$(git ls-tree "$CURRENT_TIP" -- "$path")" \
     || ! base_line="$(git ls-tree "$BASE_SHA" -- "$path")"; then
    echo "::error::push-via-git-api: could not read '$path' from the tip or merge-base tree (attempt $i)" >&2
    return 1
  fi
  tip_sha="$(printf '%s' "$tip_line" | awk '{print $3}')"
  base_sha="$(printf '%s' "$base_line" | awk '{print $3}')"

  if [ "$op" = "D" ]; then
    if [ -n "$tip_sha" ] && [ "$tip_sha" != "$base_sha" ]; then
      echo "  push-via-git-api: keeping remote's copy of '$path' — we deleted it but a concurrent writer changed it since our base (modify/delete, local-flow parity)" >&2
      return 0
    fi
    GIT_INDEX_FILE="$TMP_INDEX" git update-index --force-remove -- "$path" 2>/dev/null || true
    return 0
  fi

  ours_line="$(git ls-tree "$HEAD_SHA" -- "$path")"
  if [ -z "$ours_line" ]; then
    echo "::error::push-via-git-api: '$path' not found in HEAD's tree (attempt $i)" >&2
    return 1
  fi
  mode="$(printf '%s' "$ours_line" | cut -d' ' -f1)"
  ours_sha="$(printf '%s' "$ours_line" | awk '{print $3}')"

  if [ -n "$base_sha" ] && [ -z "$tip_sha" ]; then
    echo "::error::push-via-git-api: '$path' was removed on the remote since our base but we changed it (modify/delete; likely a rename only the local flow can follow) — aborting the review-texts fallback (attempt $i)" >&2
    return 1
  fi
  if [ -z "$tip_sha" ] || [ "$tip_sha" = "$base_sha" ] || [ "$tip_sha" = "$ours_sha" ] \
     || [ "${path%.json}" = "$path" ]; then
    GIT_INDEX_FILE="$TMP_INDEX" git update-index --add --cacheinfo "$mode,$ours_sha,$path" || return 1
    return 0
  fi

  rt_ours="$(mktemp)"; rt_remote="$(mktemp)"; rt_base="$(mktemp)"; rt_merged="$(mktemp)"; rt_err="$(mktemp)"
  base_present=0
  if git cat-file blob "$ours_sha" > "$rt_ours" 2>"$rt_err" \
     && git cat-file blob "$tip_sha" > "$rt_remote" 2>>"$rt_err" \
     && { [ -z "$base_sha" ] || { base_present=1; git cat-file blob "$base_sha" > "$rt_base" 2>>"$rt_err"; }; } \
     && node "$SCRIPT_DIR/review-texts-api-fallback.js" merge "$path" "$rt_ours" "$rt_remote" "$rt_base" "$base_present" > "$rt_merged" 2>>"$rt_err" \
     && merged_sha="$(git hash-object -w "$rt_merged")" && [ -n "$merged_sha" ] \
     && GIT_INDEX_FILE="$TMP_INDEX" git update-index --add --cacheinfo "$mode,$merged_sha,$path"; then
    cat "$rt_err" >&2
    rm -f "$rt_ours" "$rt_remote" "$rt_base" "$rt_merged" "$rt_err"
    return 0
  fi
  echo "::error::push-via-git-api: review-texts reconciliation failed for '$path' (attempt $i) — aborting rather than overlaying our copy over a concurrent writer's:" >&2
  cat "$rt_err" >&2
  rm -f "$rt_ours" "$rt_remote" "$rt_base" "$rt_merged" "$rt_err"
  return 1
}

# Why each attempt died, so the exhaustion message can state the OBSERVED
# distribution instead of inferring one. The old message asserted "remote tip
# kept advancing past every build" unconditionally, including for runs where
# every attempt died on a 90s timeout and there was no evidence the tip moved
# at all. That false signal is not cosmetic: it is what produced the
# "fetch before the push" cure, which the same logs refute (commercial-rss-poll
# run 33962024987 — fetches complete in 0-2s immediately before each 90s push).
# Same principle already applied at the ALREADY-landed branch below: state the
# observed fact, not an inferred cause.
#
# MUST be assigned with T=$((T+1)), never ((T++)): under this file's
# `set -euo pipefail` (line 66) a post-increment FROM ZERO evaluates to 0 and
# returns status 1, which aborts the script mid-retry with no message —
# silently regressing the timeout-retry path BRO-2823 exists to protect.
FAIL_TIMEOUT=0    # rc=124/137, the timeout wrapper killed the push
FAIL_RACE=0       # the race grep matched: our compare-and-swap lost
FAIL_OTHER=0      # tip unresolved / tip fetch failed — neither of the above
# REST-only bucket (BRO-2233/BRO-2951 Phase 2). Deliberately its OWN
# counter, not folded into FAIL_TIMEOUT or FAIL_RACE: a 403/429 throttle
# response is a real HTTP answer (unlike a timeout, which never gets one)
# telling us to slow down, not that the ref moved (unlike a race). The
# design review for this change flagged that mapping it into either
# existing bucket would corrupt the exact discriminator BRO-2951 exists to
# sharpen — timeout means "receive-pack itself is the bottleneck", throttled
# means "GitHub is rate-limiting this actor", and conflating them would
# misdiagnose the next incident. Stays 0 for every non-REST invocation.
FAIL_THROTTLED=0

# One-time REST blob upload phase (see upload_non_merge_blobs_once's own
# header) — runs ONCE before any retry, never inside the loop below.
if [ "$USE_REST_REF_UPDATE" = "true" ]; then
  if ! upload_non_merge_blobs_once; then
    exit 1
  fi
fi

for i in $(seq 1 "$MAX_RETRIES"); do
  if [ "$i" -gt 1 ] && _deadline_passed; then
    echo "  push-via-git-api: wall-clock deadline ${PUSH_API_DEADLINE_SEC}s reached after $((i - 1))/$MAX_RETRIES attempt(s) (${SECONDS}s elapsed) — stopping retries (BRO-2824)" >&2
    DEADLINE_HIT=1
    break
  fi
  _ph_start=$SECONDS  # BRO-9632: per-attempt phase timing (push-api-probe attempt_phases)
  CURRENT_TIP="$(_git_net ls-remote "$REMOTE" "refs/heads/$BRANCH" 2>/dev/null | awk '{print $1}')"
  _ph_ls=$((SECONDS - _ph_start))
  if [ -z "$CURRENT_TIP" ]; then
    echo "  push-via-git-api: could not resolve $REMOTE/$BRANCH tip (attempt $i/$MAX_RETRIES)" >&2
    FAIL_OTHER=$((FAIL_OTHER + 1))
    _api_sleep $((1 + i))
    continue
  fi

  # Need the tip commit's objects locally to build the overlay tree on top
  # of it. Skip the fetch entirely when we already have it — the common case
  # once this script is invoked repeatedly against the same shared checkout
  # (e.g. CURRENT_TIP is our own already-pushed HEAD or an ancestor we
  # already hold). This is not just an optimization: task #1847 found that
  # `git fetch --depth=1 <remote> <sha>` SHALLOW-GRAFTS the local repository
  # as a side effect EVEN WHEN <sha> and its full ancestry are already
  # present locally — flipping `is-shallow-repository` to true and silently
  # truncating `git log`/`git rev-list`/`merge-base --is-ancestor` traversal
  # at that commit for the REST of that checkout's lifetime (confirmed via a
  # minimal repro: a non-shallow 3-commit repo, `git fetch --depth=1 origin
  # <local-HEAD-sha>`, and the repo is shallow afterward with `git log`
  # showing only that one commit). This script's own header promises it
  # "never touches the caller's working tree, index, or local branch ref" —
  # an undocumented shallow-graft of the shared object database breaks that
  # promise and corrupts every other ancestry-dependent guard in
  # push-with-retry.sh (BRO-259 checks, orphan-commit checks) for as long as
  # that checkout persists, which matters for the ~20 local scripts calling
  # push-with-retry.sh against the PERSISTENT shared checkout (unlike CI's
  # disposable one) — see push-with-retry.sh's task #1489 comment. If a
  # fetch IS genuinely needed (the object is missing), depth-bound it only
  # when the repo is ALREADY shallow (nothing new to lose — matches the
  # disposable-CI-checkout population this script was designed for);
  # otherwise fetch without a depth bound so a currently-full checkout stays
  # full. unbounded-fetch-ok: gated on is-shallow-repository=false, git's own
  # negotiation against existing haves keeps this cheap — audited by
  # scripts/audit-unbounded-fetch.js.
  # GIT_NO_LAZY_FETCH=1 (BRO-4688): CI checkouts are blob:none partial clones,
  # where a bare `cat-file -e` of a missing tip lazy-fetches it with no
  # negotiation, i.e. re-downloads ALL commits and trees (72s / 296MB on this
  # repo, against 0.7s for the fetch below). That made every attempt ~52s, so
  # main kept moving first. A git too old to know the variable ignores it
  # (slow, still correct).
  if ! GIT_NO_LAZY_FETCH=1 git cat-file -e "${CURRENT_TIP}^{commit}" 2>/dev/null; then
    if [ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = "true" ]; then
      _git_net fetch -q --depth=1 "$REMOTE" "$CURRENT_TIP" 2>/dev/null \
        || _git_net fetch -q --depth=1 "$REMOTE" "refs/heads/$BRANCH" 2>/dev/null \
        || true
    else
      _git_net fetch -q "$REMOTE" "$CURRENT_TIP" 2>/dev/null \
        || _git_net fetch -q "$REMOTE" "refs/heads/$BRANCH" 2>/dev/null \
        || true
    fi
  fi
  _ph_fetch=$((SECONDS - _ph_start - _ph_ls))
  if ! GIT_NO_LAZY_FETCH=1 git cat-file -e "${CURRENT_TIP}^{commit}" 2>/dev/null; then
    echo "  push-via-git-api: failed to fetch remote tip $CURRENT_TIP (attempt $i/$MAX_RETRIES)" >&2
    FAIL_OTHER=$((FAIL_OTHER + 1))
    _api_sleep $((1 + i))
    continue
  fi

  TMP_INDEX="$(mktemp)"
  GIT_INDEX_FILE="$TMP_INDEX" git read-tree "$CURRENT_TIP"

  # Fresh every attempt (REST mode only) — apiFallbackMerge content
  # legitimately differs per attempt (merged against whatever CURRENT_TIP
  # is this time), so unlike REST_BLOB_CACHE above this is never reused
  # across attempts. Populated below wherever merged_blob_sha is minted.
  if [ "$USE_REST_REF_UPDATE" = "true" ]; then
    MERGE_BLOB_CACHE="$(mktemp)"
  fi

  build_ok=true
  for entry in ${CHANGED_STATUS[@]+"${CHANGED_STATUS[@]}"}; do
    op="${entry%% *}"
    path="${entry#* }"
    if [ "$REVIEW_TEXTS_MODE" = "true" ]; then
      # BRO-5589: decide against THIS attempt's tip, fail closed on any error.
      if ! rt_apply_path "$op" "$path"; then
        build_ok=false
        break
      fi
      continue
    fi
    if tip_changed_under_us "$path"; then
      echo "::error::push-via-git-api: '$path' on ${BRANCH} is not the version this run started from, and overwriting it could undo a newer change (attempt $i) — refusing (BRO-9632)" >&2
      rm -f "$TMP_INDEX" "${MERGE_BLOB_CACHE:-}"
      exit 5
    fi
    if [ "$op" = "D" ]; then
      if remote_changed_deleted_path "$path"; then
        echo "  push-via-git-api: keeping remote's copy of '$path' (we deleted it, a concurrent writer changed it)" >&2
        continue
      fi
      GIT_INDEX_FILE="$TMP_INDEX" git update-index --force-remove -- "$path" 2>/dev/null || true
    else
      # mode + blob sha straight from HEAD's tree — no re-hashing needed,
      # the object already exists in our local object database.
      lstree_line="$(git ls-tree "$HEAD_SHA" -- "$path")"
      if [ -z "$lstree_line" ]; then
        echo "::error::push-via-git-api: '$path' not found in HEAD's tree (attempt $i)" >&2
        build_ok=false
        break
      fi
      mode="$(printf '%s' "$lstree_line" | cut -d' ' -f1)"
      blob_sha="$(printf '%s' "$lstree_line" | awk '{print $3}')"

      if is_merge_path "$path"; then
        # BRO-2413: reconcile against CURRENT_TIP's live copy of this path
        # instead of overlaying our raw blob outright. Re-run EVERY attempt
        # (not just once) — CURRENT_TIP is whatever the remote tip actually
        # is THIS attempt, and that's the whole reason retries exist here.
        # BASE_SHA's copy is also re-fetched each attempt (cheap — local
        # object reads, no network) rather than cached once outside the
        # loop, trading a little redundant work for not having to reason
        # about cache invalidation across retries.
        REMOTE_TMP="$(mktemp)"
        OURS_TMP="$(mktemp)"
        BASE_TMP="$(mktemp)"
        # Remote read: fail CLOSED on a real error, not just "absent" (see
        # read_blob_or_absent's own header — this is the fix for the P0
        # Codex's round-2 verification pass flagged). A silent empty
        # substitution here would make the merge run as if remote's ACTUAL
        # current entries don't exist, letting our commit win the CAS while
        # dropping content that genuinely IS on the tip we're building on.
        if ! read_blob_or_absent "$CURRENT_TIP" "$path" "$REMOTE_TMP"; then
          rm -f "$REMOTE_TMP" "$OURS_TMP" "$BASE_TMP"
          build_ok=false
          break
        fi
        # Base read: tolerant of failure by design, NOT a fail-open bug —
        # base is an OPTIONAL three-way input (see merge-alert-ledger.js's
        # header). Every merge function already treats a missing/unparsable
        # base identically to a genuinely-absent one: the more conservative
        # two-way fallback (every remote-only entry restored, no deletion
        # detection). A base-read failure therefore never causes data loss,
        # only forgoes the deletion-detection optimization for this attempt —
        # unlike the remote read above, there is no unsafe outcome to guard
        # against here.
        git show "${BASE_SHA}:${path}" > "$BASE_TMP" 2>/dev/null || : > "$BASE_TMP"
        # Fail CLOSED on OUR OWN blob read (Codex adversarial ship-check P0
        # finding, BRO-2413 round-2): unlike CURRENT_TIP's remote read above
        # (whose absence is a legitimate "path doesn't exist there yet"
        # case the merge functions already handle), $blob_sha came straight
        # out of `git ls-tree $HEAD_SHA` moments ago — it is guaranteed to
        # exist in our OWN local object database. A `git cat-file` failure
        # here means something is actually wrong (object-store corruption,
        # a transient filesystem error), not "legitimately absent" — silently
        # substituting empty content would make the merge run as if OUR
        # change never happened, letting remote's content win outright for a
        # path we know is multi-writer. Abort the attempt instead.
        CAT_FILE_ERR_TMP="$(mktemp)"
        if ! git cat-file blob "$blob_sha" > "$OURS_TMP" 2>"$CAT_FILE_ERR_TMP"; then
          echo "::error::push-via-git-api: failed to read our own blob $blob_sha for apiFallbackMerge path '$path' (attempt $i) — aborting rather than merging against empty content:" >&2
          cat "$CAT_FILE_ERR_TMP" >&2
          rm -f "$REMOTE_TMP" "$OURS_TMP" "$BASE_TMP" "$CAT_FILE_ERR_TMP"
          build_ok=false
          break
        fi
        rm -f "$CAT_FILE_ERR_TMP"
        MERGED_TMP="$(mktemp)"
        MERGE_STDERR_TMP="$(mktemp)"
        if node "$SCRIPT_DIR/push-via-git-api-merge.js" "$path" "$OURS_TMP" "$REMOTE_TMP" "$BASE_TMP" > "$MERGED_TMP" 2>"$MERGE_STDERR_TMP"; then
          cat "$MERGE_STDERR_TMP" >&2
          merged_blob_sha="$(git hash-object -w "$MERGED_TMP")"
          if [ "$USE_REST_REF_UPDATE" = "true" ]; then
            printf '%s\t%s\t%s\n' "$path" "$merged_blob_sha" "$mode" >> "$MERGE_BLOB_CACHE"
          fi
          rm -f "$REMOTE_TMP" "$OURS_TMP" "$BASE_TMP" "$MERGED_TMP" "$MERGE_STDERR_TMP"
          GIT_INDEX_FILE="$TMP_INDEX" git update-index --add --cacheinfo "$mode,$merged_blob_sha,$path"
        else
          # Fail CLOSED — never fall through to the plain "ours wins" overlay
          # below for a path we KNOW is genuinely multi-writer; that would
          # silently reintroduce the exact hazard apiFallbackMerge exists to
          # close.
          echo "::error::push-via-git-api: apiFallbackMerge reconciliation failed for '$path' (attempt $i) — aborting rather than falling back to an unmerged overlay:" >&2
          cat "$MERGE_STDERR_TMP" >&2
          rm -f "$REMOTE_TMP" "$OURS_TMP" "$BASE_TMP" "$MERGED_TMP" "$MERGE_STDERR_TMP"
          build_ok=false
          break
        fi
      else
        GIT_INDEX_FILE="$TMP_INDEX" git update-index --add --cacheinfo "$mode,$blob_sha,$path"
      fi
    fi
  done

  if [ "$build_ok" != "true" ]; then
    rm -f "$TMP_INDEX"
    exit 1
  fi

  NEW_TREE="$(GIT_INDEX_FILE="$TMP_INDEX" git write-tree)"
  rm -f "$TMP_INDEX"
  # BRO-9632: where the losing window goes. read-tree+write-tree of the
  # 71k-file tree measured ~0.6s, so build_sec should stay ~0; the rest is network.
  echo "  push-via-git-api: push-api-probe attempt_phases {\"attempt\":$i,\"ls_remote_sec\":$_ph_ls,\"fetch_sec\":$_ph_fetch,\"build_sec\":$((SECONDS - _ph_start - _ph_ls - _ph_fetch))}" >&2 || true

  # A prior attempt's push can land server-side and still be reported as a
  # failure here, because the timeout wrapper SIGTERMs the client before it
  # reads the response (see the rc=124 branch below). When that happens the
  # next attempt re-reads CURRENT_TIP as OUR OWN landed commit and replays the
  # same snapshotted CHANGED_STATUS/HEAD_SHA overlay onto it, so NEW_TREE comes
  # out identical to the tip's tree and commit-tree would mint an EMPTY commit
  # — pushing it fires every push-driven workflow for no content change. No
  # data loss either way, but the no-op push is pure noise, so detect it and
  # report the already-landed commit instead. verify_content_survived in
  # push-with-retry.sh still passes on this sha, because the content it checks
  # for is exactly what a prior attempt put there.
  # State the OBSERVED fact, not an inferred cause. A killed-but-landed push is
  # the motivating case, but the same condition is reached when a sibling writer
  # pushed byte-identical content, or when our diff only deletes paths already
  # absent from the tip — and it can fire on i=1, where "a prior attempt" is
  # impossible. Naming a cause we did not observe is the exact error this commit
  # exists to correct.
  CURRENT_TIP_TREE="$(git rev-parse "${CURRENT_TIP}^{tree}" 2>/dev/null || true)"
  if [ -n "$CURRENT_TIP_TREE" ] && [ "$NEW_TREE" = "$CURRENT_TIP_TREE" ]; then
    echo "  push-via-git-api: our overlay applied to $CURRENT_TIP yields that same tree, so our content is ALREADY on ${BRANCH} (attempt $i) — reporting the existing commit instead of minting an empty one" >&2
    echo "$CURRENT_TIP"
    exit 0
  fi

  if [ "$USE_REST_REF_UPDATE" = "true" ]; then
    # Materialize NEW_TREE (already built above via pure local git plumbing
    # — free, no network) on GitHub's server via the REST Git Data API,
    # instead of `git commit-tree` + `git push`. Non-merge blobs were
    # already uploaded once before the retry loop; only merge-path blobs
    # (this attempt's freshly-merged content) need uploading now.
    REST_ENTRIES_FILE="$(mktemp)"
    printf '[' > "$REST_ENTRIES_FILE"
    _rest_entry_sep=""
    _rest_build_ok=true
    for entry in ${CHANGED_STATUS[@]+"${CHANGED_STATUS[@]}"}; do
      op="${entry%% *}"
      path="${entry#* }"
      if [ "$op" = "D" ]; then
        remote_changed_deleted_path "$path" && continue
        printf '%s{"path":%s,"sha":null}' "$_rest_entry_sep" "$(node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' "$path")" >> "$REST_ENTRIES_FILE"
        _rest_entry_sep=","
        continue
      fi
      if is_merge_path "$path"; then
        _merge_row="$(awk -F'\t' -v p="$path" '$1 == p { print; found=1 } END { if (!found) exit 1 }' "$MERGE_BLOB_CACHE")"
        if [ -z "$_merge_row" ]; then
          echo "::error::push-via-git-api: no cached merge blob for apiFallbackMerge path '$path' (attempt $i) — internal inconsistency between the merge build above and the REST entry build" >&2
          _rest_build_ok=false
          break
        fi
        _merge_blob_sha="$(printf '%s' "$_merge_row" | cut -f2)"
        _merge_mode="$(printf '%s' "$_merge_row" | cut -f3)"
        _merge_content_file="$(mktemp)"
        git cat-file blob "$_merge_blob_sha" | base64 > "$_merge_content_file"
        _merge_upload_ok=false
        for _merge_attempt in 1 2 3; do
          _merge_result="$(GH_TOKEN="$REST_TOKEN" _timeout 20 node "$REST_MODULE_PATH" create-blob "$_merge_content_file" "$REST_SLUG" 2>/dev/null || true)"
          [ -z "$_merge_result" ] && _merge_result='{"outcome":"timeout","reason":"CLI produced no output within its timeout"}'
          if [ "$(_rest_json_get "$_merge_result" ok)" = "true" ]; then
            _merge_rest_sha="$(_rest_json_get "$_merge_result" sha)"
            _merge_upload_ok=true
            break
          fi
          _merge_outcome="$(_rest_json_get "$_merge_result" outcome)"
          [ "$_merge_outcome" = "fatal" ] || [ "$_merge_attempt" = "3" ] && break
          # Same ship-check fix as upload_non_merge_blobs_once above: honor
          # retryAfter (capped) for a throttled outcome instead of a flat
          # guessed backoff.
          if [ "$_merge_outcome" = "throttled" ]; then
            _merge_retry_after="$(_rest_json_get "$_merge_result" retryAfter)"
            if ! [[ "$_merge_retry_after" =~ ^[0-9]+$ ]] || [ "$_merge_retry_after" -gt 60 ]; then
              _merge_retry_after=15
            fi
            [ "$_merge_retry_after" -lt 1 ] && _merge_retry_after=1
            sleep "$_merge_retry_after"
          else
            sleep $((2 * _merge_attempt))
          fi
        done
        rm -f "$_merge_content_file"
        if [ "$_merge_upload_ok" != "true" ]; then
          echo "::error::push-via-git-api: REST blob upload failed for apiFallbackMerge path '$path' (attempt $i): $(_rest_json_get "$_merge_result" reason)" >&2
          _rest_build_ok=false
          break
        fi
        printf '%s{"path":%s,"mode":"%s","sha":%s}' "$_rest_entry_sep" \
          "$(node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' "$path")" "$_merge_mode" \
          "$(node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' "$_merge_rest_sha")" >> "$REST_ENTRIES_FILE"
        _rest_entry_sep=","
      else
        lstree_line="$(git ls-tree "$HEAD_SHA" -- "$path")"
        mode="$(printf '%s' "$lstree_line" | cut -d' ' -f1)"
        if ! _cached_sha="$(_rest_blob_for "$path")" || [ -z "$_cached_sha" ]; then
          echo "::error::push-via-git-api: no cached REST blob for '$path' (attempt $i) — internal inconsistency between the one-time upload phase and the REST entry build" >&2
          _rest_build_ok=false
          break
        fi
        printf '%s{"path":%s,"mode":"%s","sha":%s}' "$_rest_entry_sep" \
          "$(node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' "$path")" "$mode" \
          "$(node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' "$_cached_sha")" >> "$REST_ENTRIES_FILE"
        _rest_entry_sep=","
      fi
    done
    printf ']' >> "$REST_ENTRIES_FILE"

    if [ "$_rest_build_ok" != "true" ]; then
      rm -f "$REST_ENTRIES_FILE"
      exit 1
    fi

    REST_REQUEST_FILE="$(mktemp)"
    node -e '
      const fs = require("fs");
      const entries = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const req = {
        repoSlug: process.argv[2],
        branch: process.argv[3],
        parentSha: process.argv[4],
        baseTreeSha: process.argv[5],
        expectedTreeSha: process.argv[6],
        message: process.argv[7],
        entries,
      };
      fs.writeFileSync(process.argv[8], JSON.stringify(req));
    ' "$REST_ENTRIES_FILE" "$REST_SLUG" "$BRANCH" "$CURRENT_TIP" "$CURRENT_TIP_TREE" "$NEW_TREE" "$COMMIT_MSG" "$REST_REQUEST_FILE"
    rm -f "$REST_ENTRIES_FILE"

    push_start=$SECONDS
    [ "$i" -eq 1 ] && _API_NO_CLAMP=1
    _set_api_op_timeout 60
    _API_NO_CLAMP=0
    REST_RESULT="$(GH_TOKEN="$REST_TOKEN" _timeout "$_API_OP_TIMEOUT" node "$REST_MODULE_PATH" attempt-push "$REST_REQUEST_FILE" 2>/dev/null || true)"
    rm -f "$REST_REQUEST_FILE"
    [ -z "$REST_RESULT" ] && REST_RESULT='{"outcome":"timeout","reason":"CLI produced no output within its timeout"}'
    REST_OUTCOME="$(_rest_json_get "$REST_RESULT" outcome)"

    case "$REST_OUTCOME" in
      success)
        REST_SHA="$(_rest_json_get "$REST_RESULT" sha)"
        echo "  push-via-git-api: push-api-probe ref_update {\"ok\":true,\"sec\":$((SECONDS - push_start)),\"attempt\":$i,\"branch\":\"$(_json_safe "$BRANCH")\",\"path\":\"rest\"}" >&2 || true
        echo "$REST_SHA"
        exit 0
        ;;
      race)
        echo "  push-via-git-api: ref moved during attempt $i/$MAX_RETRIES (REST path, remote tip advanced past $CURRENT_TIP) — retrying" >&2
        FAIL_RACE=$((FAIL_RACE + 1))
        _api_sleep $((1 + RANDOM % 3))
        continue
        ;;
      throttled)
        FAIL_THROTTLED=$((FAIL_THROTTLED + 1))
        _retry_after="$(_rest_json_get "$REST_RESULT" retryAfter)"
        # Cap and validate: an unbounded or malformed Retry-After must never
        # reach `sleep` with something absurd or non-numeric.
        if ! [[ "$_retry_after" =~ ^[0-9]+$ ]] || [ "$_retry_after" -gt 60 ]; then
          _retry_after=15
        fi
        [ "$_retry_after" -lt 1 ] && _retry_after=1
        if [ "$i" -lt "$MAX_RETRIES" ]; then
          echo "  push-via-git-api: REST path throttled on attempt $i/$MAX_RETRIES — backing off ${_retry_after}s (BRO-2233/BRO-2951): $(_rest_json_get "$REST_RESULT" reason)" >&2
          _api_sleep "$_retry_after"
        fi
        continue
        ;;
      timeout)
        FAIL_TIMEOUT=$((FAIL_TIMEOUT + 1)); _note_timeout_cap "$_API_OP_TIMEOUT"
        echo "  push-via-git-api: push-api-probe ref_update {\"ok\":false,\"sec\":$((SECONDS - push_start)),\"attempt\":$i,\"branch\":\"$(_json_safe "$BRANCH")\",\"path\":\"rest\"}" >&2 || true
        if [ "$i" -lt "$MAX_RETRIES" ]; then
          _backoff="$(escalating_backoff_sec "$FAIL_TIMEOUT")"
          echo "  push-via-git-api: REST path timed out on attempt $i/$MAX_RETRIES — backing off ${_backoff}s: $(_rest_json_get "$REST_RESULT" reason)" >&2
          _api_sleep "$_backoff"
        fi
        continue
        ;;
      *)
        echo "::error::push-via-git-api: REST path failed for a non-race reason (attempt $i, outcome=${REST_OUTCOME:-unknown}): $(_rest_json_get "$REST_RESULT" reason)" >&2
        exit 1
        ;;
    esac
  fi

  NEW_COMMIT="$(git commit-tree "$NEW_TREE" -p "$CURRENT_TIP" -m "$COMMIT_MSG")"

  PUSH_ERR="$(mktemp)"
  push_start=$SECONDS
  # `$?` is NOT usable after a bare `if ... ; then ... fi` with no else: a false
  # condition with no else branch leaves the compound statement's own status at
  # 0, so the rc of the push is gone by `fi`. Capture it in the else branch,
  # matching push-with-retry.sh:1373-1381's shape for the same problem.
  # _git_net sets _API_OP_TIMEOUT in this shell: the cap THIS push ran under.
  # Attempt 1's push keeps the full cap (see the BRO-3125 comment at the top).
  [ "$i" -eq 1 ] && _API_NO_CLAMP=1
  # BRO-6866: capture STDOUT too. scripts/hooks/pre-push prints its verdict
  # ("=== PRE-PUSH BLOCKED: non-fast-forward push to main ===") on stdout, and
  # git does not forward a hook's stdout to stderr. With stdout sent to
  # /dev/null the race grep below saw only "failed to push some refs" and a
  # lost race exited 1 as "non-race" on attempt 1 (collect-review-texts runs
  # 47936820486, 47278904032). push-with-retry.sh fixed the same bug in
  # BRO-4656. git push writes nothing else to stdout we rely on.
  if _git_net push "$REMOTE" "${NEW_COMMIT}:refs/heads/${BRANCH}" >"$PUSH_ERR" 2>&1; then
    rm -f "$PUSH_ERR"
    # BRO-2951: report the wall-time of a push that WORKED, not only of one
    # that died. Every timing this card has on record comes from failures, so
    # the success distribution is entirely unknown — and the two hypotheses
    # predict very different ones. If successful ref updates cluster at
    # 40-85s, the 90s cap is simply clipping the tail off a slow-but-working
    # operation and the fix is to raise/measure the cap. If they land in ~2s,
    # then a push either completes almost instantly or not at all, which is
    # the signature of blocking on a lock rather than of transferring slowly.
    # Cheap enough to leave on permanently: one stderr line per successful
    # fallback push. `push-api-probe` is the grep handle across both lines.
    echo "  push-via-git-api: push-api-probe ref_update {\"ok\":true,\"sec\":$((SECONDS - push_start)),\"attempt\":$i,\"branch\":\"$(_json_safe "$BRANCH")\"}" >&2 || true
    echo "$NEW_COMMIT"
    exit 0
  else
    push_rc=$?
  fi

  # TIMEOUT IS NOT A FATAL ERROR. _git_net wraps every network op in
  # `timeout -k 10 $GIT_NET_TIMEOUT_SEC`, so a push that burns the full cap is
  # SIGTERMed (rc=124), or SIGKILLed 10s later if it ignores that (rc=137).
  # git dies without writing to stderr in both cases, so PUSH_ERR is EMPTY, the
  # race-text grep below cannot match, and control used to fall through to the
  # fatal branch — printing "push failed for a non-race reason" with NOTHING
  # after the colon and exiting, abandoning every remaining budgeted attempt.
  # Measured in two workflows, both with an empty reason: data-health-check run
  # 33922438634 at 90.66s and commercial-rss-poll run 33929580504 at 90.1s.
  # A timeout means "still too slow", not "will never work", so retry it like a
  # lost race. Bounded by MAX_RETRIES, which push-with-retry.sh already scales
  # to 2/4/6 by remaining PUSH_DEADLINE_SEC.
  if [ "$push_rc" -eq 124 ] || [ "$push_rc" -eq 137 ]; then
    FAIL_TIMEOUT=$((FAIL_TIMEOUT + 1)); _note_timeout_cap "$_API_OP_TIMEOUT"
    rm -f "$PUSH_ERR"
    echo "  push-via-git-api: push-api-probe ref_update {\"ok\":false,\"sec\":$((SECONDS - push_start)),\"rc\":$push_rc,\"attempt\":$i,\"branch\":\"$(_json_safe "$BRANCH")\"}" >&2 || true
    # BRO-2951: no point computing or sleeping a backoff on the LAST budgeted
    # attempt — there is no next retry to space out, and doing it anyway
    # wastes up to PUSH_API_TIMEOUT_BACKOFF_MAX_SEC(+jitter) seconds before
    # the exhaustion message and exit code even get reported (ship-check
    # finding: this used to fire unconditionally, same as the pre-existing
    # flat-jitter behavior it replaced, but the escalated amount makes the
    # waste far more noticeable).
    if [ "$i" -lt "$MAX_RETRIES" ]; then
      _backoff="$(escalating_backoff_sec "$FAIL_TIMEOUT")"
      echo "  push-via-git-api: push TIMED OUT after $((SECONDS - push_start))s (rc=$push_rc, cap ${_API_OP_TIMEOUT}s) on attempt $i/$MAX_RETRIES — backing off ${_backoff}s before retrying (BRO-2951, see comment above GIT_NET_TIMEOUT_SEC)" >&2
      _api_sleep "$_backoff"
    else
      echo "  push-via-git-api: push TIMED OUT after $((SECONDS - push_start))s (rc=$push_rc, cap ${_API_OP_TIMEOUT}s) on attempt $i/$MAX_RETRIES — no attempts remain, skipping backoff" >&2
    fi
    continue
  fi

  # Race-rejection text varies by transport: smart HTTP/SSH (GitHub) says
  # "non-fast-forward"/"fetch first"/"stale info"; the local/file transport
  # (used by this script's own test fixtures) says "cannot lock ref ... is
  # at X but expected Y" / "failed to update ref" / "[remote rejected]".
  # All are the same condition: our compare-and-swap lost, remote moved.
  if grep -qiE 'non-fast-forward|fetch first|stale info|already exists|cannot lock ref|failed to update ref|remote rejected|\[rejected\]' "$PUSH_ERR"; then
    echo "  push-via-git-api: ref moved during attempt $i/$MAX_RETRIES (remote tip advanced past $CURRENT_TIP) — retrying" >&2
    FAIL_RACE=$((FAIL_RACE + 1))
    rm -f "$PUSH_ERR"
    _api_sleep $((1 + RANDOM % 3))
    continue
  fi

  # Always name the rc. An empty PUSH_ERR used to make this message
  # indistinguishable from a timeout, which is how the real cause stayed
  # unread across two workflows for days.
  echo "::error::push-via-git-api: push failed for a non-race reason (attempt $i, rc=$push_rc):" >&2
  if [ -s "$PUSH_ERR" ]; then
    # Hook output is now included, so redact any https://user:token@ before
    # it reaches a public job log.
    sed -E 's#(https?://)[^/@[:space:]]+@#\1***@#g' "$PUSH_ERR" >&2
  else
    echo "  (git wrote nothing to stderr — rc=$push_rc)" >&2
  fi
  rm -f "$PUSH_ERR"
  exit 1
done

# State what actually happened. The "exhausted $MAX_RETRIES attempts" prefix is
# load-bearing and must stay verbatim — tests/unit/push-via-git-api.test.mjs
# asserts on it (plural even when MAX_RETRIES is 1).
# BRO-2951: the discriminating measurement, taken HERE — after the retry
# loop has ended — and ONLY when timeouts are what ended it.
#
# WHY AFTER THE LOOP AND NOT AT THE TIMEOUT ITSELF: the first draft ran this
# inside the timeout branch, before the backoff and the next attempt. An
# adversarial review pointed out that made the "diagnostic only, no behavior
# change" claim FALSE — a probe taking up to its cap on every timeout eats
# the caller's remaining PUSH_DEADLINE_SEC and can cost a later attempt that
# would otherwise have run, in a script whose caller sizes MAX_RETRIES off a
# "~3 * GIT_NET_TIMEOUT_SEC per attempt" cost model. Down here every attempt
# is already spent and the script is exiting regardless, so the measurement
# is genuinely free.
#
# It still satisfies the three conditions that make it worth taking at all:
# the right ACTOR (github-actions[bot], not a developer's laptop — the local
# probing done while diagnosing this card could not isolate the actor, which
# is the gap this closes), the right MOMENT (seconds after receive-pack
# failed to answer, in the same job), and a confirmed TIMEOUT rather than a
# rejection. A REST write that returns promptly here proves the throttle is
# not actor-wide, which is what would make a REST ref-update path the fix; a
# REST write that is ALSO slow proves the opposite and redirects this work to
# BRO-2983. `|| true` because a diagnostic must never change this script's
# exit code.
# Skipped once the caller's deadline stopped the loop (BRO-3125): the probe
# is diagnostic only and must not spend time the caller no longer has.
if [ "$FAIL_TIMEOUT" -gt 0 ] && ! _deadline_passed; then
  _rest_write_probe || true
fi

if [ -n "$_MIN_TIMEOUT_CAP" ] && [ "$_MIN_TIMEOUT_CAP" != "$_MAX_TIMEOUT_CAP" ]; then
  _timeout_cap_text="caps of ${_MIN_TIMEOUT_CAP}-${_MAX_TIMEOUT_CAP}s"
else
  _timeout_cap_text="the ${_MAX_TIMEOUT_CAP:-$GIT_NET_TIMEOUT_SEC}s cap"
fi
EXHAUSTION_BREAKDOWN="$FAIL_TIMEOUT timed out at $_timeout_cap_text, $FAIL_RACE lost the ref race"
if [ "$FAIL_OTHER" -gt 0 ]; then
  # Without this bucket the message can read "0 timed out, 0 lost the ref race"
  # on a run where every attempt died resolving or fetching the tip — a new
  # version of the same lie the old message told.
  EXHAUSTION_BREAKDOWN="$EXHAUSTION_BREAKDOWN, $FAIL_OTHER could not resolve or fetch the tip"
fi
if [ "$FAIL_THROTTLED" -gt 0 ]; then
  # REST-only bucket (BRO-2233/BRO-2951 Phase 2) — see FAIL_THROTTLED's own
  # declaration for why this must never merge into FAIL_TIMEOUT or FAIL_RACE.
  EXHAUSTION_BREAKDOWN="$EXHAUSTION_BREAKDOWN, $FAIL_THROTTLED hit a REST rate limit"
fi
if [ "$DEADLINE_HIT" -eq 1 ]; then
  EXHAUSTION_BREAKDOWN="$EXHAUSTION_BREAKDOWN, stopped early at the ${PUSH_API_DEADLINE_SEC}s wall-clock deadline"
fi
echo "::error::push-via-git-api: exhausted $MAX_RETRIES attempts: $EXHAUSTION_BREAKDOWN" >&2

# Distinct exit code when TIMEOUTS dominate, so the caller can record WHY the
# fallback died instead of filing every exhaustion as a generic retry cap.
# push-with-retry.sh only tests this for zero/non-zero, so a new non-zero code
# is safe there.
# Ties go TO the timeout signal, deliberately. A strict -gt would file a
# 1-timeout/1-race exhaustion as "(race-or-other)" and drop the timeout from
# the durable ledger — discarding exactly the signal this change exists to
# preserve. The printed breakdown above still reports both counts either way;
# this only decides which reason the caller records.
if [ "$FAIL_TIMEOUT" -gt 0 ] \
  && [ "$FAIL_TIMEOUT" -ge "$FAIL_RACE" ] \
  && [ "$FAIL_TIMEOUT" -ge "$FAIL_OTHER" ]; then
  exit 3
fi
exit 1
