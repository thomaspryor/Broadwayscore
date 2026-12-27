#!/usr/bin/env bash
# push-api-retry-budget.sh — pure helper, sourced by push-with-retry.sh.
#
# api_fallback_max_retries <remaining_sec> <git_net_timeout_sec>
#   Prints how many attempts push-via-git-api.sh (the Git Data API fallback)
#   gets by default, scaled to the caller's remaining wall-clock budget.
#
# Tight budgets keep the old caps (task #1847): under 3 op-timeouts left -> 2,
# under 9 -> 4. A roomy budget used to get a flat 6, which is the bug BRO-4688
# fixes: on a busy main (13 commits in 5 min on 2026-12-17) every fallback
# attempt lost the ref race, the loop stopped at 6 after ~70s, and the job
# threw away 17 committed files with ~760s of its 900s PUSH_DEADLINE_SEC
# unused (Audit Aggregator Review Gap run 50106646191; same signature in
# Collect Review Texts and Opening Night Poller that day). The fallback
# already stops at the deadline it is handed (BRO-2824) and clamps each op to
# the time left (BRO-3125), so the deadline is the real bound. Above the 9x
# tier the count now grows with the budget: one attempt per op-timeout left,
# at least 6, capped at 20 so a misconfigured huge deadline cannot spin.
#
# No side effects, no globals: safe to source from tests.

api_fallback_max_retries() {
  local remaining="${1:-0}" net="${2:-90}" n
  case "$remaining" in ''|*[!0-9]*) remaining=0 ;; *) remaining=$((10#$remaining)) ;; esac
  case "$net" in ''|*[!0-9]*) net=90 ;; *) net=$((10#$net)) ;; esac
  [ "$net" -lt 1 ] && net=90
  if [ "$remaining" -lt $(( net * 3 )) ]; then
    echo 2
    return 0
  fi
  if [ "$remaining" -lt $(( net * 9 )) ]; then
    echo 4
    return 0
  fi
  n=$(( remaining / net ))
  [ "$n" -lt 6 ] && n=6
  [ "$n" -gt 20 ] && n=20
  echo "$n"
}
