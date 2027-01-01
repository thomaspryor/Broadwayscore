#!/usr/bin/env bash
# pre-push-land-preflight.sh — PreToolUse hook on Bash (BRO-4593).
#
# Blocks `git push … land/<name>` when land.yml would refuse it anyway: the
# land rebase onto origin/main conflicts (a conflict resolved inside a merge
# of main comes back once the rebase drops the merge), or a test file the
# branch added/deleted is not (un)registered in the test manifests. Each such
# refusal costs a ~30-minute land cycle; this check takes 1s + 1-3 min of fast tests (BRO-7150).
#
# All logic lives in scripts/lib/land-preflight.mjs (tested by
# tests/unit/land-preflight.test.mjs). This wrapper only feeds it the hook
# JSON. It fails open: any error, a missing node, or the lib missing exits 0.
# Kill switch: LAND_PREFLIGHT_DISABLE=1 in the hook environment (settings env).
# Per-push bypass: `# NO-LAND-PREFLIGHT: <reason, 15+ chars>` in the command.
# Every verdict is appended to <main checkout>/.claude/land-preflight.jsonl.

command -v node >/dev/null 2>&1 || exit 0

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LIB="$HERE/../../scripts/lib/land-preflight.mjs"
[ -f "$LIB" ] || exit 0

input=$(cat)
# Cheap pre-filter: most Bash calls are not land pushes; skip node entirely.
case "$input" in
  *push*land/*) ;;
  *) exit 0 ;;
esac

# Stock macOS has no `timeout`; fall back to gtimeout, then to no wrapper
# (settings.json's 280s still bounds it). 260s fits the BRO-7150 fast tests (2x80s + setup).
if command -v timeout >/dev/null 2>&1; then TO=(timeout 260)
elif command -v gtimeout >/dev/null 2>&1; then TO=(gtimeout 260)
else TO=()
fi
# stderr: block message (exit 2). stdout: advisory warnings as additionalContext
# (BRO-6083). Builtins only: the macOS test's PATH is node, git, bash, cat, dirname.
out=$(printf '%s' "$input" | "${TO[@]}" node "$LIB" --hook)
rc=$?
[ "${LAND_PREFLIGHT_DISABLE:-0}" = "1" ] && exit 0 # never blocks; node ran only to clear a leftover push-time ticket (BRO-10044)
if [ "$rc" -eq 2 ]; then
  # BRO-7849: every other land requirement in one list, so the next push is not blocked by the next gate (report-only; errors print nothing).
  _LR="$HERE/../../scripts/land-ready.mjs"
  if [ -f "$_LR" ]; then
    printf '%s\n' "--- land checklist (npm run land:ready for the full run) ---" >&2
    "${TO[@]}" node "$_LR" --hook --no-judge 2>/dev/null >&2 || true
  fi
  exit 2
fi
[ -n "$out" ] && printf '%s\n' "$out"
exit 0
