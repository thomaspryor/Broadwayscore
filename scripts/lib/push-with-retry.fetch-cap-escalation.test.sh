#!/usr/bin/env bash
# BRO-9632: a caller cap (GIT_NET_TIMEOUT_SEC=30 in ~40 steps) below what the
# first shallow fetch needs killed EVERY attempt at the same point, so the push
# could never land (Scrape New Aggregators run 52154460252: 7 of 7 rc=124).
# After one fetch timeout the script must raise the cap for later fetches.
#
# A `git` test double makes each fetch take 4s; the caller cap is 2s, the
# escalated cap 30s. Without the fix the push exhausts its retries.
#
# Run: bash scripts/lib/push-with-retry.fetch-cap-escalation.test.sh
set -uo pipefail
export PUSH_FAILURE_LOG="${PUSH_FAILURE_LOG:-/dev/null}"
export DISK_PREFLIGHT_FLOOR_GB=0
PUSH_SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/push-with-retry.sh"
if ! command -v timeout >/dev/null 2>&1 && ! command -v gtimeout >/dev/null 2>&1; then
  echo "SKIP: no timeout binary, so the script applies no cap here"; exit 0
fi
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
gitc() { git -C "$1" "${@:2}"; }

mkdir -p "$TMP/fakebin"
cat > "$TMP/fakebin/git" <<WRAPPER
#!/usr/bin/env bash
for a in "\$@"; do [ "\$a" = fetch ] && { sleep 4; [ -n "\${FAKE_FETCH_ERR:-}" ] && { echo "\$FAKE_FETCH_ERR" >&2; exit 128; }; break; }; done
exec "$(command -v git)" "\$@"
WRAPPER
chmod +x "$TMP/fakebin/git"

git init -q --bare "$TMP/origin.git"
git init -q "$TMP/seed"
printf '{}\n' > "$TMP/seed/a.json"
gitc "$TMP/seed" add -A; gitc "$TMP/seed" commit -q -m seed
gitc "$TMP/seed" branch -M main; gitc "$TMP/seed" push -q "$TMP/origin.git" main
git clone -q --branch main "$TMP/origin.git" "$TMP/runner"
printf '{"c":1}\n' > "$TMP/seed/other.json"
gitc "$TMP/seed" add -A; gitc "$TMP/seed" commit -q -m concurrent
gitc "$TMP/seed" push -q "$TMP/origin.git" main
printf '{"run":1}\n' > "$TMP/runner/data.json"
gitc "$TMP/runner" add -A; gitc "$TMP/runner" commit -q -m "runner commit"

out=$(cd "$TMP/runner" && PATH="$TMP/fakebin:$PATH" GITHUB_ACTIONS=true \
  PUSH_API_FALLBACK_DISABLE=1 PUSH_RESCUE_DISABLE=1 PUSH_SKIP_LEDGER=1 \
  GIT_NET_TIMEOUT_SEC=2 PUSH_FETCH_TIMEOUT_ESCALATED_SEC=30 PUSH_DEADLINE_SEC=90 \
  bash "$PUSH_SCRIPT" 3 main 2>&1); code=$?

fail=0
check() { if eval "$2"; then echo "PASS: $1"; else echo "FAIL: $1"; fail=1; fi; }
check "first fetch was killed at the caller's cap" 'grep -q "fetch(explicit-refspec) FAILED.*rc=124" <<<"$out"'
check "cap raised once" '[ "$(grep -c "fetch cap raised 2s -> 30s" <<<"$out")" = 1 ]'
check "push exited 0" '[ "$code" = 0 ]'
check "both commits are on origin" 'git -C "$TMP/origin.git" show main:data.json >/dev/null 2>&1 && git -C "$TMP/origin.git" show main:other.json >/dev/null 2>&1'

# A stall ended by git's low-speed abort (rc 128) is a timeout too: no bare-form
# second fetch, no switch to the wide bound.
slow_failure() {  # slow_failure <git stderr>: every fetch fails after 4s, low-speed limit 3s
  (cd "$TMP/shallow" && PATH="$TMP/fakebin:$PATH" FAKE_FETCH_ERR="$1" GITHUB_ACTIONS=true PUSH_API_FALLBACK_DISABLE=1 PUSH_RESCUE_DISABLE=1 PUSH_SKIP_LEDGER=1 \
  GIT_LOW_SPEED_TIME=3 GIT_NET_TIMEOUT_SEC=20 PUSH_DEADLINE_SEC=60 bash "$PUSH_SCRIPT" 1 main 2>&1)
}
git clone -q --depth=1 --branch main "file://$TMP/origin.git" "$TMP/shallow"
printf '{"c":2}\n' > "$TMP/seed/other2.json"
gitc "$TMP/seed" pull -q --rebase "$TMP/origin.git" main
gitc "$TMP/seed" add -A; gitc "$TMP/seed" commit -q -m concurrent2; gitc "$TMP/seed" push -q "$TMP/origin.git" main
printf '{"r":2}\n' > "$TMP/shallow/d2.json"; gitc "$TMP/shallow" add -A; gitc "$TMP/shallow" commit -q -m two

out=$(slow_failure "error: RPC failed; curl 28 Operation too slow. Less than 1000 bytes/sec transferred the last 3 seconds")
check "a low-speed stall is handled as a timeout" 'grep -q "Skipping bare-form fallback fetch" <<<"$out" && ! grep -q "fetch(bare-form fallback)\|Escalating to" <<<"$out"'

# A refusal that arrives late is still a refusal: bare form, then the wider bound.
out=$(slow_failure "fatal: no commits selected for shallow requests")
check "a slow refusal is not handled as a timeout" 'grep -q "fetch(bare-form fallback)" <<<"$out" && grep -q "Escalating to" <<<"$out" && ! grep -q "Skipping bare-form fallback fetch" <<<"$out"'

[ "$fail" = 0 ] || sed 's/^/    /' <<<"$out"
exit "$fail"
