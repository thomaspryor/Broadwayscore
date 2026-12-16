#!/usr/bin/env bash
# BRO-8968: the pre-push hook must reject a push to main whose remote tip is not
# in the local object store (certain non-fast-forward) immediately, without
# touching the network (in a CI blob:none partial clone the old path lazy-fetched
# that tip for 50-97s per attempt and push-with-retry.sh ran out of time).
set -uo pipefail
HOOK="$(cd "$(dirname "$0")/../hooks" && pwd)/pre-push"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
cd "$T" && git init -q -b main r && cd r
git config user.email t@t && git config user.name t
echo a > a && git add a && git commit -qm a && A=$(git rev-parse HEAD)
echo b > b && git add b && git commit -qm b && B=$(git rev-parse HEAD)
MISSING=1234567890abcdef1234567890abcdef12345678
REF=refs/heads/main
fail=0
# 1) unknown remote tip -> blocked, fast, with the non-fast-forward message
start=$SECONDS
out=$(printf '%s %s %s %s\n' "$REF" "$B" "$REF" "$MISSING" | bash "$HOOK" origin https://example.invalid/r.git 2>&1); rc=$?
if [ "$rc" -ne 1 ] || ! grep -q "PRE-PUSH BLOCKED: non-fast-forward" <<<"$out"; then echo "FAIL 1: rc=$rc out=$out"; fail=1; fi
[ $((SECONDS - start)) -le 10 ] || { echo "FAIL 1: took $((SECONDS - start))s"; fail=1; }
grep -q "not in this clone yet" <<<"$out" || { echo "FAIL 1: early-exit branch not taken"; fail=1; }
# 2) known ancestor tip (a real fast-forward) -> not blocked by this branch
out=$(printf '%s %s %s %s\n' "$REF" "$B" "$REF" "$A" | bash "$HOOK" origin https://example.invalid/r.git 2>&1)
if grep -qE "not in this clone yet|non-fast-forward" <<<"$out"; then echo "FAIL 2: fast-forward blocked: $out"; fail=1; fi
# 3) shallow repo keeps the old path (tip may sit past the boundary)
cd "$T" && git clone -q --depth 1 "file://$T/r" s 2>/dev/null && cd s
out=$(printf '%s %s %s %s\n' "$REF" "$(git rev-parse HEAD)" "$REF" "$MISSING" | bash "$HOOK" origin x 2>&1)
if grep -q "not in this clone yet" <<<"$out"; then echo "FAIL 3: shallow repo took the early-exit branch"; fail=1; fi
[ "$fail" -eq 0 ] && echo "PASS pre-push-missing-tip (3 cases)"
exit "$fail"
