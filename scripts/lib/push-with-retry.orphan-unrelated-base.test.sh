#!/usr/bin/env bash
# BRO-8968. collect-review-texts' final push died twice a week on
# "Refusing to push: an outgoing commit has NO parent" with no orphan anywhere:
# the local origin/main shared no merge-base with HEAD, so
# `rev-list origin/main..HEAD` listed the whole ~364k-commit history, overflowed
# execFileSync's 1 MB buffer, check-orphan-commits.js exited 2, and
# assert_no_orphan_commit treated every non-zero exit as an orphan.
#
# Case 1: origin/main points at a foreign commit -> refresh + push succeeds.
# Case 2: a genuinely rootless HEAD (task #209) is still refused.
# Run: bash scripts/lib/push-with-retry.orphan-unrelated-base.test.sh
set -uo pipefail
export PUSH_FAILURE_LOG="${PUSH_FAILURE_LOG:-/dev/null}"
export DISK_PREFLIGHT_FLOOR_GB=0
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PUSH="$SCRIPT_DIR/push-with-retry.sh"
FAIL=0
ok()  { echo "PASS: $1"; }
bad() { echo "FAIL: $1"; FAIL=1; }
EMPTY_TREE=4b825dc642cb6eb9a060e54bf8d69288fbee4904

W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
cd "$W"
git init -q --bare -b main remote.git
git clone -q remote.git a 2>/dev/null
git -C a config user.email t@t; git -C a config user.name t
cd a
echo base > f.txt; git add -A; git commit -qm base; git push -q origin HEAD:main
echo more > g.txt; git add -A; git commit -qm local

# Case 1: foreign remote-tracking ref.
FOREIGN=$(git commit-tree "$EMPTY_TREE" -m foreign </dev/null)
git update-ref refs/remotes/origin/main "$FOREIGN"
bash "$PUSH" 3 main >out1.log 2>&1; rc=$?
[ $rc -eq 0 ] && ok "case1: push succeeds after refreshing a foreign origin/main" || { bad "case1: push rc=$rc"; tail -15 out1.log; }
grep -q "share no merge-base before the orphan check" out1.log && ok "case1: premise (no-merge-base path ran)" || bad "case1: premise not met"
[ "$(git -C ../remote.git rev-parse main)" = "$(git rev-parse HEAD)" ] && ok "case1: remote main is HEAD" || bad "case1: remote main not updated"

# Case 2: rootless HEAD must still be refused.
ROOTLESS=$(git commit-tree "$(git rev-parse HEAD^{tree})" -m rootless </dev/null)
git reset -q --hard "$ROOTLESS"
bash "$PUSH" 3 main >out2.log 2>&1; rc=$?
[ $rc -ne 0 ] && grep -q "Refusing to push" out2.log && ok "case2: rootless HEAD still refused" || { bad "case2: rootless HEAD not refused (rc=$rc)"; tail -15 out2.log; }
[ "$(git -C ../remote.git rev-parse main)" != "$ROOTLESS" ] && ok "case2: remote untouched" || bad "case2: rootless commit reached remote"

# Case 3: refresh cannot run (remote unreachable) -> refused as "cannot verify", not as an orphan.
git reset -q --hard "$(git -C ../remote.git rev-parse main)"
echo c3 > h.txt; git add -A; git commit -qm c3
git update-ref refs/remotes/origin/main "$FOREIGN"
git remote set-url origin "$W/does-not-exist.git"
bash "$PUSH" 1 main >out3.log 2>&1; rc=$?
[ $rc -ne 0 ] && grep -q "cannot verify HEAD's ancestry" out3.log && ! grep -q "outgoing commit has NO parent" out3.log \
  && ok "case3: failed refresh refused with an accurate reason" || { bad "case3: rc=$rc"; tail -15 out3.log; }

exit $FAIL
