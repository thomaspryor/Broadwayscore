#!/usr/bin/env bash
# Integration test for the pre-push conflict-marker guard in push-with-retry.sh.
# Sets up a throwaway git repo, stages a file containing a git conflict marker, runs
# push-with-retry.sh, and asserts it ABORTS with the conflict-marker error before any
# real push — the root-cause fix for the committed-marker corruption that broke
# validate-review-texts (Notion 38e637c5). Also asserts a clean staged file passes the
# guard. Run: bash scripts/lib/push-with-retry.conflict-marker.test.sh
set -uo pipefail
# BRO-2664: no case may append to the real data/audit/push-retry-failures.jsonl
# (push-with-retry.sh logs failures there in CI). The script only appends
# (>>), so /dev/null is safe; cases that read the log set their own path.
export PUSH_FAILURE_LOG="${PUSH_FAILURE_LOG:-/dev/null}"
# BRO-6592: keep the host disk preflight (a ~220s worktree GC when the Mac is
# under 5GB free) out of timing-sensitive cases.
export DISK_PREFLIGHT_FLOOR_GB=0

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PUSH_SCRIPT="$SCRIPT_DIR/push-with-retry.sh"
fail=0

setup_repo() {
  local dir="$1"
  git -C "$dir" init -q
  git -C "$dir" config user.email t@t.t
  git -C "$dir" config user.name t
  git -C "$dir" commit -q --allow-empty -m init
}

# --- Case 1: staged file WITH a conflict marker must be rejected ---
TMP1=$(mktemp -d)
trap 'rm -rf "$TMP1" "${TMP2:-}"' EXIT
setup_repo "$TMP1"
printf '{\n<<<<<<<< HEAD:_pending/relics-west-end-2026/times-uk--61f17567.json\n  "showId": "relics-west-end-2026"\n}\n' > "$TMP1/review.json"
git -C "$TMP1" add review.json
# Run the guard from inside the repo. The guard runs before any push attempt, so a
# missing remote does not mask it. Capture combined output + exit code.
out=$( cd "$TMP1" && bash "$PUSH_SCRIPT" 1 main 2>&1 ); code=$?
if [ "$code" -ne 1 ]; then
  echo "FAIL[1]: expected exit 1 on conflict-marker file, got $code"; fail=1
elif ! grep -q "unresolved git conflict markers" <<<"$out"; then
  echo "FAIL[1]: exit 1 but missing conflict-marker error message. Output:"; echo "$out"; fail=1
else
  echo "PASS[1]: conflict-marker file rejected before push"
fi

# --- Case 2: clean staged file passes the guard (PUSH_SKIP would mask it; we instead
#     assert the guard message is ABSENT — the push then fails on the bogus remote,
#     which is fine; we only care that the guard did not fire) ---
TMP2=$(mktemp -d)
setup_repo "$TMP2"
printf '{\n  "showId": "relics-west-end-2026",\n  "score": 88\n}\n' > "$TMP2/review.json"
git -C "$TMP2" add review.json
out2=$( cd "$TMP2" && bash "$PUSH_SCRIPT" 1 main 2>&1 ); code2=$?
if grep -q "unresolved git conflict markers" <<<"$out2"; then
  echo "FAIL[2]: guard false-positived on a clean file. Output:"; echo "$out2"; fail=1
else
  echo "PASS[2]: clean file passed the conflict-marker guard"
fi

# --- Cases 3-6 (BRO-10459 follow-up): a clone far behind main. The scan must see
#     only what this push adds, through a list file, never every path main changed. ---
TMP3=$(mktemp -d)
trap 'rm -rf "$TMP1" "${TMP2:-}" "${TMP3:-}"' EXIT
mkdir -p "$TMP3/bin" "$TMP3/repo"
REAL_NODE=$(command -v node)
# Records each conflict-markers.js call; CM_STUB_RC makes the scan itself fail.
cat > "$TMP3/bin/node" <<STUB
#!/usr/bin/env bash
case "\$1" in
  */conflict-markers.js)
    echo "ARGS \${*:2}" >> "$TMP3/calls"
    for a in "\$@"; do case "\$a" in --files-from=*) cat "\${a#--files-from=}" >> "$TMP3/seen";; esac; done
    [ -z "\${CM_STUB_RC:-}" ] || exit "\$CM_STUB_RC" ;;
esac
exec "$REAL_NODE" "\$@"
STUB
chmod +x "$TMP3/bin/node"
setup_repo "$TMP3/repo"
G() { git -C "$TMP3/repo" "$@"; }
G branch -M main
echo old > "$TMP3/repo/theirs-1.json"; echo old > "$TMP3/repo/theirs-2.json"; G add .; G commit -qm base
base=$(G rev-parse HEAD)
echo new > "$TMP3/repo/theirs-1.json"; echo new > "$TMP3/repo/theirs-2.json"; G commit -qam "main moves on"
G update-ref refs/remotes/origin/main HEAD
G reset -q --hard "$base"
echo '{}' > "$TMP3/repo/mine.json"; G add .; G commit -qm mine
mine=$(G rev-parse HEAD)
run3() { rm -f "$TMP3/calls" "$TMP3/seen"; out3=$( cd "$TMP3/repo" && PATH="$TMP3/bin:$PATH" bash "$PUSH_SCRIPT" 1 main 2>&1 ); code3=$?; }

run3
if [ "$(sort -u "$TMP3/seen" 2>/dev/null)" != "mine.json" ] || grep -q 'ARGS .*mine.json' "$TMP3/calls"; then
  echo "FAIL[3]: the scan must get only mine.json, through --files-from. calls: $(cat "$TMP3/calls" 2>/dev/null) seen: $(cat "$TMP3/seen" 2>/dev/null)"; fail=1
else
  echo "PASS[3]: a clone behind main scans only its own outgoing file, by list file"
fi

export CM_STUB_RC=124; run3; unset CM_STUB_RC
if [ "$code3" -ne 1 ] || ! grep -q "did not finish (exit 124)" <<<"$out3" || grep -q "unresolved git conflict markers" <<<"$out3" || [ "$(G rev-parse HEAD)" != "$mine" ]; then
  echo "FAIL[4]: a scan that fails must refuse without blaming a marker or moving HEAD (exit $code3). Output:"; echo "$out3"; fail=1
else
  echo "PASS[4]: a failed scan refuses, names itself, and leaves HEAD alone"
fi

printf '<<<<<<< HEAD\nx\n>>>>>>> other\n' > "$TMP3/repo/mine.json"; G commit -qam "bad merge"
run3
if [ "$code3" -ne 1 ] || ! grep -q "unresolved git conflict markers" <<<"$out3"; then
  echo "FAIL[5]: a committed marker must still be refused on a clone behind main (exit $code3)"; fail=1
else
  echo "PASS[5]: a committed marker is still refused on a clone behind main"
fi

# No merge base (what a shallow clone looks like): the two-dot fallback still sees it.
G update-ref refs/remotes/origin/main "$(G commit-tree -m unrelated "$(G rev-parse "$base^{tree}")")"
run3
if [ "$code3" -ne 1 ] || ! grep -q "unresolved git conflict markers" <<<"$out3"; then
  echo "FAIL[6]: with no merge base the guard must fall back, not go blind (exit $code3). Output:"; echo "$out3"; fail=1
else
  echo "PASS[6]: no merge base falls back to the two-dot list"
fi

if [ "$fail" -ne 0 ]; then
  echo "conflict-marker guard test: FAILED"; exit 1
fi
echo "conflict-marker guard test: OK"
