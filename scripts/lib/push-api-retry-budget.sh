#!/usr/bin/env bash
# push-api-retry-budget.sh — pure helper, sourced by push-with-retry.sh.
#
# api_fallback_max_retries <remaining_sec> <git_net_timeout_sec>
#   Prints how many attempts push-via-git-api.sh (the Git Data API fallback)
#   gets by default, scaled to the caller's remaining wall-clock budget.
#
# The deadline is the real bound, not this count: the fallback stops at the
# deadline it is handed (BRO-2824) and clamps each op to the time left
# (BRO-3125). A count sized for the worst case (every attempt hitting its
# op-timeout) only threw paid-for time away, because a LOST REF RACE costs 3-12s:
#   - BRO-4688 (2026-12-17): a flat 6 ended after ~70s with ~760s unused.
#   - BRO-10088 (2026-12-27): under 3 op-timeouts left got 2 attempts, so 40+
#     batch runs a day (Ingest Review URLs, Gather, Collect) lost two races in
#     ~25s and dropped their spend rows with ~85s of the 240s deadline unused.
# In a batch of N racing jobs only one wins per round, so the unluckiest needs
# about N rounds (14 local jobs, 2026-12-27: at one attempt per 15s two of them
# quit after 20s with 75s left).
# So: one attempt per 5s left, never fewer than the old tiers gave (2 under 3
# op-timeouts, 4 under 9, else one per op-timeout, at least 6), capped at 20 so
# a misconfigured huge deadline cannot spin.
#
# No side effects, no globals: safe to source from tests.

api_fallback_max_retries() {
  local remaining="${1:-0}" net="${2:-90}" n
  case "$remaining" in ''|*[!0-9]*) remaining=0 ;; *) remaining=$((10#$remaining)) ;; esac
  case "$net" in ''|*[!0-9]*) net=90 ;; *) net=$((10#$net)) ;; esac
  [ "$net" -lt 1 ] && net=90
  if [ "$remaining" -lt $(( net * 3 )) ]; then
    n=2
  elif [ "$remaining" -lt $(( net * 9 )) ]; then
    n=4
  else
    n=$(( remaining / net ))
    [ "$n" -lt 6 ] && n=6
  fi
  [ "$n" -lt $(( remaining / 5 )) ] && n=$(( remaining / 5 ))
  [ "$n" -gt 20 ] && n=20
  echo "$n"
}
