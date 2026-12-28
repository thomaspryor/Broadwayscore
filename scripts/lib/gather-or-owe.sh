#!/usr/bin/env bash
# gather-or-owe.sh <show,ids> (BRO-10035): gather newly added shows now. When that does not start,
# because both gather-reviews slots are taken or the dispatch failed, record them on main in
# data/audit/owed-gathers/ so historical-backfill.yml gathers them later. Workflow use only (it commits and pushes).
set -euo pipefail
SHOWS="$1"
N=$(printf '%s\n' "$SHOWS" | tr ',' '\n' | grep -c .)
JOBS=$(( N < 10 ? N : 10 ))
if node scripts/capped-workflow-dispatch.js --workflow=gather-reviews.yml -f shows="$SHOWS" -f parallel_jobs="$JOBS" -f max_tier=3; then exit 0; fi

save_owed() {
  node scripts/owed-gathers.js --add="$SHOWS" || return 1
  git add data/audit/owed-gathers || return 1
  git -c user.name="github-actions[bot]" -c user.email="github-actions[bot]@users.noreply.github.com" \
    commit -q -m "data: owe a review gather for $N added show(s) [skip ci]" -- data/audit/owed-gathers || return 1
  bash scripts/lib/push-with-retry.sh || return 1
}

if ! save_owed; then
  # The data is live by now, so rerunning the calling workflow would find nothing to add and gather nothing.
  echo "::error::The gather did not start and the owed list was not saved. Rerunning will NOT gather; run: node scripts/capped-workflow-dispatch.js --workflow=gather-reviews.yml --wait-min=9 -f shows=\"$SHOWS\" -f parallel_jobs=$JOBS -f max_tier=3"
  exit 1
fi
echo "::notice::The gather did not start; $N show(s) are on the owed list, which historical-backfill.yml works through."
