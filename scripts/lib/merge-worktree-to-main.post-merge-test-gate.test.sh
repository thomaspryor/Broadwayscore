#!/usr/bin/env bash
#
# Fault-injection test for merge-worktree-to-main.sh's post-merge TEST floor
# (task #1149).
#
# THE BUG THIS PINS: the script had a post-merge SYNTAX floor (`node --check`)
# but nothing that runs TESTS against the merged tree. Reproduced 2026-08-09:
# a worktree branched from origin/main, another session's commit (a
# scripts/lib/ helper + its colocated contract test) landed on origin
# afterward, the worktree session's own pre-merge test runs were green
# because that test didn't exist yet at the branch point, this script merged
# origin in and pushed, and CI went red minutes later on the newly-merged
# contract test. Running the full suite BEFORE the merge cannot catch this
# class — the colliding test only exists WITH the merge.
#
# This fixture reproduces the exact shape: origin gains a new colocated test
# with a tightened contract AFTER the worktree branch forked; the branch
# independently touches the same scripts/lib/ helper without knowing about
# the new contract. Mirrors the structure of
# merge-worktree-to-main.content-drop.test.sh: real git repos in a temp dir,
# the real script run against a real bare "origin".
#
# Cases:
#   1. merged tree FAILS the newly-landed contract test -> refuse: exit non-
#      zero, nothing pushed, branch merge stays local (not silently dropped)
#   2. merged tree PASSES -> proceeds normally (exit 0, pushed)
#
# Run: bash scripts/lib/merge-worktree-to-main.post-merge-test-gate.test.sh

