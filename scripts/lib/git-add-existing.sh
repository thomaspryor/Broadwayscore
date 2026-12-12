#!/usr/bin/env bash
# Stage each pathspec INDEPENDENTLY so a missing one can't abort the whole add.
#
# WHY: `git add A B C` is atomic on pathspec-match failure — if ANY of A/B/C
# matches no file, git add exits 128 and stages NONE of them. In CI commit steps
# this is almost always masked by `2>/dev/null || true`, so a single conditionally
# -written file (first run, feature-flag off, no-change run) silently drops EVERY
# file in that step. This broke opening-night poller backoff + the SERP-session
# ledger for ~1.5 days (2026-06-06 fix). See memory/feedback_silent_git_add_failures.md.
#
# This helper adds each path on its own, skipping ones that don't exist, and never
# fails — so it's safe under `set -e` and behind the usual `|| true`.
#
# Usage:  bash scripts/lib/git-add-existing.sh [--force] PATH [PATH ...]
#   --force / -f : pass through to `git add` (for intentionally-gitignored outputs)
#   --stage-deletions / -d : a path that is MISSING from the working tree but still
#       tracked is staged as a deletion (`git rm --cached`). Opt-in, because most
#       callers treat "missing" as "this run did not write it" and must not delete.
#       Use it for files the run is meant to remove (BRO-9017 item 1: the batch
#       progress file was deleted on finish but the deletion never committed, so
#       every Saturday resumed from a stale copy).
# Globs are expanded by the CALLER's shell; an unmatched literal pattern fails the
# `-e` test and is skipped, so `… public/data/shows/*.social.json` is safe with 0 matches.
set +e

FORCE=""
STAGE_DELETIONS=""
while [ "$1" = "--force" ] || [ "$1" = "-f" ] || [ "$1" = "--stage-deletions" ] || [ "$1" = "-d" ]; do
  case "$1" in
    --force|-f) FORCE="--force" ;;
    *) STAGE_DELETIONS="1" ;;
  esac
  shift
done

for p in "$@"; do
  if [ -e "$p" ]; then
    git add $FORCE -- "$p"
  elif [ -n "$STAGE_DELETIONS" ] && git ls-files --error-unmatch -- "$p" >/dev/null 2>&1; then
    git rm --cached --quiet -- "$p"
  fi
done

# Never propagate a non-zero status — staging here is always best-effort.
exit 0
