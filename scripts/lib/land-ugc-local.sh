#!/usr/bin/env bash
# land-ugc-local.sh (BRO-10315) — one UGC browser suite from test-ugc.yml against
# a local build of the tree being landed, judged against origin/main.
#
# Runs on land.yml's rebased tip. Green tip: one build. Red tip: builds BASE too
# and reports only the tests the branch newly breaks (land-gate-delta.js, the
# same judgement as e2e-local). Exit 0 = nothing new; non-zero = new failures or
# the tip's run did not complete. Whether that refuses the land is land.yml's call.
#
# env: UGC_SUITE (visual|signed-in), BASE, DEPS_CHANGED, E2E_LOCAL_FEATURES,
#      LAND_STRICT_GATES, plus whatever the suite's build and specs read.
# usage: bash scripts/lib/land-ugc-local.sh <outdir>
set -euo pipefail

OUT="${1:?usage: land-ugc-local.sh <outdir>}"
mkdir -p "$OUT"; OUT=$(cd "$OUT" && pwd)
: "${UGC_SUITE:?}" "${BASE:?}"
ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT"

# Stage the tip's harness: the base checkout below replaces the tree. All of
# scripts/lib, because land-gate-delta.js requires many sibling modules.
H="$OUT/harness"; mkdir -p "$H"
cp scripts/lib/*.js scripts/lib/*.sh "$H/"
node "$H/land-gate-delta.js" --help > /dev/null
E2E_LOCAL_SPECS=$(node "$H/ugc-land-gate.js" specs "$UGC_SUITE" .github/workflows/test-ugc.yml)
export E2E_LOCAL_SPECS E2E_LOCAL_TIMEOUT="${E2E_LOCAL_TIMEOUT:-1200}"

bash "$H/land-e2e-local.sh" "$OUT/branch"
# The base run reuses test-results/: keep the tip's *-actual.png for the fix.
if [ -d test-results ]; then cp -r test-results "$OUT/branch-test-results"; fi

if [ "$(cat "$OUT/branch/e2e-local.exit")" = "0" ]; then
  echo "ugc-local ($UGC_SUITE): green on the branch"; exit 0
fi

if [ "${LAND_STRICT_GATES:-}" != "1" ]; then
  # Keep the private core data (checkout-core-data overwrote tracked data files).
  KEEP="$OUT/core-keep"; mkdir -p "$KEEP"
  git diff HEAD --name-only -- data/ > "$OUT/core-keep.list"
  while IFS= read -r f; do
    if [ -f "$f" ]; then mkdir -p "$KEEP/$(dirname "$f")"; cp -p "$f" "$KEEP/$f"; fi
  done < "$OUT/core-keep.list"
  git checkout --force --detach "$BASE"
  (cd "$KEEP" && find . -type f -print0 | xargs -0 -r cp -p --parents -t "$ROOT")
  if [ "${DEPS_CHANGED:-}" = "true" ]; then
    npm ci --prefer-offline --no-audit --no-fund
    npx --no-install playwright install chromium   # base may pin another Playwright
  fi
  E2E_LOCAL_PORT=3458 bash "$H/land-e2e-local.sh" "$OUT/base"
fi

rc=0
LAND_E2E_BROWSER_BLOCKING=1 node "$H/land-gate-delta.js" --gates e2e-local \
  --base-dir "$OUT/base" --branch-dir "$OUT/branch" \
  --summary-file "${GITHUB_STEP_SUMMARY:-$OUT/summary.md}" || rc=$?
# The delta subtracts base from branch, so a build or timeout failure on both
# sides cancels out. A tip that never ran its tests is never a pass (BRO-7101).
INFRA=$(grep -E '^::error::e2e-local gate failed: .+ \(exit [0-9]+\)$' "$OUT/branch/e2e-local.log" 2>/dev/null | grep -v ' > ' | head -1 || true)
if [ -n "$INFRA" ]; then
  echo "ugc-local ($UGC_SUITE): the branch's run did not complete (${INFRA#::error::})"; rc=1
fi
# Nor is a tip whose report hides tests (global error, interrupted), even when
# main has a failing test of its own to subtract.
if ! WHY=$(node "$H/ugc-land-gate.js" complete "$OUT/branch/e2e-local.json"); then
  echo "ugc-local ($UGC_SUITE): the branch's run is incomplete (${WHY})"; rc=1
fi
exit "$rc"
