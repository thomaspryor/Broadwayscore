#!/usr/bin/env bash
# refresh-thread-checkout.sh <checkout>: keep an open project thread on the current rules (BRO-10034).
# A project thread runs its hooks from the checkout made when the thread started. Threads stay open for days, so a rule
# or gate landed later never reached them (Dec 27: a thread from Dec 16 was still on Dec 16's gates).
# home-hook-runner.sh starts this in the background, at most every 30 minutes, in project threads only.
# Fast-forward only, so a checkout with commits of its own is left alone. A local edit is never lost: git refuses the merge when one overlaps, and the only files
# moved out of the way are append-only logs (merge=union), whose own new lines are put back afterwards.
# A hook newly REGISTERED in settings.json still needs scripts/install-home-claude-config.js; this updates hook contents.
# Off: THREAD_CHECKOUT_REFRESH_DISABLED=1. Result of the last run: <git dir>/bsc-refresh.
set -u
R="${1:?checkout}"
[ "${THREAD_CHECKOUT_REFRESH_DISABLED:-}" = 1 ] && exit 0
G="$(git -C "$R" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || exit 0
find "$G/bsc-refresh.lock" -maxdepth 0 -mmin +10 -exec rmdir {} \; 2>/dev/null
mkdir "$G/bsc-refresh.lock" 2>/dev/null || exit 0
save="$(mktemp -d)" || { rmdir "$G/bsc-refresh.lock"; exit 0; }
trap 'rm -rf "$save"; rmdir "$G/bsc-refresh.lock" 2>/dev/null' EXIT
done_() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$1" > "$G/bsc-refresh"; exit 0; }
touch "$G/bsc-refresh"

# Threads start on a detached HEAD or their own empty branch, so the test is "nothing of its own", not the branch name.
for d in rebase-merge rebase-apply BISECT_LOG MERGE_HEAD CHERRY_PICK_HEAD; do [ ! -e "$G/$d" ] || done_ "skipped: $d in progress"; done
timeout 90 git -C "$R" fetch -q origin main 2>/dev/null || done_ "skipped: fetch failed"
git -C "$R" merge -q --ff-only origin/main >/dev/null 2>&1 && done_ "current: $(git -C "$R" rev-parse --short HEAD)"

# Refused. Only go on when every changed file is an append-only log with nothing but added lines.
git -C "$R" merge-base --is-ancestor HEAD origin/main 2>/dev/null || done_ "skipped: local commits"
n=0
while IFS= read -r f; do
  [ "$(git -C "$R" check-attr merge -- "$f" | sed 's/.*: //')" = union ] || done_ "skipped: local edit in $f"
  git -C "$R" diff HEAD --numstat -- "$f" | awk '$2 != 0 {exit 1}' || done_ "skipped: rewritten lines in $f"
  n=$((n + 1)); printf '%s' "$f" > "$save/$n.name"
  git -C "$R" diff HEAD --no-ext-diff --unified=0 -- "$f" | sed -n '/^@@/,$p' | sed -n 's/^+//p' > "$save/$n.lines"
done < <(git -C "$R" -c core.quotePath=false diff HEAD --name-only)
[ "$n" -gt 0 ] || done_ "skipped: merge refused"
for i in $(seq 1 "$n"); do git -C "$R" checkout -q HEAD -- "$(cat "$save/$i.name")"; done
git -C "$R" merge -q --ff-only origin/main >/dev/null 2>&1; rc=$?
for i in $(seq 1 "$n"); do cat "$save/$i.lines" >> "$R/$(cat "$save/$i.name")"; done
[ "$rc" = 0 ] && done_ "current: $(git -C "$R" rev-parse --short HEAD) (kept $n local log(s))"
done_ "skipped: merge refused"
