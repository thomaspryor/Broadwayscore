#!/usr/bin/env bash
# push-stagger.sh — deterministic start slots for parallel shard pushes (BRO-9632).
#
# N shard runs dispatched within seconds each push bookkeeping to main. Each
# push attempt (ls-remote + fetch + ref update) takes tens of seconds, longer
# than main's gap between commits during the burst, so every shard lost every
# race (api-fallback-exhausted x3, retries-exhausted x3 on 2026-12-19). More
# attempts do not help; fewer simultaneous writers do. A shard waits
# slot * PUSH_STAGGER_STEP_SEC before its push so shards land one after another.
# Stopgap: the structural fix is fewer writers (per-shard ledger + one finalize).
#
#   push_stagger_seconds <slot> [step_sec] [cap_sec]  -> prints seconds to wait
#   push_stagger_sleep   <slot>                       -> sleeps that long
# Non-numeric/empty slot (not a shard run) -> 0. Pure, safe to source in tests.

push_stagger_seconds() {
  local slot="${1:-}" step="${2:-${PUSH_STAGGER_STEP_SEC:-30}}" cap="${3:-${PUSH_STAGGER_CAP_SEC:-300}}" n
  case "$slot" in ''|*[!0-9]*) echo 0; return 0 ;; esac
  case "$step" in ''|*[!0-9]*) step=30 ;; esac
  case "$cap" in ''|*[!0-9]*) cap=300 ;; esac
  # Wrap slots around the cap window (shards 0..9 get distinct waits, 10 reuses
  # 0's) instead of clamping, so shards past the window do not all collide at the cap.
  if [ "$((10#$step))" -gt 0 ] && [ "$((10#$cap))" -ge "$((10#$step))" ]; then
    n=$(( (10#$slot % (10#$cap / 10#$step + 1)) * 10#$step ))
  else
    n=0
  fi
  echo "$n"
}

push_stagger_sleep() {
  local n; n="$(push_stagger_seconds "$@")"
  if [ "$n" -gt 0 ]; then
    echo "push-stagger: shard slot ${1} waits ${n}s before pushing (BRO-9632)" >&2
    sleep "$n"
  fi
}