set -uo pipefail
export LAND_LEGACY_DIRECT=1   # BRO-3873 step 4: this fixture exercises the legacy direct merge+push path
export MERGE_SCRIPT_NO_REEXEC=1   # test THIS copy; the origin/main version check fetches the real remote (30 s stall in CI, 2026-09-24)

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$REPO_ROOT/scripts/merge-worktree-to-main.sh"
GATE="$REPO_ROOT/scripts/lib/merge-post-merge-test-gate.js"
[ -f "$SCRIPT" ] || { echo "FAIL: $SCRIPT not found"; exit 1; }
[ -f "$GATE" ] || { echo "FAIL: $GATE not found"; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# BRO-2751: this test is now registered in CI, so it runs on machines whose
# ambient git config nobody controls. commit.gpgsign=true, a global
# core.hooksPath, gpg.format=ssh or a commit template all make the fixture
# commits below fail for reasons that have nothing to do with the gate under
# test, and the failure would read as "the post-merge gate is broken". Pin the
# fixtures to a hermetic config instead of inheriting one. Local identity is
# still set per-clone below; these two only remove what the host might add.
# git >= 2.32 honours these; on anything older they are ignored, which leaves
# the previous (inherited-config) behaviour rather than breaking.
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_CONFIG_SYSTEM=/dev/null

PASS=0; FAIL=0
ok()  { echo "  ✓ $*"; PASS=$((PASS + 1)); }
bad() { echo "  ✗ $*"; FAIL=$((FAIL + 1)); }

# Build: bare origin + a "main" clone (where the script runs). $1 = case name,
# $2 = the value dummy.test.mjs asserts foo() equals (1 = matches the
# branch's foo(), which still returns 1; 2 = the tightened contract the
# branch never saw).
setup() {
  local name="$1" expect="$2" d="$TMP/$1"
  rm -rf "$d"; mkdir -p "$d"

  git init --bare -q -b main "$d/origin.git"
  # Global config is /dev/null, so turn off the detached auto-maintenance
  # receive-pack would run in the bare origin during rm -rf (BRO-4749).
  for kv in gc.auto=0 gc.autoDetach=false maintenance.auto=false receive.autogc=false; do
    git -C "$d/origin.git" config "${kv%%=*}" "${kv#*=}"
  done

  git clone -q "$d/origin.git" "$d/main"
  git -C "$d/main" config user.email t@t.t
  git -C "$d/main" config user.name t

  # Fixture repo needs the real script + the real gate module it calls.
  mkdir -p "$d/main/scripts/lib"
  cp "$SCRIPT" "$d/main/scripts/merge-worktree-to-main.sh"
  cp "$GATE" "$d/main/scripts/lib/"
  # tap-failure-parser.js: hard require() of merge-post-merge-test-gate.js
  # (card #1433's baseline-diff TAP parsing), not optional like
  # acceptance-check-core.js — must be present in any real deployment.
  cp "$REPO_ROOT/scripts/lib/tap-failure-parser.js" "$d/main/scripts/lib/"
  # The gate requires this for describeExit()'s spawn-error text (BRO-2874).
  # Load-bearing: with this cp removed, the gate dies with MODULE_NOT_FOUND in
  # the scratch repo and this harness drops to 6 passed / 2 failed (measured, not
  # assumed — a review predicted it would still score GREEN and that was wrong).
  # Any future sibling require() of the gate needs its own cp line here.
  cp "$REPO_ROOT/scripts/lib/exec-error-detail.js" "$d/main/scripts/lib/"
  # exec-error-detail.js clips via pii-scan.js clipRedacted() (BRO-9050).
  cp "$REPO_ROOT/scripts/lib/pii-scan.js" "$d/main/scripts/lib/"
  # scopedTestTmpdir() for the per-run throwaway TMPDIR (BRO-8179).
  cp "$REPO_ROOT/scripts/lib/tmpdir-for-tests.js" "$d/main/scripts/lib/"
  # readTsxManifest() for the tsx-manifest skip in selectTestFiles (BRO-4842).
  cp "$REPO_ROOT/scripts/lib/autonomous-checks.js" "$d/main/scripts/lib/"
  # nodeUnitTestsForTree() for workflow-guard discovery (BRO-2483).
  cp "$REPO_ROOT/scripts/lib/unit-test-collection.js" "$d/main/scripts/lib/"
  cp "$REPO_ROOT/scripts/lib/push-mutex.sh" "$d/main/scripts/lib/"
  # Stub the unrelated range-scoped push-audit gate (own coverage elsewhere;
  # a real run here would abort before reaching the check this test targets).
  printf '#!/usr/bin/env bash\ncat >/dev/null 2>&1 || true\nexit 0\n' \
    > "$d/main/scripts/lib/run-push-audits.sh"
  chmod +x "$d/main/scripts/lib/run-push-audits.sh"

  cat > "$d/main/scripts/lib/dummy-helper.js" <<'JS'
'use strict';
function foo() { return 1; }
module.exports = { foo };
JS
  git -C "$d/main" add -A
  git -C "$d/main" commit -qm "base"
  git -C "$d/main" push -q origin main

  # Our worktree branch forks HERE and independently touches the SAME helper
  # (a real edit, unrelated to the contract that's about to land on origin) —
  # never sees the tightened test because it doesn't exist yet at fork time.
  git -C "$d/main" checkout -q -b feature
  cat > "$d/main/scripts/lib/dummy-helper.js" <<'JS'
'use strict';
// unrelated whitespace/comment touch — foo() still returns 1
function foo() { return 1; }
module.exports = { foo };
JS
  git -C "$d/main" commit -qam "feature: touch dummy-helper.js (unrelated to the contract change)"
  git -C "$d/main" checkout -q main

  # Meanwhile, origin gains the new colocated contract test (the incident's
  # "arrived via origin between fork and merge" commit).
  cat > "$d/main/scripts/lib/dummy-helper.test.mjs" <<JS
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { foo } = require('./dummy-helper.js');
test('foo returns the contracted value', () => {
  assert.equal(foo(), $expect);
});
JS
  git -C "$d/main" add -A
  git -C "$d/main" commit -qm "origin: land contract test expecting foo() === $expect"
  git -C "$d/main" push -q origin main
  # Reset local main back to the ORIGIN-BEFORE-this-commit state so the
  # script's own 'fetch + merge origin/main' step is what pulls it in —
  # exactly reproducing the incident's timing (session's local main is
  # stale; the script's merge is what first sees the new commit).
  git -C "$d/main" reset -q --hard HEAD~1
}

run_script() {
  local d="$TMP/$1"
  (cd "$d/main" && bash scripts/merge-worktree-to-main.sh feature) 2>&1
}

echo "── case 1: merged tree fails the newly-landed contract test (must REFUSE) ──"
setup fail 2
OUT="$(run_script fail)"; RC=$?
echo "$OUT" | sed 's/^/    /'
if [ "$RC" -ne 0 ]; then ok "script exited non-zero (got $RC)"; else bad "script exited 0 — should have refused"; fi
if grep -qi "post-merge test floor" <<<"$OUT"; then ok "failure message names the post-merge test floor"; else bad "no post-merge-test-floor wording in output"; fi
# Not pushed: origin/main must still be at the pre-feature-merge tip.
D="$TMP/fail"
git -C "$D/main" fetch -q origin main
if grep -q "unrelated whitespace" <<<"$(git -C "$D/main" show "origin/main:scripts/lib/dummy-helper.js" 2>/dev/null)"; then
  bad "feature's change landed on origin despite the refusal"
else
  ok "origin/main unchanged — feature's merge was NOT pushed"
fi
# Branch intact: local main still holds the (unpushed) merge locally, i.e. the
# script didn't discard the work — it's sitting in the main worktree for the
# operator to fix, same recovery shape as the syntax floor / push audits.
LOCAL_LOG="$(git -C "$D/main" log --oneline -10 --all 2>&1)"
if grep -qi "feature: touch dummy-helper" <<<"$LOCAL_LOG"; then
  ok "the merge commit is intact locally (not discarded) for the operator to fix"
else
  bad "local main lost the merge — should stay intact per the recovery message"
fi

echo "── case 2: merged tree passes the contract test (must proceed) ──"
setup pass 1
OUT="$(run_script pass)"; RC=$?
echo "$OUT" | sed 's/^/    /'
if [ "$RC" -eq 0 ]; then ok "script exited 0"; else bad "script exited $RC — should have proceeded"; fi
D="$TMP/pass"
git -C "$D/main" fetch -q origin main
if grep -q "unrelated whitespace" <<<"$(git -C "$D/main" show "origin/main:scripts/lib/dummy-helper.js" 2>/dev/null)"; then
  ok "feature's change landed on origin"
else
  bad "feature's change did not reach origin despite a passing merged tree"
fi

echo "── case 3: kill switch (must let the same failing contract through) ──"
setup killswitch 2
OUT="$(cd "$TMP/killswitch/main" && MERGE_SKIP_POST_MERGE_TEST_GATE=1 bash scripts/merge-worktree-to-main.sh feature 2>&1)"; RC=$?
echo "$OUT" | sed 's/^/    /'
if [ "$RC" -eq 0 ]; then ok "kill switch suppresses the gate (exit 0) despite the failing contract test"; else bad "kill switch did not bypass the gate (got $RC)"; fi
if grep -q "MERGE_SKIP_POST_MERGE_TEST_GATE=1" <<<"$OUT"; then ok "skip message names the kill switch"; else bad "no kill-switch skip message in output"; fi

# BRO-3962 regression pin: run the script from a SEPARATE worktree (the
# normal, worktree-first way every session actually invokes it), with a
# deliberately BROKEN copy of the gate sitting in that worktree's own
# scripts/lib/. Every case above runs from $d/main itself, where
# $SCRIPT_DIR == $MAIN_DIR/scripts — that shape can never exercise this bug,
# since the "wrong" and "right" gate file are the same file. Pre-fix, the
# script resolved the gate via $SCRIPT_DIR (wherever merge-worktree-to-main.sh
# itself is checked out) and would have loaded and run the worktree's broken
# stub, refusing the merge outright. Post-fix, it loads $MAIN_DIR's own
# (correct, passing) copy instead and never touches the worktree's stub.
echo "── case 4: gate runs from a job worktree, ignoring a broken gate.js sitting there ──"
setup worktree 1
D="$TMP/worktree"
git -C "$D/main" worktree add -q "$D/jobwt" feature
printf '#!/usr/bin/env node\nprocess.exit(1); // if this ever runs, the fix regressed\n' > "$D/jobwt/scripts/lib/merge-post-merge-test-gate.js"
OUT="$(cd "$D/jobwt" && bash scripts/merge-worktree-to-main.sh feature 2>&1)"; RC=$?
echo "$OUT" | sed 's/^/    /'
if [ "$RC" -eq 0 ]; then ok "script exited 0 — did not load the worktree's broken gate.js"; else bad "script exited $RC — likely loaded the broken worktree copy instead of \$MAIN_DIR's"; fi
git -C "$D/main" fetch -q origin main
if grep -q "unrelated whitespace" <<<"$(git -C "$D/main" show "origin/main:scripts/lib/dummy-helper.js" 2>/dev/null)"; then
  ok "feature's change landed on origin"
else
  bad "feature's change did not reach origin — the broken worktree gate.js likely blocked it"
fi

echo ""
echo "passed: $PASS   failed: $FAIL"
[ "$FAIL" -eq 0 ] || exit 1
