#!/usr/bin/env bash
# BRO-7298: a small-fix-lane push owes the owner a live screenshot before closing. Runs BEFORE the self-skip below so the Mac
# (whose master copy differs) and cloud both enforce it; logic in scripts/lib/visual-small-fix.mjs, kill VISUAL_SMALL_FIX_STOP_DISABLED=1.
input=$(cat); _vsf="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd)/scripts/lib/visual-small-fix.mjs"
# BRO-9346: a Claude project thread runs the WHOLE chain (owner, Dec 14 2026: threads skipped review, /what-else, /wrap-up
# and the visual checks his own sessions run). Its Stop comes through stall-stop-bootstrap.sh with VE_ONLY_CODES=<stall
# gates>; that restriction is dropped here, and the input is rewritten so every gate below reads the thread's real
# closing (its post_message texts, ending SAFE TO ARCHIVE on set_thread_resolved, ACTION NEEDED on a decision card,
# no verdict mid-work): scripts/lib/thread-stop-input.mjs. Kill switch THREAD_FULL_STOP_DISABLED=1 (stall-only, as before).
if [ "${CLAUDE_CODE_ENTRYPOINT:-}" = remote_projects ] && [ "${THREAD_FULL_STOP_DISABLED:-0}" != "1" ] && command -v node >/dev/null 2>&1 \
   && [ -f "$(dirname "$_vsf")/thread-stop-input.mjs" ]; then
  unset VE_ONLY_CODES
  _tsi=$(printf '%s' "$input" | timeout 10 node "$(dirname "$_vsf")/thread-stop-input.mjs") && [ -n "$_tsi" ] && input="$_tsi"
  # A mid-work turn (no resolve, no decision card) has no closing verdict to check; the stall gates still judge its prose.
  [ "$(printf '%s' "$input" | jq -r '.thread_midwork // false' 2>/dev/null)" = true ] && export SESSION_STATUS_GATE_DISABLE=1
  # The thread was resolved before Stop ran, so a block must say to reopen it (the coordinator reads resolved as done).
  [ "$(printf '%s' "$input" | jq -r '.thread_resolved // false' 2>/dev/null)" = true ] && _ve_thread_resolved=1
fi
_ve_thread_note() {
  [ "$1" = "2" ] && [ -n "${_ve_thread_resolved:-}" ] && printf '%s\n' "PROJECT THREAD (BRO-9346): you resolved this thread before these checks passed. Reopen it now (set_thread_resolved resolved=false), do the step above, then resolve it again. Do not tell the owner it is done until then." >&2
  return 0
}
trap '_ve_thread_note $?' EXIT
if [ "${VISUAL_SMALL_FIX_STOP_DISABLED:-0}" != "1" ] && [ -z "${VE_ONLY_CODES:-}" ] && [ -f "$_vsf" ] && command -v node >/dev/null 2>&1; then
  _vsf_err=$(printf '%s' "$input" | node "$_vsf" --stop-hook 2>&1 >/dev/null); [ $? -eq 2 ] && { printf '%s\n[VE:SMALLFIXSHOT]\n' "$_vsf_err" >&2; exit 2; }
fi

# BRO-9004: block a worker's final message that asks the owner to relay its REPORT-BACK (scripts/lib/report-back-relay.mjs; kill REPORT_BACK_RELAY_STOP_DISABLED=1).
_rbr="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd)/scripts/lib/report-back-relay.mjs"
if [ "${REPORT_BACK_RELAY_STOP_DISABLED:-0}" != "1" ] && [ -z "${VE_ONLY_CODES:-}" ] && [ -f "$_rbr" ] && command -v node >/dev/null 2>&1; then _rbr_err=$(printf '%s' "$input" | node "$_rbr" --stop-hook 2>&1 >/dev/null); [ $? -eq 2 ] && { printf '%s\n[VE:RELAYASK]\n' "$_rbr_err" >&2; exit 2; }; fi

# Self-skip if the user-level master hook exists (local CLI scenario).
# Cloud sandboxes do not have ~/.claude/hooks/, so the project copy runs there.
# Avoids double-firing identical logic on local sessions where the user-level
# Claude Code settings.json already wires the master at ~/.claude/hooks/<this-script-name>.
if [ -f "$HOME/.claude/hooks/$(basename "$0")" ]; then
  exit 0
fi
# ─── Mac master mode (BRO-8077) ──────────────────────────────────────────────
# This same text is ~/.claude/hooks/verify-edits.sh (scripts/check-cloud-parity.js). Run from there on the Mac it enforces only
# the gates listed below: status lines, review chain, board and stall checks belong to the Mac's own Stop hooks
# (exit-status-gate, finish-line-gate, linear-issue-required-stop, stall-stop-gate). Its libs come from this session's
# Broadwayscore checkout, never from another project's directory.
_ve_mac=""; _ve_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd)"
if [ "${CLAUDE_CODE_REMOTE:-}" != "true" ] && [ "$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd -P)" = "$(cd "$HOME/.claude/hooks" 2>/dev/null && pwd -P)" ]; then
  _ve_mac=1
  VE_ONLY_CODES='UNVERIFIED|UNVERIFIED_SCORING|SCORING_FAILED|UNVERIFIED_REGEX|AUDIT_MATCHER_MISSING|UNSHIPCHECKED|UNVERIFIED_VISUAL|UNVERIFIED_VISUAL_SCHEMA|UNVERIFIED_VISUAL_REF|UNVERIFIED_VISUAL_CLAIM|HUMAN_TIME_ESTIMATE|ENGINE_CRASH'
  # The allow-list filters verdicts; these switches also skip the work (Linear probe, ls-remote, node calls).
  for _g in CARD CHILDJOBS CHILDSTALL CHILDWAIT CHILDWATCH CLEARCLOSE CLOUD_CHAIN DEADWAIT INFLIGHT LOOSEENDS NEWSESSIONASK OPENCLAIM OPENWORK PR_FOLLOWTHROUGH QUEUEDNOTFIXED SESSION_STATUS WAKELESS WRAPUP; do export "${_g}_GATE_DISABLE=1"; done
  export PROMISE_GATE_MODE=off LANDREFUSED_GATE_MODE=off DEADWAIT_GATE_MODE=off OPENCLAIM_GATE_MODE=off OWNERASK_PLAIN_MODE=off
  _ve_root="$(git rev-parse --show-toplevel 2>/dev/null)"
  git -C "${_ve_root:-/nonexistent}" remote get-url origin 2>/dev/null | grep -qiE 'thomaspryor/broadwayscore(\.git)?/?$' && [ -f "$_ve_root/scripts/lib/verify_edits_writes.py" ] \
    || _ve_root="${BROADWAYSCORE_REPO:-$HOME/Broadwayscore}"
fi
export VE_ONLY_CODES="${VE_ONLY_CODES:-}" VE_MAC_MASTER="$_ve_mac"
# ─── Visual-QA gate: kill switch ─────────────────────────────────────────────
# Off-ramp consumed by the is_ui_edit branch only. Does NOT disable the
# existing scoring/ship-check gates.
#
#   VISUAL_QA_DISABLE=1   user/operator emergency bypass
#
# Cloud sandbox detection is intentionally NOT here — autodetect via
# `node_modules/playwright` is unreliable across worktrees/symlinks (false
# negative in worktrees → silent skip). Cloud sessions that can't run
# Playwright will hit the block message, which lists `NO-VERIFY: <reason>`
# as the recoverable escape — pre-mortem concern about a 9-day deadlock
# only materializes if NO-VERIFY is non-functional, which it is not.
export VISUAL_QA_OK=1
[ "${VISUAL_QA_DISABLE:-0}" = "1" ] && export VISUAL_QA_OK=0

# Stop hook: blocks the session from ending if Claude edited code but never ran it.
# Catches the "I edited the file, looks correct, done!" antipattern.
#
# Logic (delegated to inline Python for sane JSONL parsing):
#   1. Find the most recent Edit/Write to a code file in the transcript
#   2. If found, check whether ANY Bash tool_use appears AFTER that edit
#   3. If no Bash followed AND no NO-VERIFY: override in subsequent assistant text → exit 2
#
# Bypass: include `NO-VERIFY: <reason>` in your final message text if the change is
# genuinely untestable (comment-only, docs, config that has no runtime effect).

# BRO-3914 (Mac): a wrap-up block recorded with `wrapup-block` as the last tool call is appended to last_assistant_message,
# so the owner's chat stays free of it. Any failure keeps the original stdin.
[ -f "$HOME/.claude/hooks/lib/wrapup_block.py" ] && merged=$(printf '%s' "$input" | WRAPUP_BLOCK_HOOK=verify-edits python3 "$HOME/.claude/hooks/lib/wrapup_block.py" --merge 2>/dev/null) && [ -n "$merged" ] && input=$merged
transcript=$(echo "$input" | jq -r '.transcript_path // empty' 2>/dev/null)

if [ -z "$transcript" ] || [ ! -f "$transcript" ]; then
  exit 0
fi

# LOOP GUARD, per gate (BRO-4367). Claude Code sets `stop_hook_active: true`
# on Stop events after a hook already blocked in this turn-chain. This used to
# exit 0 outright, so the FIRST block of any kind spent the whole chain: a
# session blocked for a missing status line fixed that, re-claimed SAFE TO
# EXIT and skipped review, /what-else and /wrap-up unchecked. Now each gate
# blocks at most once per chain (the Mac finish-line gate's per-gate markers),
# with a hard cap of VE_CHAIN_BLOCK_CAP blocks so an unsatisfiable gate can
# never loop. Codes that blocked are listed in $_ve_chain_file (one key per
# line; the finish chain's key is its exact missing-step set, so a shrinking
# set re-blocks); the EXIT trap near the block messages records a key when
# this run blocks (exit 2). Every hook runs on a chain's first Stop
# (stop_hook_active false), so the ledger is emptied there: nothing from an
# earlier chain survives, even when another Stop hook blocked first.
stop_hook_active=$(echo "$input" | jq -r '.stop_hook_active // false' 2>/dev/null)
VE_CHAIN_BLOCK_CAP=4
_ve_chain_file="/tmp/verify-edits-chain-$(printf '%s' "$transcript" | cksum | cut -d' ' -f1)"
if [ "$stop_hook_active" = "true" ]; then
  # Unwritable ledger: nothing could be recorded, so blocking again could loop
  # forever. Fall back to the old let-it-through behavior.
  { : >> "$_ve_chain_file"; } 2>/dev/null || exit 0
  [ "$({ wc -l < "$_ve_chain_file"; } 2>/dev/null || echo 0)" -ge "$VE_CHAIN_BLOCK_CAP" ] && { if [ -z "${VE_ONLY_CODES:-}" ] && [ "${CLAUDE_CODE_REMOTE:-}" = "true" ] && [ "${RETRO_COVERAGE_STOP_DISABLE:-0}" != "1" ] && [ -f "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd)/scripts/lib/retro-coverage-stop.mjs" ] && command -v node >/dev/null 2>&1; then _rcv_err=$(printf '%s' "$input" | timeout 15 node "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/scripts/lib/retro-coverage-stop.mjs" --stop-hook 2>&1 >/dev/null); [ $? -eq 2 ] && { printf '%s\n[VE:RETROCOV]\n' "$_rcv_err" >&2; exit 2; } fi; exit 0; }
else
  { : > "$_ve_chain_file"; } 2>/dev/null
fi

# CRITICAL (card #233, 2026-07-20): at the live Stop event the final assistant
# message's TEXT is not yet flushed to the transcript file (tool_use/tool_result
# entries ARE flushed — only the trailing text-only message is not; see
# finish-line-gate.sh's identical fix). Every text-scanning check below
# (NO-VERIFY, SKIP-VISUAL-CHECK, visual-claim-language, human-time-estimate)
# would silently read one message behind without this. The harness passes the
# live final text separately.
export VE_LAST_MSG=$(echo "$input" | jq -r '.last_assistant_message // empty' 2>/dev/null)
# The repo this hook ships in (.claude/hooks/ -> repo root; the Mac master picks it above): the
# chain gate loads scripts/lib/infra-review-scope.js from here.
export VE_REPO_ROOT="$_ve_root"

export VE_SKIP_CODES=""
if [ "$stop_hook_active" = "true" ]; then
  # '|' separator: NOCHAIN keys contain commas (NOCHAIN:review,what-else).
  VE_SKIP_CODES=$(paste -sd'|' "$_ve_chain_file" 2>/dev/null)
fi
# BRO-7315: the three node checks below catch their own errors and pass (fail open, by design). A death
# they cannot catch (syntax error, missing import, out of memory: any status but 0, 2 or a 124 timeout)
# used to pass too. It is noted here and joins the once-per-session engine-crash block at the end.
_ve_pre_crash=""
_ve_pre_died() { case "$2" in 0|2|124) ;; *) _ve_pre_crash="${_ve_pre_crash}$1 exit $2, " ;; esac; }
# BRO-5359: review-coverage gate (scripts/lib/review-coverage.mjs). Refuses SAFE TO EXIT after a hollow
# /ship-check, a /did-it-work that ran nothing, a /what-else with no board search or an early Linear close-out. Lives HERE,
# not in a new hook, because this is the one Stop hook wired in every cloud container (a new hook only reaches
# containers whose cached setup was built after it landed). Cloud only; fails open; blocks at most 3 times per
# session (the lib keeps its own budget). Kill switch SHIP_CHECK_COVERAGE_DISABLE=1. Pinned by
# scripts/lib/review-coverage.test.mjs so a Mac-master sync cannot silently drop it.
if [ -z "${VE_ONLY_CODES:-}" ] && [ "${CLAUDE_CODE_REMOTE:-}" = "true" ] && [ "${SHIP_CHECK_COVERAGE_DISABLE:-0}" != "1" ] \
   && [ -f "$VE_REPO_ROOT/scripts/lib/review-coverage.mjs" ] && command -v node >/dev/null 2>&1; then
  _rc_err=$(printf '%s' "$input" | node "$VE_REPO_ROOT/scripts/lib/review-coverage.mjs" --stop-hook 2>&1 >/dev/null); _ve_s=$?
  if [ $_ve_s -eq 2 ]; then printf '%s\n[VE:RCOV]\n' "$_rc_err" >&2; exit 2; fi; _ve_pre_died review-coverage.mjs $_ve_s
fi
# BRO-8930 owner-escalation gate on a DECISION NEEDED (decision-restate.js --stop-hook; BRO-6539 restate advisory retired by BRO-7330).
if [ -z "${VE_ONLY_CODES:-}" ] && [ "${CLAUDE_CODE_REMOTE:-}" = "true" ] && [ -f "$VE_REPO_ROOT/scripts/lib/decision-restate.js" ] && command -v node >/dev/null 2>&1; then
  _dr_err=$(printf '%s' "$input" | timeout 15 node "$VE_REPO_ROOT/scripts/lib/decision-restate.js" --stop-hook 2>&1 >/dev/null); _ve_s=$?
  if [ $_ve_s -eq 2 ]; then printf '%s\n[VE:DRESTATE]\n' "$_dr_err" >&2; exit 2; fi; _ve_pre_died decision-restate.js $_ve_s
fi
# BRO-7294: rule 21 at SAFE TO ARCHIVE (root-cause-stop.mjs: cloud only, fails open, own block budget, kill ROOT_CAUSE_STOP_DISABLE=1).
if [ -z "${VE_ONLY_CODES:-}" ] && [ "${CLAUDE_CODE_REMOTE:-}" = "true" ] && [ "${ROOT_CAUSE_STOP_DISABLE:-0}" != "1" ] && [ -f "$VE_REPO_ROOT/scripts/lib/root-cause-stop.mjs" ] && command -v node >/dev/null 2>&1; then
  _rcs_err=$(printf '%s' "$input" | timeout 15 node "$VE_REPO_ROOT/scripts/lib/root-cause-stop.mjs" --stop-hook 2>&1 >/dev/null); _ve_s=$?; if [ $_ve_s -eq 2 ]; then printf '%s\n[VE:ROOTCAUSE]\n' "$_rcs_err" >&2; exit 2; fi; _ve_pre_died root-cause-stop.mjs $_ve_s
fi
# BRO-7552: no "verified" over a pending EFFECT, and a landed fetch/SERP change needs a spend-effect-check run (effect-pending-stop.mjs:
# cloud only, fails open, one nudge per chunk until its blocking date, kill EFFECT_PENDING_STOP_DISABLE=1).
if [ -z "${VE_ONLY_CODES:-}" ] && [ "${CLAUDE_CODE_REMOTE:-}" = "true" ] && [ "${EFFECT_PENDING_STOP_DISABLE:-0}" != "1" ] && [ -f "$VE_REPO_ROOT/scripts/lib/effect-pending-stop.mjs" ] && command -v node >/dev/null 2>&1; then
  _eps_err=$(printf '%s' "$input" | timeout 15 node "$VE_REPO_ROOT/scripts/lib/effect-pending-stop.mjs" --stop-hook 2>&1 >/dev/null); _ve_s=$?; if [ $_ve_s -eq 2 ]; then printf '%s\n[VE:EFFECTPENDING]\n' "$_eps_err" >&2; exit 2; fi; _ve_pre_died effect-pending-stop.mjs $_ve_s
fi
# BRO-7645: landed code + SAFE TO ARCHIVE needs a session-retro --record (and a fix link if flagged); logic in retro-coverage-stop.mjs, kill RETRO_COVERAGE_STOP_DISABLE=1.
if [ -z "${VE_ONLY_CODES:-}" ] && [ "${CLAUDE_CODE_REMOTE:-}" = "true" ] && [ "${RETRO_COVERAGE_STOP_DISABLE:-0}" != "1" ] && [ -f "$VE_REPO_ROOT/scripts/lib/retro-coverage-stop.mjs" ] && command -v node >/dev/null 2>&1; then
  _rcv_err=$(printf '%s' "$input" | timeout 15 node "$VE_REPO_ROOT/scripts/lib/retro-coverage-stop.mjs" --stop-hook 2>&1 >/dev/null); _ve_s=$?; if [ $_ve_s -eq 2 ]; then printf '%s\n[VE:RETROCOV]\n' "$_rcv_err" >&2; exit 2; fi; _ve_pre_died retro-coverage-stop.mjs $_ve_s
fi
# BRO-7738: a landed edit to a script a workflow runs needs a real run (the script itself, or its workflow dispatched and read) before
# SAFE TO ARCHIVE; logic in live-run-stop.mjs, one nudge per chunk until its blocking date, kill LIVE_RUN_STOP_DISABLE=1.
if [ -z "${VE_ONLY_CODES:-}" ] && [ "${CLAUDE_CODE_REMOTE:-}" = "true" ] && [ "${LIVE_RUN_STOP_DISABLE:-0}" != "1" ] && [ -f "$VE_REPO_ROOT/scripts/lib/live-run-stop.mjs" ] && command -v node >/dev/null 2>&1; then
  _lrs_err=$(printf '%s' "$input" | timeout 15 node "$VE_REPO_ROOT/scripts/lib/live-run-stop.mjs" --stop-hook 2>&1 >/dev/null); _ve_s=$?; if [ $_ve_s -eq 2 ]; then printf '%s\n[VE:LIVERUN]\n' "$_lrs_err" >&2; exit 2; fi; _ve_pre_died live-run-stop.mjs $_ve_s
fi
# BRO-7994/10040: reuse followable owner steps (NO-OWNER-STEPS:) and recap in Codex. Other remote checks stay separate.
_ve_owner_session=${CLAUDE_CODE_REMOTE:-}
if [[ "${CODEX_HOOK_ADAPTER:-}" == 1 && "${CODEX_HOOK_EVENT:-}" == Stop && "${BSC_CODEX_OWNER_STOP:-}" == 1 ]]; then _ve_owner_session=true; fi
if [ -z "${VE_ONLY_CODES:-}" ] && [ "$_ve_owner_session" = "true" ] && [ "${OWNER_STEPS_STOP_DISABLE:-0}" != "1" ] && [ -f "$VE_REPO_ROOT/scripts/lib/owner-steps-stop.mjs" ] && command -v node >/dev/null 2>&1; then
  _oss_err=$(printf '%s' "$input" | timeout 15 node "$VE_REPO_ROOT/scripts/lib/owner-steps-stop.mjs" --stop-hook 2>&1 >/dev/null); _ve_s=$?; if [ $_ve_s -eq 2 ]; then printf '%s\n[VE:OWNERSTEPS]\n' "$_oss_err" >&2; exit 2; fi; _ve_pre_died owner-steps-stop.mjs $_ve_s
fi
# BRO-7985: long SAFE TO ARCHIVE closings must recap the whole session (session-recap-stop.mjs; fails open, kill SESSION_RECAP_STOP_DISABLE=1)
if [ -z "${VE_ONLY_CODES:-}" ] && [ "$_ve_owner_session" = "true" ] && [ "${SESSION_RECAP_STOP_DISABLE:-0}" != "1" ] && [ -f "$VE_REPO_ROOT/scripts/lib/session-recap-stop.mjs" ] && command -v node >/dev/null 2>&1; then _rcp_err=$(printf '%s' "$input" | timeout 15 node "$VE_REPO_ROOT/scripts/lib/session-recap-stop.mjs" --stop-hook 2>&1 >/dev/null); _ve_s=$?; if [ $_ve_s -eq 2 ]; then printf '%s\n[VE:RECAP]\n' "$_rcp_err" >&2; exit 2; fi; _ve_pre_died session-recap-stop.mjs $_ve_s; fi
# BRO-8083: cloud ports of BRO-8079 parts 2+3 (Mac masters never load in cloud). bypass-budget-stop.mjs: more than 3 distinct NO-VERIFY/NO-CARD/NO-SHIP-CHECK/NO-WRAP-UP/NO-WHAT-ELSE/NO-OWNER-STEPS lines in a session blocks the stop (2 blocks per session, kill BYPASS_BUDGET_STOP_DISABLE=1).
# stranded-child-stop.mjs: SAFE TO ARCHIVE with a create_session child never checked, or last seen FAILED/BLOCKED/IDLE, blocks (reads get_session status, needs no event; kill STRANDED_CHILD_STOP_DISABLE=1). Both pinned by scripts/tests/cloud-hook-replay.test.mjs.
if [ -z "${VE_ONLY_CODES:-}" ] && [ "${CLAUDE_CODE_REMOTE:-}" = "true" ] && [ "${BYPASS_BUDGET_STOP_DISABLE:-0}" != "1" ] && [ -f "$VE_REPO_ROOT/scripts/lib/bypass-budget-stop.mjs" ] && command -v node >/dev/null 2>&1; then
  _bbs_err=$(printf '%s' "$input" | timeout 15 node "$VE_REPO_ROOT/scripts/lib/bypass-budget-stop.mjs" --stop-hook 2>&1 >/dev/null); _ve_s=$?; if [ $_ve_s -eq 2 ]; then printf '%s\n[VE:BYPASSBUDGET]\n' "$_bbs_err" >&2; exit 2; fi; _ve_pre_died bypass-budget-stop.mjs $_ve_s
fi
if [ -z "${VE_ONLY_CODES:-}" ] && [ "${CLAUDE_CODE_REMOTE:-}" = "true" ] && [ "${STRANDED_CHILD_STOP_DISABLE:-0}" != "1" ] && [ -f "$VE_REPO_ROOT/scripts/lib/stranded-child-stop.mjs" ] && command -v node >/dev/null 2>&1; then
  _scs_err=$(printf '%s' "$input" | timeout 15 node "$VE_REPO_ROOT/scripts/lib/stranded-child-stop.mjs" --stop-hook 2>&1 >/dev/null); _ve_s=$?; if [ $_ve_s -eq 2 ]; then printf '%s\n[VE:STRANDEDKID]\n' "$_scs_err" >&2; exit 2; fi; _ve_pre_died stranded-child-stop.mjs $_ve_s
fi
# BRO-8468 items 5, 7, 10: a DECISION NEEDED for a card another session already asked or holds (incl. a child's relayed ask), or work
# after a PARTIAL/BLOCKED REPORT-BACK, blocks the stop (session-fanout-guards.mjs: cloud only, fails open, budget 1-2, kill SESSION_FANOUT_DISABLE=1).
if [ -z "${VE_ONLY_CODES:-}" ] && [ "${CLAUDE_CODE_REMOTE:-}" = "true" ] && [ "${SESSION_FANOUT_DISABLE:-0}" != "1" ] && [ -f "$VE_REPO_ROOT/scripts/lib/session-fanout-guards.mjs" ] && command -v node >/dev/null 2>&1; then
  _sfg_err=$(printf '%s' "$input" | timeout 15 node "$VE_REPO_ROOT/scripts/lib/session-fanout-guards.mjs" --stop-hook 2>&1 >/dev/null); _ve_s=$?; if [ $_ve_s -eq 2 ]; then printf '%s\n[VE:FANOUT]\n' "$_sfg_err" >&2; exit 2; fi; _ve_pre_died session-fanout-guards.mjs $_ve_s
fi
# BRO-7839: an independent reviewer asks the owner's "is this fully tested?" at SAFE TO ARCHIVE after code edits and the session must
# close the gaps it names (skeptic-review-stop.mjs: cloud only, one LLM call capped at 25s, fails open, one block per chunk until its
# blocking date, kill SKEPTIC_REVIEW_STOP_DISABLE=1). Last of the pre-gates so a chunk another gate refuses costs no reviewer call.
if [ -z "${VE_ONLY_CODES:-}" ] && [ "${CLAUDE_CODE_REMOTE:-}" = "true" ] && [ "${SKEPTIC_REVIEW_STOP_DISABLE:-0}" != "1" ] && [ -f "$VE_REPO_ROOT/scripts/lib/skeptic-review-stop.mjs" ] && command -v node >/dev/null 2>&1; then
  _skr_err=$(printf '%s' "$input" | timeout 35 node "$VE_REPO_ROOT/scripts/lib/skeptic-review-stop.mjs" --stop-hook 2>&1 >/dev/null); _ve_s=$?; if [ $_ve_s -eq 2 ]; then printf '%s\n[VE:SKEPTIC]\n' "$_skr_err" >&2; exit 2; fi; _ve_pre_died skeptic-review-stop.mjs $_ve_s
fi
# A function, not result=$(python3 ... <<'PYEOF'): macOS /bin/bash 3.2 cannot parse a heredoc with quotes and parentheses
# inside $( ), and a Stop hook that does not parse blocks every stop.
_ve_engine() { python3 - "$1" <<'PYEOF'
import sys
sys.path[:] = [p for p in sys.path if p]  # `python3 -` puts the cwd first: a project's own hashlib.py must not load here
import hashlib, json, os, re, shlex, subprocess

# Per-gate loop guard (BRO-4367): keys that already blocked in this
# turn-chain (bash passes them in VE_SKIP_CODES) must not hide the gates
# after them. Every early-gate call site is `if <cond>: _ve_block(code)`
# followed by independent checks, so an already-blocked gate just returns and
# evaluation continues. Terminal verdicts go through _ve_final(), which swaps
# an already-blocked verdict for the finish-chain result. Keep _ve_key in
# step with the bash _ve_code computation near the block messages.
_VE_SKIP = set(c for c in os.environ.get('VE_SKIP_CODES', '').split('|') if c)

def _ve_key(code):
    head, _, rest = code.partition(':')
    return head + ':' + rest.split(':', 1)[0] if head == 'NOCHAIN' else head

def _ve_seen(code):
    return _ve_key(code) in _VE_SKIP

# BRO-7194: VE_ONLY_CODES=A|B restricts the verdict to those gates (app-repo cloud
# sessions run only the stall gates; the rest of this chain judges Broadwayscore work).
_VE_ONLY = set(c for c in os.environ.get('VE_ONLY_CODES', '').split('|') if c)

def _ve_allowed(code):
    return not _VE_ONLY or _ve_key(code) in _VE_ONLY

# BRO-7194 auto-arm: WAKEPROMISE / OPENCLAIM landed advisory on 2026-11-09 (BRO-7183, §19)
# and block from _STALL_ARM_AFTER unless the env var says 'advisory' or 'off' (kill switch).
# 'block' arms early. STALL_GATE_NOW is the test clock.
_STALL_ARM_AFTER = '2026-11-16T00:00:00Z'

def _stall_gate_blocks(envvar, arm_after=None):
    v = os.environ.get(envvar, '')
    if v in ('block', 'advisory', 'off'):
        return v == 'block'
    if v:
        return False  # unknown value: stay advisory, never silently arm
    import time
    return (os.environ.get('STALL_GATE_NOW') or time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())) >= (arm_after or _STALL_ARM_AFTER)

def _stall_advisory_post(kind, detail):
    # Cloud: ~/.claude/state dies with the container (BRO-7190), so the hit also goes to a
    # card comment, once per session and kind, detached and bounded. Failure is silent.
    if os.environ.get('CLAUDE_CODE_REMOTE') != 'true' or not os.environ.get('LINEAR_API_KEY'):
        return
    try:
        import subprocess, tempfile
        sid = os.environ.get('CLAUDE_CODE_SESSION_ID', '') or 'nosession'
        mark = os.path.join(tempfile.gettempdir(), 'stall-advisory-%s-%s' % (kind, sid))
        if os.path.exists(mark):
            return
        open(mark, 'w').close()
        root = os.environ.get('CLAUDE_PROJECT_DIR') or os.getcwd()
        subprocess.Popen(['timeout', '10', 'node', os.path.join(root, 'scripts', 'linear-brain.js'), 'update', 'BRO-7190', '--comment',
                          '%s-ADVISORY: session %s %s' % (kind, sid, str(detail)[:300])],
                         cwd=root, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    except Exception:
        pass

def _ve_block(code):
    if _ve_seen(code) or not _ve_allowed(code):
        return
    print(code)
    sys.exit(0)

def _ve_final(code):
    if _ve_seen(code):
        code = _chain_or_ok()
    if not _ve_allowed(code):
        code = 'OK'
    print(code)
    sys.exit(0)

CODE_EXTS = ('.js', '.ts', '.tsx', '.mjs', '.cjs', '.py', '.sh', '.rb', '.go')
# Paths that don't need execution verification.
# NOTE: We deliberately do NOT exempt `/.claude/` as a blanket — that left a gap where
# changes to the verification gate itself, hook scripts, and other in-harness automation
# could ship unverified. Instead we rely on CODE_EXTS to skip non-code (.md, .json, .yml,
# etc.) and use targeted exempts only for paths that truly have no executable surface
# (memory snapshots, CI workflows that can only run remotely, vendored deps).
EXEMPT_SUBSTRINGS = (
    '/memory/',            # auto-memory entries (.md, but belt-and-suspenders)
    '/CLAUDE.md',          # global rules (markdown, not executable)
    '/MEMORY.md',          # memory index (markdown, not executable)
    '/.github/workflows/', # CI workflows can only run on push, not locally
    '/node_modules/',      # vendored dependencies
    '/.claude/projects/',  # transcript JSONLs and file-history snapshots
    '/.claude/file-history/', # snapshots
    '/.claude/plans/',     # plan markdowns
    '/.claude/sessions/',  # session state
    '/.claude/cache/',     # cache files
    '/.claude/backups/',   # backups
    '/.claude/downloads/', # downloads
)
# What this leaves enforced under .claude/:
#   - .claude/hooks/*.sh         → must be tested before stopping
#   - .claude/skills/**/*.{sh,py,js,ts}  → same
#   - .claude/plugins/**/*.{js,ts,sh,py} → same
# Markdown skill files (.claude/commands/*.md, .claude/skills/**/*.md) are naturally
# skipped because .md is not in CODE_EXTS — they're prompt templates, not code.

# Strip heredoc bodies before scanning. Heredoc bodies are *data*, not
# executed commands, so `cat > /tmp/test.jsonl << 'EOF' ... sed -i ...
# data/review-texts/... ... EOF` is NOT an audit sweep — its actual side
# effect is writing to /tmp/. Without this, hook self-tests and any other
# heredoc that mentions both `sed -i` and `review-texts` in the body
# falsely tripped the gate. Recurred 3x in a single session 2026-05-16.
#
# The open-tag regex requires EXACTLY two '<' via lookbehind/lookahead —
# `<<<TAG` here-strings (a single token, no multi-line body at all) must NOT
# be treated as a heredoc open. The prior version matched at a here-string's
# second '<' and then DOTALL-greedily consumed forward to the next line that
# happened to equal TAG, silently swallowing real command text — including a
# genuine `sed -i .../review-texts/...` write — as fake heredoc body. Same
# false-negative class fixed in stripHeredocBodies() in
# scripts/lib/infra-review-scope.js (task #1557); ported here (task #1606).
#
# KNOWN GAP (pre-existing, unchanged by task #1606 — /ship-check adversarial
# review 2026-08-15): this is a regex heuristic, not a shell parser. It does
# not track quoting, comments, or arithmetic-expansion context, so `<<TAG`
# text inside a single-quoted string (e.g. `printf '%s' '<<EOF'`) or a
# `(( x << EOF ))` arithmetic shift can still be misread as a heredoc open,
# and text following it stripped as fake body. Confirmed this predates task
# #1606 (the pre-fix regex had the identical blind spot) and is shared by the
# JS reference (scripts/lib/infra-review-scope.js) this was ported from — not
# a regression here. A real fix needs a shell tokenizer; per that file's own
# KNOWN_GAPS list, documenting is cheaper than chasing until this is observed
# to matter in practice, and the push-time gate (pre-push-review-gate.sh)
# still sees the resulting diff either way.
#
# Hoisted here (2026-08-25, wrap-up-gate redesign) from its original spot
# further down near the audit-sweep detector — the wrap-up-close-out check
# below now also depends on it, and needs it defined before that gate's
# `try:` block executes (top-level Python heredoc statements run in file
# order; a forward reference would NameError and silently fail the gate open
# via its except-Exception, the exact class of bug that already bit the two
# gates added earlier today via a late `import re`).
_heredoc_open_re = re.compile(
    r"(?<!<)<<(?!<)(-)?\s*(['\"]?)([A-Za-z_][A-Za-z0-9_.-]*)\2"
)
def _strip_heredocs(cmd: str) -> str:
    if '<<' not in cmd:
        return cmd
    lines = cmd.split('\n')
    out = []
    i = 0
    n = len(lines)
    while i < n:
        out.append(lines[i])
        i += 1
        tags = [(m.group(3), bool(m.group(1))) for m in _heredoc_open_re.finditer(lines[i - 1])]
        for tag, dashed in tags:
            # Plain `<<TAG` requires the line to be EXACTLY the tag (no
            # trim()); `<<-TAG` additionally permits leading TABS (not
            # spaces) before the tag. A body line that merely trims down to
            # the tag text must not end the strip early.
            while i < n and (lines[i].lstrip('\t') if dashed else lines[i]) != tag:
                i += 1
            if i >= n:
                break  # unterminated — nothing left to strip precisely
            i += 1  # drop the terminator line, continue with the next tag's body
    return '\n'.join(out)

# Extracts the close-out value from a Linear board close-out Bash command
# (`linear-brain.js update BRO-N --state <X>` or `linear-session.js report
# --status=<X>`), or None if this command isn't one. Used by the
# wrap-up-close-out gate below to require concrete evidence the session's
# Linear card was actually closed out, not just that a Skill tool_use named
# 'wrap-up' appeared somewhere (found insufficient — a plan /second-opinion
# review, 2026-08-25, showed a bare regex `.*--status[= ]+"?(done|paused)"?`
# search across the raw command string is exploitable: this repo's own
# docs/session text routinely quotes the literal example `--state Done`
# INSIDE a --comment/--summary argument's prose value — a session (very
# plausibly one editing this exact gate) could satisfy a whole-string regex
# on quoted example text with a real state of "In Progress". Tokenizing
# with shlex closes this: a quoted --comment/--summary value collapses to ONE
# token, so text "--state Done" embedded inside it is part of that token's
# string content, never two separate top-level `--state`/`Done` tokens —
# only a REAL, unquoted flag can ever match `tok == flag` below.
# Heredoc-stripping runs first because shlex can't parse unbalanced quotes
# inside heredoc-wrapped prose (this repo's convention for long values, per
# CLAUDE.md's heredoc commit-message rule) — without it, shlex.split would
# raise on essentially every real invocation.
# Linear replaced the Notion board (CLAUDE.md §6). a pause is
# `linear-session.js report --status=paused`, which sets the team's "Paused"
# state when it has one and Backlog otherwise (BRO-2857). `linear-session.js report`
# is the close-out verb for an issue the session CLAIMED (dispatched onto
# BRO-N) rather than created.
# `notion-brain.js update --status Done` counted here until 2026-09-29
# (BRO-4274) and was removed: notion-brain's update path still WORKS (only
# create is read-only), so a Notion update satisfied this gate while the
# Linear card NOCARD requires stayed open on the board of record.
_CLOSEOUT_SCRIPTS = (
    ('linear-brain.js', 'update', '--state'),
    ('linear-session.js', 'report', '--status'),
)

def _board_closeout_status(cmd):
    if not cmd or not any(s in cmd for s, _v, _f in _CLOSEOUT_SCRIPTS):
        return None
    stripped = _strip_heredocs(cmd)
    try:
        tokens = shlex.split(stripped)
    except ValueError:
        return None  # unparseable quoting — treat as no match, don't crash the gate
    for script, verb, flag in _CLOSEOUT_SCRIPTS:
        if not any(t.endswith(script) for t in tokens) or verb not in tokens:
            continue
        for i, tok in enumerate(tokens):
            if tok == flag and i + 1 < len(tokens):
                return tokens[i + 1].strip().lower()
            if tok.startswith(flag + '='):
                return tok.split('=', 1)[1].strip().lower()
    return None

# Close-out values across both CLIs: done/paused (linear-session report
# --status) and Linear's real state names for a finished or parked card
# (linear-brain --state).
_CLOSEOUT_STATES = ('done', 'paused', 'backlog', 'canceled', 'duplicate')

# A Done the board's own gate refused (linear-brain exit 5 "❌", linear-session
# "REFUSED" / doneGateRefused:true) left the card open — it is not a close-out.
_CLOSEOUT_REFUSED_RE = re.compile(r'\bREFUSED\b|❌|"doneGateRefused"\s*:\s*true')

# One definition of "the session did real work" for every gate below: a code
# edit, a git commit/push, `gh pr create|merge`, or a GitHub MCP write.
_WORK_MCP_TOOLS = (
    'mcp__github__create_pull_request',
    'mcp__github__merge_pull_request',
    'mcp__github__push_files',
    'mcp__github__create_or_update_file',
)

def _is_work_tool(name, inp, tid):
    # A call that was refused before it ran changed nothing: a session whose
    # only edits were blocked by hooks has done no work (BRO-4238 smoke test:
    # NOCARD fired on two blocked edits).
    if tid in tool_refused_ids:
        return False
    inp = inp if isinstance(inp, dict) else {}
    if name in ('Edit', 'Write', 'NotebookEdit'):
        fp = inp.get('file_path', '') or ''
        if fp.startswith('/tmp/') or '/scratchpad/' in fp:
            return False  # throwaway analysis scripts, not repo work
        return fp.endswith(CODE_EXTS) and not any(s in fp for s in EXEMPT_SUBSTRINGS)
    if name in _WORK_MCP_TOOLS:
        return True
    if name == 'Bash':
        cmd = inp.get('command') or ''
        return bool(re.search(r'\bgit\s+(push|commit)\b', cmd) or re.search(r'\bgh\s+pr\s+(merge|create)\b', cmd))
    return False

# Card evidence (CLAUDE.md §6, "card first"): a create/claim that SUCCEEDED —
# its own tool_result carries the CLI's success marker (stderr) or the stdout
# JSON identifier (survives `2>/dev/null`). Both the command AND its own result
# must match, so a grep/cat that merely prints the marker string from source or
# tests doesn't count. A BRO-N merely mentioned in user text deliberately does
# NOT count: injected context (e.g. session-start.sh's own banner cites
# BRO-2663) arrives as user text, and a dispatched session should `claim` its
# issue anyway — the block message says how.
_CARD_CMD_RE = re.compile(r'linear-brain\.js\s+create\b|linear-session\.js\s+claim\b')
_CARD_RESULT_RE = re.compile(r'\bBRO-\d+\b|__LINEAR_ISSUE_ID__=[0-9A-Za-z-]{8,}')

def _session_has_card():
    for kind, payload in events:
        if kind != 'tool':
            continue
        name, inp, tid = payload
        if name != 'Bash' or not isinstance(inp, dict):
            continue
        if not _CARD_CMD_RE.search(_strip_heredocs(inp.get('command') or '')):
            continue
        if _CARD_RESULT_RE.search(res := (tool_results_by_id.get(tid, '') or '')) and ('already open: BRO-' not in res or any(k in res for k in ('__LINEAR_ISSUE_ID__=', '__BOARD_CARD_ID__=', 'ISSUE-FILED'))):  # BRO-5488: a refused repeat made no card
            return True
    return False

# BRO-8239: a turn that only reads, get_sessions or comments on a card is not new work, so earlier work (blocked or NO-CARD'd
# at its own Stop) does not re-block it once the session names a card (first prompt, own earlier reply, a linear-* command).
_LIGHT_TOOLS = ('Read', 'Grep', 'Glob', 'ToolSearch', 'TaskGet', 'TaskList', 'TaskOutput')
_LIGHT_SEG_RE = re.compile(r'\s*(?:(?:cat|ls|grep|rg|head|tail|wc|jq|date|echo)(?=\s|$)|git\s+(?:status|log|diff|show|ls-remote|rev-parse)(?=\s|$)|gh\s+(?:run|pr)\s+(?:view|list)(?=\s|$)'
                           r'|node\s+(?:\S*/)?scripts/(?:linear-brain\.js\s+(?:comment|get|show|list)(?=\s|$)|check-prod-deploy\.js(?=\s|$)|board-report\.js(?=\s|$)))')
_LIGHT_BAD_FLAG_RE = re.compile(r'--(?:output|pre|ext-diff|textconv|exec|open-files-in-pager)\b|\s-O\S')
def _light_tool(name, inp):
    cmd = (inp.get('command') or '') if isinstance(inp, dict) else ''
    if name != 'Bash':
        return name in _LIGHT_TOOLS or str(name).endswith('__get_session')
    cmd = re.sub(r'\s*(?:2>&1|[12]?>\s*/dev/null)', '', _strip_heredocs(cmd))
    return not re.search(r'[`>]|\$\(|<\(', cmd) and not _LIGHT_BAD_FLAG_RE.search(cmd) and all(_LIGHT_SEG_RE.match(sg) for sg in re.split(r'[&|;\n]+', cmd) if sg.strip())
def _nocard_light_turn():
    ts = _turn_starts[-1] if _turn_starts else 0
    if not all(_light_tool(p[0], p[1]) for k, p in events[ts:] if k == 'tool'):
        return False
    said = [p for k, p in events[:ts] if k == 'text'] + [p[1].get('command') or '' for k, p in events if k == 'tool' and p[0] == 'Bash' and isinstance(p[1], dict) and re.search(r'linear-(?:brain|session)\.js', p[1].get('command') or '')]
    return any(re.search(r'\bBRO-\d+\b', t) for t in [re.sub(r'<system-reminder>.*?</system-reminder>', '', (_user_prompts or [''])[0], flags=re.S)] + said)

# Owner-asks the PR gate blocks (the owner never merges OR reviews). Merge-asks
# since 2026-09-27; review-asks since 2026-09-28 (session 01Fn6CXk parked PR
# #947 ~11h on "NOT SAFE TO EXIT — PR still open and unreviewed"). A match
# preceded in the same clause by a negation ("without waiting for review",
# "no need for your review", "doesn't need a review") describes the rule and
# doesn't count.
_MERGE_ASK_RE = re.compile(
    r"\byour\s+(merge|to merge)\b|\bfor you to merge\b"
    r"|\bready (for you )?to merge\b|\bwaiting on your merge\b"
    r"|\bonce you merge\b|\bafter you merge\b|\bmerge it when\b"
    # BRO-5915 imperatives; an object is required ("need to merge conflicts" is not an ask).
    r"|\bplease merge\b"
    r"|\byou(?:['’]ll| will)?\s+(?:need|have)\s+to\s+merge\s+(?:the\s+|this\s+|these\s+|both\s+|my\s+)?(?:PRs?\b|pull\s+requests?\b|#\d)"
    # Bare imperative at a sentence start ("Merge #1170 first, then data#3."); an object is required.
    r"|(?:^|(?<=[.!?;:] )|(?<=\bthen )|(?<=\bfirst, ))merge\s+(?:the\s+|both\s+|these\s+|my\s+)?(?:(?:draft\s+)?PRs?\b|pull\s+requests?\b|[\w./-]*#\d)",
    re.IGNORECASE | re.MULTILINE,
)
_REVIEW_Q = r"((a|an|the|human|owner'?s?|your)\s+){0,2}"
_REVIEW_N = r"(review|reviewers?|approval|sign-?off)"
_REVIEW_ASK_RE = re.compile(
    r"\bunreviewed\b|\bplease review\b|\b(ready )?for your " + _REVIEW_N + r"\b"
    r"|\bwait(ing)? (on|for) " + _REVIEW_Q + _REVIEW_N + r"\b"
    r"|\b(awaiting|pending|blocked on) " + _REVIEW_Q + _REVIEW_N + r"\b"
    r"|\bneeds? (a|an|your|human|owner'?s?)\s+" + _REVIEW_N + r"\b",
    re.IGNORECASE,
)
# ─── Closing verdict (BRO-6020, owner 2026-10-22) ───────────────────────────
# The last line of a work turn is SAFE TO ARCHIVE — <why> (all discussed work
# finished and verified, waits on nothing), KEEP OPEN — <what, what wakes it>
# (nothing needed from the owner, but archiving loses a follow-up) or ACTION
# NEEDED FROM YOU — <what>. SAFE TO EXIT could not say "walk away, don't
# archive". Legacy SAFE TO EXIT / NOT SAFE TO EXIT stay aliases so no gate goes
# quiet; LEGACYSTATUS asks once. Bold/bullets tolerated (as review-coverage.mjs).
_VERDICT_PREFIX = r'^[\s*_•-]{0,4}'  # no '>': _closing() drops quoted lines
_SAFE_RE = re.compile(_VERDICT_PREFIX + r'(?:SAFE TO ARCHIVE|SAFE TO EXIT)\b')
_KEEP_RE = re.compile(_VERDICT_PREFIX + r'(?:KEEP OPEN|NOT SAFE TO EXIT)\b')
_ACTION_RE = re.compile(_VERDICT_PREFIX + r'ACTION NEEDED FROM YOU\b')
_STATUS_RE = re.compile(_VERDICT_PREFIX + r'(?:SAFE TO ARCHIVE|SAFE TO EXIT|KEEP OPEN|NOT SAFE TO EXIT|ACTION NEEDED FROM YOU)\b')
_LEGACY_STATUS_RE = re.compile(_VERDICT_PREFIX + r'(?:NOT )?SAFE TO EXIT\b')
# A promise of later action in closing prose (WAKEPROMISE, BRO-7183). First person only:
# "the routine will continue" is a description, not this session's promise.
try:  # one pattern source shared with scripts/lib/stall-stop-gate.js (BRO-7195)
    _PROMISE_RE = re.compile(json.load(open(os.path.join(os.environ.get('VE_REPO_ROOT', ''), 'scripts', 'lib', 'wake-promise-patterns.json')))['promise'], re.I)
except Exception:
    _PROMISE_RE = re.compile(r'(?!)')  # fail-open: never matches
_VERDICT_TOKEN_RE = re.compile(r'\b(?:(?:NOT )?SAFE TO (?:EXIT|ARCHIVE)|KEEP OPEN|ACTION NEEDED FROM YOU)\b')

def _owner_must_act(text, strict=False):
    """The closing asks the owner for something: a DECISION NEEDED block, or a
    "You need to:" line that is not "nothing" (shared by WAKELESS and
    VERDICTMISMATCH so the two never drift). strict=True needs the template's
    colon, so prose like "you need to merge ..." is left to OWNERMERGE."""
    text = '\n'.join(ln for ln in re.sub(r'`[^`\n]*`', '', text or '').splitlines() if not ln.lstrip().startswith('>'))
    if _DECISION_LINE_RE.search(text):
        return True
    for m in re.finditer(r'^\W*You need to' + (':' if strict else ':?') + r'\s*(.*)$', text, re.MULTILINE | re.IGNORECASE):
        if not re.match(r'^\W*(?:nothing|n/?a|none|no(?: action)?\b|$)', m.group(1).strip(), re.IGNORECASE):
            return True
    return False

_NEGATION_RE = re.compile(r"\b(no|not|never|without)\b|n['\u2019]t\b", re.IGNORECASE)

def _owner_ask(text):
    # The status line's own "NOT" is not a negation of what follows it.
    text = _VERDICT_TOKEN_RE.sub(' ', text or '')
    for rx in (_MERGE_ASK_RE, _REVIEW_ASK_RE):
        for m in rx.finditer(text):
            clause = re.split(r'[.;:!?\n—–]', text[max(0, m.start() - 30):m.start()])[-1]
            if not _NEGATION_RE.search(clause):
                return True
    return False

# Legitimate reasons a PR is still open. NOT a bare `NOT SAFE TO EXIT` (the
# status-line gate requires that line on every work turn, so accepting it let
# ANY parked PR pass) and not "draft pending".
_PR_BLOCKER_RE = re.compile(
    r"\b(CI|checks?|tests?|test\.yml|land\.yml|(the )?land run|(the )?build)('s|\s+(is|are|has|have))?"
    r"\s+(still\s+|currently\s+)?(running|pending|in[ -]progress|queued|red|failing|failed)\b"
    r"|\bCI\s+(hasn'?t|has not|isn'?t|is not)\s+(finished|completed|done|green)\b"
    r"|\bwaiting (on|for) (the )?(CI|checks?|tests?|test\.yml|land\.yml|land run|build)\b"
    r"|\bmerge conflicts?\b|\bblocked on\b",
    re.IGNORECASE,
)
_DECISION_LINE_RE = re.compile(r"^[\s>*_-]*DECISION NEEDED:", re.MULTILINE)
_PR_BLOCKER_LINE_RE = re.compile(r"^[\s>*_-]*PR-BLOCKER:\**\s*(.*)$", re.MULTILINE)

def _pr_blocker_stated(text):
    if _PR_BLOCKER_RE.search(text) or _DECISION_LINE_RE.search(text):
        return True
    for m in _PR_BLOCKER_LINE_RE.finditer(text):
        reason = m.group(1).strip(' *_')
        # A PR-BLOCKER that is really "waiting on the owner" is the review ask
        # this gate exists to stop.
        if (len(reason) >= 10 and not _owner_ask(reason)
                and not re.search(r"\b(owner|you|your)\b", reason, re.IGNORECASE)):
            return True
    return False

# Board gates (NOCARD, NOWRAPUP) stand down when the owner flipped the
# board-gate escape hatch (board-gate-escape-hatch.md) or when Linear can't
# answer (CLAUDE.md §6: "If Linear is down: warn, continue untracked"). Decided
# HERE, in-process, so a stood-down board gate falls through to every later
# gate (PR, UNVERIFIED, scoring, visual, ship-check) instead of exiting the
# hook — a ship-check review found the earlier bash-side fail-open skipped all
# of them. Probed at most once, and only when a board gate would block.
_board_gate_cache = []

def _board_gate_enforced():
    if _board_gate_cache:
        return _board_gate_cache[0]
    ok = True
    try:
        import glob, subprocess
        if (os.environ.get('BOARD_GATE_DISABLED', '0') == '1'
                or glob.glob(os.path.join(os.path.expanduser('~'), '.claude', 'BOARD_GATE_DISABLED*'))):
            ok = False
        else:
            root = os.environ.get('CLAUDE_PROJECT_DIR') or subprocess.run(
                ['git', 'rev-parse', '--show-toplevel'], capture_output=True, text=True, timeout=5,
            ).stdout.strip()
            cli = os.path.join(root, 'scripts', 'linear-brain.js') if root else ''
            ok = bool(cli) and os.path.isfile(cli) and subprocess.run(
                ['node', cli, '--probe', '--timeout-ms', '4000'],
                cwd=root, capture_output=True, timeout=12,
            ).returncode == 0
            if not ok:
                sys.stderr.write('⚠️  Linear card gates skipped: Linear is unreachable or erroring. '
                                 'Continue untracked; put the Outcome text in your final message (CLAUDE.md §6).\n')
    except Exception:
        ok = False
    _board_gate_cache.append(ok)
    return ok

def _is_owner_record(r, text):
    """The owner's own typed message: origin.kind 'human' (current CLI). Older
    transcripts carry no origin, so fall back to "not meta, not a harness
    notice, not a compaction summary or interrupt marker" (Mac transcript.py
    is_real_user_msg). Consumed by the cloud chain gate only."""
    if r.get('isMeta') or r.get('isCompactSummary'):
        return False
    origin = r.get('origin') if isinstance(r.get('origin'), dict) else {}
    if origin:
        return origin.get('kind') == 'human'
    t = (text or '').lstrip()
    return bool(t) and not t.startswith(('<', '[Request interrupted', 'This session is being continued'))

events = []  # list of (kind, payload)
_turn_starts = []  # events index of each non-meta user prompt or idle-time notice (NOCARD light turn)
_user_prompts = []  # early user texts (CHILDWAIT: worker BUDGET: line)
_report_back_prompt = []  # CHILDSTALL: an early prompt has a REPORT-BACK: line (full text, not the 6000-char copy)
def _rb_child(t):  # a create_session child prompt: REPORT-BACK: and BUDGET: lines (CHILDSTALL)
    return bool(re.search(r'(^|\n)\s*REPORT-BACK:', t) and re.search(r'(^|\n)\s*BUDGET:[ \t]*([1-9]|1[0-2])h\b', t))
# kinds: 'tool' payload=(name,input,tool_use_id) | 'text' payload=str | 'result' payload=(tool_use_id, text)
tool_results_by_id = {}
result_ts_by_id = {}  # tool_use_id -> transcript timestamp of its result (scoring gate)
# Tool calls whose result the harness flagged is_error (non-zero exit, a
# permission denial, an input error): they did not do what they asked.
tool_error_ids = set()
# The subset that never ran at all: refused by a PreToolUse hook, the
# permission classifier, input validation, or worktree isolation. A Bash
# "Exit code N" result DID run (a push piped into a grep that filtered every
# line exits 1 after the push succeeded), so it stays work. Every observed
# Edit/Write error is one of these refusals too.
tool_refused_ids = set()
_REFUSED_RE = re.compile(r'\s*(?:PreToolUse:|Permission for this action was denied|<tool_use_error>'
                         r'|This session is isolated in the worktree)')
try:
    with open(sys.argv[1]) as f:
        for line in f:
            try:
                r = json.loads(line)
            except Exception:
                continue
            mtype = r.get('type')
            msg = r.get('message', {})
            content = msg.get('content', []) if isinstance(msg, dict) else []
            if mtype == 'assistant':
                for c in content:
                    if not isinstance(c, dict):
                        continue
                    ct = c.get('type')
                    if ct == 'tool_use':
                        events.append(('tool', (c.get('name'), c.get('input', {}) or {}, c.get('id'))))
                    elif ct == 'text':
                        events.append(('text', c.get('text', '') or ''))
            elif mtype in ('attachment', 'queue-operation'):
                # Harness notices delivered MID-TURN — a background agent's
                # <task-notification> or <agent-message from=…> hand-back that
                # lands while the session is busy — are not user messages at
                # all: they are `attachment` records ({type:'queued_command',
                # prompt:'<task-notification>…'}) and the queue's own
                # enqueue/remove ledger rows ({type:'queue-operation',
                # content:'…'}). Seen in a real transcript (2026-09-28): four
                # finished agents had ONLY these shapes, no user record. Same
                # event kind as the idle-time delivery below.
                _att = r.get('attachment') if mtype == 'attachment' else r
                _txt = ''
                if isinstance(_att, dict):
                    if mtype == 'attachment' and _att.get('type') != 'queued_command':
                        continue
                    _txt = _att.get('prompt') if mtype == 'attachment' else _att.get('content')
                if isinstance(_txt, str) and ('<task-notification>' in _txt or '<agent-message' in _txt
                                              or '<cross-session-message' in _txt):  # parent mid-turn (CHILDSTALL)
                    events.append(('user_notice', _txt))
                continue
            elif mtype == 'user':
                # Harness notices — <task-notification> (a background agent
                # finished), <agent-message from=…> hand-backs, queued-Routine
                # notices, and the owner's own typed prompts — arrive, when the
                # session is idle, as user messages whose content is a plain
                # STRING, not a list. They get their own event kind (consumed
                # by the in-flight gate only) so the existing user_text
                # consumers keep seeing exactly what they saw before.
                if isinstance(content, str):
                    _turn_starts += [] if r.get('isMeta') else [len(events)]  # NOCARD light turn (BRO-8239); Stop feedback is isMeta
                    events.append(('user_notice', content))
                    if len(_user_prompts) < 6 and not r.get('isMeta'):
                        _user_prompts.append(content[:6000])
                        _report_back_prompt += [content if _rb_child(content) else '']
                    # The owner's own typed prompt (origin.kind 'human'; older
                    # transcripts: no origin, not meta, not a <notice>). Stop-hook
                    # feedback is isMeta. Consumed by the chain gate only.
                    _origin = r.get('origin') if isinstance(r.get('origin'), dict) else {}
                    _cmd = re.search(r'<command-name>/?([\w:-]+)</command-name>', content)
                    if _cmd:
                        # A slash command the owner typed (/ship-check, /what-else):
                        # counts like the Skill call, and is not new work (Mac
                        # finish-line-gate harvest_command).
                        events.append(('user_command', _cmd.group(1).split(':')[-1]))
                    elif _is_owner_record(r, content):
                        events.append(('user_human', ''))
                    continue
                # Tool results arrive as user messages with type=tool_result in their content.
                # User-typed text appears as type=text — used by the visual-qa
                # reference-attached and override-active-for-push checks.
                _list_text = ''.join(c.get('text', '') or '' for c in content
                                     if isinstance(c, dict) and c.get('type') == 'text')
                if _list_text and len(_user_prompts) < 6 and not r.get('isMeta'):
                    _user_prompts.append(_list_text[:6000])
                    _report_back_prompt += [_list_text if _rb_child(_list_text) else '']
                _turn_starts += [len(events)] if _list_text and not r.get('isMeta') else []
                if _list_text and _is_owner_record(r, _list_text):
                    events.append(('user_human', ''))
                for c in content:
                    if not isinstance(c, dict):
                        continue
                    if c.get('type') == 'text':
                        events.append(('user_text', c.get('text', '') or ''))
                    elif c.get('type') == 'image':
                        events.append(('user_image', ''))
                    if c.get('type') == 'tool_result':
                        tid = c.get('tool_use_id')
                        body = c.get('content', '')
                        # content can be a string or a list of {type:text,text:...}
                        if isinstance(body, list):
                            body = ''.join(p.get('text', '') for p in body if isinstance(p, dict))
                        elif not isinstance(body, str):
                            body = str(body)
                        if tid:
                            tool_results_by_id[tid] = body
                            result_ts_by_id[tid] = str(r.get('timestamp') or '')
                            if c.get('is_error'):
                                tool_error_ids.add(tid)
                                if _REFUSED_RE.match(body or ''):
                                    tool_refused_ids.add(tid)
except Exception as e:
    print(f"ERROR:{e}")
    sys.exit(0)

# Append the live final assistant text (card #233): at Stop time this text
# has not been flushed to the transcript file yet, so every downstream check
# that scans "the most recent assistant text" or "text after the last edit"
# must see it. Appending it as the newest text event makes it visible to
# both patterns (backward-scan-for-most-recent AND forward-scan-from-index)
# without touching each check's logic individually.
_last_msg = os.environ.get('VE_LAST_MSG', '').strip()
if _last_msg:
    events.append(('text', _last_msg))

# Find most recent qualifying code edit. Also tally the total count of
# qualifying edits (card 387): this doubles as a monotonic fingerprint of
# "the current gated edit-set" for the NO-VERIFY bypass memo below — it only
# grows when a NEW qualifying edit lands, so comparing it across Stop events
# tells us whether anything gate-relevant changed since a bypass was logged.
last_edit_idx = None
last_edit_file = None
total_qualifying_edits = 0
for i in range(len(events) - 1, -1, -1):
    kind, payload = events[i]
    if kind != 'tool':
        continue
    name, inp, _tid = payload
    if name not in ('Edit', 'Write', 'NotebookEdit'):
        continue
    if _tid in tool_refused_ids:
        continue   # refused before it ran: the file did not change
    fp = inp.get('file_path', '') or ''
    if not fp.endswith(CODE_EXTS):
        continue
    if any(s in fp for s in EXEMPT_SUBSTRINGS):
        continue
    total_qualifying_edits += 1
    if last_edit_idx is None:
        last_edit_idx = i
        last_edit_file = fp

# ─── Session status-line gate (added 2026-08-23) ─────────────────────────────
# Require a closing verdict after code edits, commits, pushes or GitHub writes.
# Ordinary conversation is exempt. This cloud subset omits the Mac task store
# checks covered by scripts/lib/exit-status-gate-taskref.test.mjs.
# Kill switch: SESSION_STATUS_GATE_DISABLE=1.
if os.environ.get('SESSION_STATUS_GATE_DISABLE', '0') != '1':
    try:
        did_substantial_work = total_qualifying_edits > 0 or any(
            _kind == 'tool' and _is_work_tool(_payload[0], _payload[1], _payload[2])
            for _kind, _payload in events
        )
        # Empty final text still needs a verdict: ending on a tool call must
        # not silently skip this gate (adversarial review a7d9c07f).
        if did_substantial_work and 'NO-VERIFY:' not in (_last_msg or ''):
            _stripped = re.sub(r'```.*?```', '', _last_msg or '', flags=re.DOTALL)
            _content_lines = [ln.strip() for ln in _stripped.strip().splitlines() if ln.strip()]
            # wrap-up.md's own SESSION STATUS block puts a decorative divider
            # rule AFTER the status line ("must be the last content line (the
            # closing rule is fine)") — drop trailing divider-only lines so a
            # correctly-formatted wrap-up isn't misread as having no status line.
            _divider_re = re.compile(r'^[\-=_*~─━│┃┌┐└┘•·\s]+$')
            while _content_lines and _divider_re.match(_content_lines[-1]):
                _content_lines.pop()
            _last_line = _content_lines[-1] if _content_lines else ''
            _has_status_line = bool(_STATUS_RE.match(_last_line))
            _claims_safe = bool(_SAFE_RE.match(_last_line))
            # Line-anchored + colon-suffixed to match the canonical template
            # token exactly (wrap-up.md's "DECISION NEEDED:" block header) —
            # a bare substring match wrongly tripped on prose like "there's no
            # DECISION NEEDED here" (ship-check adversarial review).
            _has_decision_needed = bool(re.search(r'^DECISION NEEDED:', _stripped, re.MULTILINE))
            if not _has_status_line:
                _ve_block("NOSTATUSLINE")
            # BRO-6020: asked once per chain; then the legacy line is its alias.
            if _LEGACY_STATUS_RE.match(_last_line):
                _ve_block("LEGACYSTATUS")
            if _has_decision_needed and _claims_safe:
                _ve_block("FALSESAFE")
            # The verdict must match who acts next: an owner ask needs ACTION
            # NEEDED FROM YOU, and ACTION NEEDED needs an actual ask.
            if _has_status_line and not _LEGACY_STATUS_RE.match(_last_line):
                _vm_action = bool(_ACTION_RE.match(_last_line))
                if (_owner_must_act(_stripped, strict=True) and not _vm_action) or (
                        _vm_action and not _owner_must_act(_stripped)):
                    _ve_block("VERDICTMISMATCH")
    except Exception:
        pass  # fail-open — never let this gate crash the rest of the script

# ─── Shared closing-message + live-work helpers (BRO-5881) ──────────────────
# INFLIGHT, OPENWORK, LOOSEENDS and WAKELESS all read the closing message's
# last line and what is still running. One parse each, computed lazily, so a
# gate's kill switch never leaves another gate without its inputs.
_CLOSE_DIVIDER_RE = re.compile(r'^[\-=_*~─━│┃┌┐└┘•·\s]+$')

def _closing():
    """(prose, last_line) of the final message: fenced code, inline code and
    blockquote lines removed (quoted text is not a claim), trailing divider
    rules dropped (wrap-up.md's SESSION STATUS block ends with one). A fenced
    status box (the did-it-work TESTED block, opening with a ━ rule) is kept:
    its "Production verified: partly" is a claim, not code (BRO-5881 replay)."""
    t = re.sub(r'```[^\n]*\n?(.*?)```',
               lambda m: m.group(1) if m.group(1).lstrip().startswith('━') else '',
               _last_msg or '', flags=re.DOTALL)
    t = re.sub(r'`[^`\n]*`', '', t)
    t = '\n'.join(ln for ln in t.splitlines() if not ln.lstrip().startswith('>'))
    # The last line comes from the text with every fence removed, so a status
    # box printed after the closing line never hides it.
    bare = re.sub(r'```.*?```', '', _last_msg or '', flags=re.DOTALL)
    bare = '\n'.join(ln for ln in bare.splitlines() if not ln.lstrip().startswith('>'))
    lines = [ln.strip() for ln in bare.strip().splitlines() if ln.strip()]
    while lines and _CLOSE_DIVIDER_RE.match(lines[-1]):
        lines.pop()
    return t, (lines[-1] if lines else '')

# ─── BACKLOG-OK must name a blocker class (BRO-8773, owner 2026-12-04) ─────
# Owner: "When did we start filing cards for work you could just do now?" A
# session carded two jobs it could have done on the spot, escaping OPENWORK and
# LOOSEENDS with "BACKLOG-OK: nothing is broken, it can wait". "It can wait" is
# never a reason: work this session can do, it does now or starts in its own
# session. The escape counts only when it opens with a class naming why THIS
# session cannot do the work. A fixed token, not prose matching, so a weak
# reason cannot pass by sounding blocked (second-opinion, 2026-12-04).
_BACKLOG_CLASSES = ('owner-call', 'needs-mac', 'needs-access', 'over-budget',
                    'blocked-by', 'not-before', 'owned-by', 'no-data')
# A BACKLOG-OK line: plain or bold, never a list bullet (prose explaining the rule).
_BACKLOG_LINE_RE = re.compile(r'^[ \t*_]*BACKLOG-OK[*_]*:[*_]*[ \t]*(.*(?:\n(?![ \t]*\n).*)?)', re.MULTILINE | re.IGNORECASE)
_BACKLOG_CLASS_RE = re.compile(r'^[*_\s]*(?:' + '|'.join(_BACKLOG_CLASSES) + r')\b(?!-)[^\w]*\w', re.IGNORECASE)
# A class followed by "it can wait" is still the excuse the owner refused (ship-check, Codex).
_BACKLOG_WEAK_DETAIL_RE = re.compile(
    r"\b(?:(?:can|could|fine to|ok(?:ay)? to|able to|happy to|it'?ll) wait|not urgent|non-?urgent|nothing(?: is|'s)? broken"
    r"|low[- ]priority|nice[- ]to[- ]have|in (?:normal|due) order|no rush)\b", re.IGNORECASE)

def _backlog_reasons(text):
    return [m.group(1) for m in _BACKLOG_LINE_RE.finditer(text or '')]

def _backlog_ok(text):
    """True only when every BACKLOG-OK line opens with a blocker class, says more,
    and does not fall back on "it can wait". One valid line never covers another."""
    rs = _backlog_reasons(text)
    return bool(rs) and all(_BACKLOG_CLASS_RE.match(r) and not _BACKLOG_WEAK_DETAIL_RE.search(r) for r in rs)

def _backlog_weak(text):
    """A BACKLOG-OK line is present but at least one names no real blocker."""
    return bool(_backlog_reasons(text)) and not _backlog_ok(text)

def _backlog_weak_note(text):
    if _backlog_weak(text):
        sys.stderr.write('   BACKLOG-OK ignored: it names no blocker class (%s). '
                         '"It can wait" is not one: do the work now or start it in its own session.\n'
                         % ', '.join(_BACKLOG_CLASSES))

_live_cache = []

_OUTPUT_RECEIPT_RE = re.compile(r'Output is being written to:\s*(\S+?)\.?(?:\s|$)')

def _earlier_wait_live(name, res, started_ts, now):
    """BRO-8335: positive evidence that a background Bash / Monitor started before the
    owner's latest message still runs. Bash: a live process holds its task .output file
    (/proc fd scan, else lsof -t). Monitor: a known start inside its own expiry. Any
    error or missing tool is no evidence."""
    try:
        if name == 'Monitor':
            rm = re.match(r'Monitor started \(task [0-9A-Za-z_-]{4,}, expires in (\d+)([smh])\b', (res or '').strip())
            from datetime import datetime
            st = datetime.fromisoformat(str(started_ts).strip().replace('Z', '+00:00')).timestamp() if started_ts else None
            return bool(rm) and st is not None and 0 <= now - st < int(rm.group(1)) * {'s': 1, 'm': 60, 'h': 3600}[rm.group(2)]
        m = _OUTPUT_RECEIPT_RE.search(res or '')
        if not m or not os.path.isfile(m.group(1)):
            return False
        real = os.path.realpath(m.group(1))
        if not os.path.isdir('/proc/self/fd'):
            r = subprocess.run(['lsof', '-t', '--', real], capture_output=True, text=True, timeout=3)
            return r.returncode == 0 and bool(r.stdout.strip())
        for pid in (d for d in os.listdir('/proc') if d.isdigit() and d != str(os.getpid())):
            try:
                if any(os.readlink('/proc/%s/fd/%s' % (pid, fd)) == real for fd in os.listdir('/proc/%s/fd' % pid)):
                    return True
            except Exception:
                continue
    except Exception:
        pass
    return False

def _live_work():
    """What is still running for this session, from the transcript alone:
      triggers  self-bound send_later/create_trigger still to fire
      agents    background Agents with no completion yet
      children  sessions started here not seen COMPLETED/REVIEW_READY/archived
      waits     run_in_background Bash / Monitor with no <task-notification>
      pr_watch  subscribe_pr_activity was called (PR events wake the session)
    Each list holds human-readable labels. Background Bash sometimes finishes
    with no notice (INFLIGHT review, 2026-09-28), so `waits` errs toward live:
    INFLIGHT ignores it, WAKELESS treats it as an armed wake (a false pass,
    the safe direction for that gate)."""
    if _live_cache:
        return _live_cache[0]
    from datetime import datetime, timezone

    def _parse_ts(s):
        try:
            return datetime.fromisoformat(str(s).strip().replace('Z', '+00:00')).timestamp()
        except Exception:
            return None

    now = datetime.now(timezone.utc).timestamp()
    trig_id_re = re.compile(r'"(?:trigger_id|id)"\s*:\s*"(trig_[0-9A-Za-z]+)"')
    sid_re = re.compile(r'\b((?:session|cse)_[0-9A-Za-z]{10,})\b')
    # The new session's own "id" field first; a bare token only as fallback.
    idfield_re = re.compile(r'"id"\s*:\s*"((?:session|cse)_[0-9A-Za-z]{10,})"')
    bucket_re = re.compile(r'status_bucket\\?"?\s*[:=]\s*\\?"?(?:SESSION_STATUS_BUCKET_)?([A-Za-z_]+)', re.IGNORECASE)
    bg_id_re = re.compile(r'\bID:\s*([0-9A-Za-z_-]{4,})|\bMonitor started \(task\s+([0-9A-Za-z_-]{4,})')  # Monitor's real result has no "ID:"
    R = 'mcp__Claude_Code_Remote__'
    trig = {}          # trig id -> {'idx', 'label', 'fire' (ts|None for cron), 'done' (idx)}
    agent_start = {}   # agent id -> (idx, label)
    task_done = {}     # agent / background task id -> idx of its completion
    child = {}         # session id -> {'idx', 'label', 'done': idx, 'archived': bool}
    waits = {}         # background task id -> (idx, label)
    confirmed_waits = {}  # successful, unexpired receipts eligible for a concise pause
    observed_done = {}    # terminal TaskOutput evidence, only for confirmed_waits
    pr_watch = False
    last_owner = max([j for j, (k, _p) in enumerate(events) if k == 'user_human'] or [-1])

    for i, (kind, payload) in enumerate(events):
        if kind == 'tool':
            name, inp, tid = payload
            # Cloud exposes this server under both spellings (BRO-5040: the
            # in-flight gate matched only Claude_Code_Remote and missed every
            # mcp__claude-code-remote__* send_later / create_trigger).
            name = (name or '').replace('mcp__claude-code-remote__', R)
            inp = inp if isinstance(inp, dict) else {}
            res = tool_results_by_id.get(tid, '') or ''
            ok = tid not in tool_error_ids
            if name in (R + 'send_later', R + 'create_trigger'):
                if inp.get('persistent_session_id') or inp.get('create_new_session_on_fire'):
                    continue  # fires into another session — this one's death does not lose it
                m = trig_id_re.search(res)
                if not m:
                    continue  # the call failed or was denied (no id in its result) — nothing was scheduled
                fire = None
                if name.endswith('send_later'):
                    fm = re.search(r'"fire_at"\s*:\s*"([^"]+)"', res)
                    fire = _parse_ts(fm.group(1)) if fm else now + 1
                elif inp.get('run_once_at'):
                    fire = _parse_ts(inp.get('run_once_at'))
                label = inp.get('name') or re.sub(r'\s+', ' ', inp.get('message') or inp.get('prompt') or '')[:60]
                trig[m.group(1)] = {'idx': i, 'label': label, 'fire': fire, 'done': -1}
            elif name == R + 'update_trigger':
                uid = str(inp.get('trigger_id') or '')
                if uid in trig and 'error' not in res[:200].lower():
                    if inp.get('run_once_at'):
                        trig[uid]['fire'] = _parse_ts(inp.get('run_once_at'))
                        trig[uid]['idx'] = i
                    if inp.get('cron_expression'):
                        trig[uid]['fire'] = None
                        trig[uid]['idx'] = i
                    if inp.get('enabled') is False:
                        trig[uid]['done'] = i
                    elif inp.get('enabled') is True:
                        trig[uid]['idx'] = i
            elif name == R + 'delete_trigger':
                did = str(inp.get('trigger_id') or '')
                if did in trig and 'error' not in res[:200].lower():
                    trig[did]['done'] = i
            elif name == 'Agent':
                m = re.search(r'\bagentId:\s*([0-9a-z]{6,})', res)
                # A foreground Agent's result also carries "agentId: X (use
                # SendMessage ...)" after its inline report, so only the async
                # launch receipt starts a live agent (BRO-5040: every
                # /second-opinion run read as in flight on a real transcript).
                if m and re.search(r'Async agent launched|working in the background', res):
                    agent_start[m.group(1)] = (i, 'Agent "%s"' % (inp.get('description') or '')[:50])
            elif name == 'SendMessage':
                to = str(inp.get('to') or '').strip()
                if to in agent_start and 'error' not in res[:200].lower():
                    agent_start[to] = (i, agent_start[to][1].replace(' (resumed)', '') + ' (resumed)')
            elif name == 'TaskStop':
                stop = str(inp.get('task_id') or inp.get('taskId') or '').strip()
                if stop:
                    task_done[stop] = i
            elif name == 'TaskOutput' and ok:
                # Command output is data: status-like text there is not task metadata.
                meta = res.split('<output>', 1)[0]
                task = str(inp.get('task_id') or '').strip()
                if (task and '<retrieval_status>success</retrieval_status>' in meta
                        and '<task_id>%s</task_id>' % task in meta
                        and re.search(r'<status>\s*(?:completed|failed|killed|stopped|cancelled)\s*</status>', meta)):
                    observed_done[task] = i
            elif (name == 'Bash' and inp.get('run_in_background')) or name == 'Monitor':
                # Only waits started since the owner's latest message: one that
                # finished earlier with no notice must not count forever.
                # A background Bash past its own timeout (max 2h) is dead (BRO-7183:
                # BRO-6854's 2.5h-old poller read as live and it idled 6 days).
                _st = _parse_ts(result_ts_by_id.get(tid, '')) if name == 'Bash' else None
                if _st and now - _st > min(int(inp.get('timeout') or 1800000), 7200000) / 1000:
                    continue
                if ok and i <= last_owner and _earlier_wait_live(name, res, result_ts_by_id.get(tid, ''), now):
                    # BRO-8335: a wait started in an EARLIER turn that positive evidence shows is
                    # still running (a live process holds its task .output file; a Monitor inside
                    # its own expiry) still wakes the session. waits only, never confirmed_waits.
                    m = bg_id_re.search(res)
                    waits[(m.group(1) or m.group(2)) if m else 'call-%d' % i] = (
                        i, '%s "%s" (earlier turn)' % (name, (inp.get('description') or inp.get('command') or '')[:50]))
                    continue
                if ok and i > last_owner:
                    m = bg_id_re.search(res)
                    label = '%s "%s"' % (name, (inp.get('description') or inp.get('command') or '')[:50])
                    waits[(m.group(1) or m.group(2)) if m else 'call-%d' % i] = (i, label)
                    # BRO-7653: WAKELESS keeps its existing fail-open reading above.
                    # Waiving closing boilerplate needs positive evidence, including age.
                    started = _parse_ts(result_ts_by_id.get(tid, ''))
                    if name == 'Bash':
                        receipt = re.match(r'Command running in background with ID: ([0-9A-Za-z_-]{4,})\.', res.strip())
                        ttl = min(int(inp.get('timeout') or 1800000), 7200000) / 1000
                    else:
                        receipt = re.match(r'Monitor started \(task ([0-9A-Za-z_-]{4,}), expires in (\d+)([smh])\b', res.strip())
                        ttl = int(receipt.group(2)) * {'s': 1, 'm': 60, 'h': 3600}[receipt.group(3)] if receipt else 0
                    if receipt and started is not None and 0 <= now - started < ttl:
                        confirmed_waits[receipt.group(1)] = (i, label)
            elif name == 'mcp__github__subscribe_pr_activity' or name.endswith('subscribe_pr_activity'):
                if ok and not name.endswith('unsubscribe_pr_activity'):
                    pr_watch = True
                elif ok:
                    pr_watch = False
            elif name == R + 'create_session':
                m = idfield_re.search(res) or sid_re.search(res)
                if m and ok:
                    child[m.group(1)] = {'idx': i, 'done': -1, 'archived': False,
                        'createdAt': _parse_ts(result_ts_by_id.get(tid, '')),
                        'label': (inp.get('title') or re.sub(r'\s+', ' ', inp.get('prompt') or ''))[:60]}
            elif name in (R + 'get_session', R + 'archive_session'):
                sid = str(inp.get('session_id') or '')
                if sid not in child:
                    continue
                if name.endswith('archive_session'):
                    if 'error' not in res[:200].lower():
                        child[sid]['done'] = i
                        child[sid]['archived'] = True
                elif not child[sid]['archived']:
                    bm = bucket_re.search(res)
                    if not bm:
                        continue  # errored / unreadable result: keeps the last real reading
                    child[sid]['done'] = i if bm.group(1).upper() in ('COMPLETED', 'REVIEW_READY', 'ARCHIVED') else -1
        elif kind in ('user_notice', 'user_text'):
            for mn in re.finditer(r'<task-notification>(.*?)</task-notification>', payload or '', flags=re.DOTALL):
                idm = re.search(r'<task-id>\s*([^<\s]+)\s*</task-id>', mn.group(1))
                if idm and ('<status>' in re.sub(r'<event>.*?</event>', '', mn.group(1), flags=re.DOTALL) or '<event>' not in mn.group(1)):  # a Monitor <event> without <status> is progress
                    task_done[idm.group(1)] = i
            for mh in re.finditer(r'<agent-message\s+from="([^"]+)"', payload or ''):
                task_done[mh.group(1)] = i

    out = {'triggers': [], 'agents': [], 'children': [], 'childCreatedAt': {}, 'waits': [], 'confirmed_waits': [], 'pr_watch': pr_watch}
    for k, t in trig.items():
        if t['done'] >= t['idx']:
            continue
        if t['fire'] is not None and t['fire'] <= now:
            continue  # a one-shot that has already fired
        when = ('fires %s' % datetime.fromtimestamp(t['fire'], timezone.utc).strftime('%Y-%m-%dT%H:%MZ')) if t['fire'] else 'recurring'
        out['triggers'].append('trigger %s "%s" (%s)' % (k, t['label'], when))
    for k, (idx, lab) in agent_start.items():
        if task_done.get(k, -1) < idx:
            out['agents'].append('%s [%s]' % (lab, k))
    for k, v in child.items():
        if v['done'] < v['idx']:
            out['children'].append('session %s "%s"' % (k, v['label']))
            if v['createdAt'] is not None:
                out['childCreatedAt'][k] = v['createdAt'] * 1000
    for k, (idx, lab) in waits.items():
        if task_done.get(k, -1) < idx:
            out['waits'].append(lab)
    for k, (idx, lab) in confirmed_waits.items():
        if max(task_done.get(k, -1), observed_done.get(k, -1)) < idx:
            out['confirmed_waits'].append(lab)
    _live_cache.append(out)
    return out

# ─── In-flight-work gate (INFLIGHT, added 2026-09-28) ───────────────────────
# Refuse archive claims with live Agents or self-bound Routines, even before edits.
# Bash is excluded: real commands sometimes finish without a completion notice.
# Child sessions run independently and are excluded too (BRO-5881).
# Kill switch: INFLIGHT_GATE_DISABLE=1.
if os.environ.get('INFLIGHT_GATE_DISABLE', '0') != '1':
    try:
        if _SAFE_RE.match(_closing()[1]) and 'NO-VERIFY:' not in (_last_msg or ''):
            _lw = _live_work()
            _live = _lw['triggers'] + _lw['agents']
            if _live and not _ve_seen('INFLIGHT'):
                sys.stderr.write('   still in flight: ' + '; '.join(_live[:8])
                                 + ('; +%d more' % (len(_live) - 8) if len(_live) > 8 else '') + '\n')
                _ve_block("INFLIGHT")
    except Exception:
        pass  # fail-open — never let this gate crash the rest of the script

# ─── Open-work gate (OPENWORK, BRO-5040, 2026-10-11; narrowed BRO-5881) ─────
# Blocks SAFE TO EXIT when the closing message hands work to the board
# worker, whose queue is weeks deep. Escape: BACKLOG-OK: <blocker class> <detail> (BRO-8773).
# It used to also block while a session started here (create_session) had not
# been seen finished. Owner, 2026-10-22: a session whose remaining work is
# owned by another session it started IS safe to exit; that session lands and
# verifies its own work. NOT SAFE is for a real dependency (this session must
# act on the result) or a high-risk change, and that is the session's call.
# Kill switch: OPENWORK_GATE_DISABLE=1. Bypass: NO-VERIFY: <reason>. Fail-open.
# Hand-off phrasing only: naming the worker ("fixed the cloud worker's
# picker") must not trip it (code-review, BRO-5040).
_OW_WORKER = r'(?:automatic|cloud|board|card|hourly|background)[- ]workers?'
_OPENWORK_HANDOFF_RE = re.compile(
    r'\b(?:queued|handed|left|passed|sent|added|assigned|routed|gave)\b[^.\n]{0,60}?\b(?:for|to)\s+(?:the|an?)\s+' + _OW_WORKER
    + r'|\b' + _OW_WORKER + r'\s+(?:will|should|can|would|is going to)\s+(?:pick|take|get|handle|grab|work|start|fix)'
    + r'|\bworkers?\s+will\s+pick\s+(?:it|this|that|them)\s+up'
    + r'|\b(?:filed|queued|added|made)\s+(?:it\s+as\s+)?an?\s+START-NOW\s+card'
    # BRO-8773: "both are now on the board for the worker queue to pick up". Handoff
    # context only: "the card is on the board as Done" is a finished closing.
    + r'|\bon\s+the\s+(?:board|backlog)\s+for\s+(?:the\s+|a\s+)?(?:worker|queue|later|someone)'
    + r'|\b(?:for|to)\s+the\s+workers?[- ]queue\b|\bworkers?[- ]queue\s+(?:to|will|can|should)\s+(?:pick|take|get|handle)',
    re.IGNORECASE)
if os.environ.get('OPENWORK_GATE_DISABLE', '0') != '1':
    try:
        _ow_stripped, _ow_last = _closing()
        if (_SAFE_RE.match(_ow_last)
                and 'NO-VERIFY:' not in (_last_msg or '') and not _ve_seen('OPENWORK')
                and not _backlog_ok(_ow_stripped)):
            _hm = _OPENWORK_HANDOFF_RE.search(_ow_stripped)
            if _hm:
                sys.stderr.write('   work handed to the queue: "%s"\n' % _hm.group(0))
                _backlog_weak_note(_ow_stripped)
                _ve_block("OPENWORK")
    except Exception:
        pass  # fail-open — never let this gate crash the rest of the script

# ─── PR follow-through gate (added 2026-08-23) ───────────────────────────────
# Cloud sessions have no `gh` CLI (see .claude/CLOUD.md) and create/merge PRs
# via the GitHub MCP connector (mcp__github__create_pull_request /
# mcp__github__merge_pull_request) — tool names none of pre-push-review-gate.sh
# / pre-merge-review-gate.sh (matcher: "Bash" only) ever see. This project's
# own memory rule is explicit that the owner does not review PRs
# (cloud-memory/feedback_no_review_offers_user_not_technical.md, 2026-08-22
# addendum: "once a PR's own CI is green ... mark it ready and merge it
# yourself ... A draft PR sitting untouched is the same failure as asking
# should I commit or do you want to review"). Nothing enforced that before
# this. Kill switch: PR_FOLLOWTHROUGH_GATE_DISABLE=1.
if os.environ.get('PR_FOLLOWTHROUGH_GATE_DISABLE', '0') != '1':
    try:
        _opened_pr = False
        _merged_pr = False
        _landed_pushed = False     # pushed to land/** (git or MCP create_branch/dispatch)
        # BRO-7701: per ref. One boolean let the first finished wait clear every later push
        # (a worker waited on land/a, pushed land/b, claimed Done while b was in flight).
        _land_unchecked = set()    # land refs pushed and not yet followed to a verdict
        _land_nolookup = set()     # refs whose absence from origin proves nothing (BRO-7811)
        _land_pushes = {}          # ref -> pushes this session; a re-pushed ref needs a waiter verdict
        _land_refused = set()      # refs whose latest verdict is REFUSED: followed, but the work did not land
        def _land_verdict(ref, refused):  # a later LANDED of any ref clears refusals: the fix lands under a new ref name
            if refused:
                _land_refused.add(ref)
            else:
                _land_refused.clear()
        # Anchored: `git push origin HEAD:refs/heads/land/x`, `... HEAD:land/x`,
        # `git push origin land/x` — not `foo-land/`.
        _land_push_re = re.compile(r'git\s+push\b[^\n;&|]*\s(\S*:)?(refs/heads/)?land/')
        # BRO-7811: only what the shell RUNS counts (mirror of runShellCode in review-coverage.mjs). Heredoc bodies and
        # quoted text with spaces (echo, node -e, test fixtures) are data; a `bash -c '...'` / `bash <<EOF` script is code.
        _hd_re = re.compile(r'(<<-?\s*([\'"]?)(\w+)\2[^\n]*)\n(.*?)\n[ \t]*\3(?=\n|$)', re.S)
        def _land_code(cmd, _depth=0):
            _inner = []
            def _hd(m):
                if re.search(r'(?:^|[\s;&|(])(?:ba|z)?sh\b[^\n<]*$', cmd[:m.start()].split('\n')[-1] + ' '):
                    _inner.append(m.group(4))
                return m.group(1)
            _o = _hd_re.sub(_hd, cmd or '')
            def _q(m):
                if re.search(r'(?:^|[\s;&|(])(?:ba|z)?sh\s+-[a-z]*c\s+$', _o[max(0, m.start() - 64):m.start()]):
                    _inner.append(m.group(0)[1:-1])
                    return '""'
                return '""' if re.search(r'\s', m.group(0)) else m.group(0)
            _o = re.sub(r"'[^']*'|\"[^\"]*\"", _q, _o)
            return '\n'.join([_o] + ([_land_code(i, _depth + 1) for i in _inner] if _depth < 3 else []))
        _push_seg_re = re.compile(r'\bgit\s+push\b([^\n;&|]*)')
        _refspec_re = re.compile(r'(?:^|\s)[\'"]?(\+?\S*?:)?(?:refs/heads/)?(land/[^\s;&|\'"<>)`]+)')
        def _push_land_refs(cmd):  # (refs pushed, refs deleted), every refspec of every push in the command
            _add, _del = set(), set()
            for _seg in _push_seg_re.finditer(cmd):
                _deleting = bool(re.search(r'(?:^|\s)(--delete|-d)(?=\s|$)', _seg.group(1)))
                for _m in _refspec_re.finditer(_seg.group(1)):
                    if re.search(r'[$`{*]', _m.group(2)): continue  # BRO-7811: land/$r is a template, not a ref
                    (_del if _deleting or _m.group(1) == ':' else _add).add(_m.group(2).rstrip(',.'))
            return _add, _del
        def _newest_run_done(res, ref=None):  # the NEWEST run (of this ref, or any) in an actions_get/list result finished
            _runs = []
            def _walk(o):
                if isinstance(o, dict):
                    if 'status' in o and ('head_branch' in o or 'run_number' in o):
                        _runs.append(o)
                    for v in o.values(): _walk(v)
                elif isinstance(o, list):
                    for v in o: _walk(v)
            try:
                _walk(json.loads(res))
            except Exception:  # not JSON: fall back to run-shaped {...} objects
                for _ob in re.findall(r'\{[^{}]*"status"\s*:\s*"[^"]*"[^{}]*\}', res):
                    _hb = re.search(r'"head_branch"\s*:\s*"([^"]*)"', _ob)
                    _id = re.search(r'"(?:id|run_number)"\s*:\s*(\d+)', _ob)
                    _runs.append({'head_branch': _hb.group(1) if _hb else None, 'id': int(_id.group(1)) if _id else 0,
                                  'status': re.search(r'"status"\s*:\s*"([^"]*)"', _ob).group(1)})
            _mine = [r for r in _runs if (r.get('head_branch') == ref if ref is not None
                     else 'land' in str(r.get('path') or r.get('name') or ''))]
            if not _mine:
                return False
            _key = lambda r: (r.get('id') if isinstance(r.get('id'), int) else 0, r.get('run_number') if isinstance(r.get('run_number'), int) else 0)
            return max(_mine, key=_key).get('status') == 'completed'
        _pr_url_re = re.compile(r'github\.com/[^/\s"]+/[^/\s"]+/pull/\d+')
        def _gh_pr_create_cmd(cmd):  # gh pr create, or one segment POSTing to …/pulls itself
            return bool(re.search(r'\bgh\s+pr\s+create\b', cmd)) or any(
                re.search(r'\b(gh\s+api|curl)\b', g) and re.search(r'/pulls/?(?=[\s\'"?]|$)', g)
                and not re.search(r'(-X|--method|--request)[\s=]*GET\b', g, re.I)
                and re.search(r'(-X|--method|--request)[\s=]*POST\b|\s(-f|-F|-d|--field|--raw-field|--input|--data[a-z-]*|--json)[\s=]', g, re.I)
                for g in re.split(r'&&|\|\||[;|\n]', cmd))
        # BRO-7110: a FINISHED wait-for-land.js run also counts (CLOUD.md's land step): foreground verdict line,
        # background task-notification exit 0/1/4, or a later read of its stamped line. Exit 2/3 or unfinished: no.
        _wfl_run_re = re.compile(r'\bnode\s+\S*wait-for-land\.js\s+(?:refs/heads/)?(land/[^\s;&|\'"]+)')
        _wfl_verdict_re = re.compile(r'\b\d\d:\d\d:\d\dZ (?:LANDED|REFUSED): (?:refs/heads/)?(land/[^\s;&|\'"]+)')  # the waiter's own stamped line
        _wfl_pending = {}          # background waiter task id -> the land ref it waits on
        for _ei, (_kind, _payload) in enumerate(events):
            if _kind == 'text' and _ei < len(events) - 1 and re.search(r'^\s*NO-VERIFY:[^\n]*\bland', _payload or '', re.M | re.I):
                _land_unchecked.clear()  # BRO-7811: an earlier NO-VERIFY already waived what was pending; do not re-ask the same set
            if _kind in ('user_notice', 'user_text'):
                for _mn in re.finditer(r'<task-notification>(.*?)</task-notification>', (_payload or '') if _wfl_pending else '', flags=re.DOTALL):
                    _idm = re.search(r'<task-id>\s*([^<\s]+)\s*</task-id>', _mn.group(1))
                    _exm = re.search(r'exit code (\d+)', _mn.group(1))
                    if _idm and _exm and _exm.group(1) in ('0', '1', '4', '6'):
                        for _k in [k for k in _wfl_pending if k.split('#', 1)[0] == _idm.group(1)]:
                            _r = _wfl_pending.pop(_k)
                            _land_unchecked.discard(_r)
                            _land_verdict(_r, _exm.group(1) == '1')
                continue
            if _kind != 'tool':
                continue
            _name, _inp, _tid = _payload
            _inp = _inp if isinstance(_inp, dict) else {}
            if _name == 'mcp__github__create_pull_request':
                # BRO-5915: only a PR that exists (its URL; a refused call opened nothing).
                if _tid not in tool_error_ids and _pr_url_re.search(tool_results_by_id.get(_tid, '') or ''):
                    _opened_pr = True
            elif (_name == 'Bash' and _gh_pr_create_cmd(_inp.get('command') or '')
                  and _pr_url_re.search(tool_results_by_id.get(_tid, '') or '')):
                # BRO-5915: Bash creates count too (reads print PR URLs, so the command must create).
                _opened_pr = True
            elif _name == 'mcp__github__merge_pull_request':
                # Only a merge that happened counts (BRO-4238): github-main-guard.sh
                # now refuses Broadwayscore merges, and a refused attempt must not
                # switch off the follow-through checks below. Positive match on the
                # success payload ({"sha":…,"merged":true,…}): API failures read
                # "failed to merge …: 405 …" and denials carry no "error" word.
                if re.search(r'"merged"\s*:\s*true', tool_results_by_id.get(_tid, '') or ''):
                    _merged_pr = True
            elif _name == 'Bash' and _land_push_re.search(_land_code(_inp.get('command') or '')):
                _add, _del = _push_land_refs(_land_code(_inp.get('command') or ''))
                _land_unchecked -= _del
                _land_refused -= _del | _add
                if _add:
                    _landed_pushed = True
                    _pres = tool_results_by_id.get(_tid, '') or ''
                    if _tid not in tool_refused_ids and not re.search(r'\[rejected\]|failed to push|src refspec .* does not match|^fatal:|RPC failed|Could not read from remote', _pres, re.M):  # a rejected push starts no Land run; a filtered pipe exiting 1 still pushed
                        _land_unchecked |= _add
                        if _inp.get('run_in_background') or re.search(r'\bgit\s+-C\b', _inp.get('command') or ''):
                            _land_nolookup |= _add  # BRO-7811: a backgrounded or other-repo push says nothing about this origin
                        for _r in _add:
                            _land_pushes[_r] = _land_pushes.get(_r, 0) + 1
                        for _k in [k for k, v in _wfl_pending.items() if v in _add]:
                            del _wfl_pending[_k]  # a waiter started before this re-push does not cover it
            elif _name == 'mcp__github__create_branch' and str(_inp.get('branch') or '').startswith('land/'):
                _landed_pushed = True
                if _tid not in tool_error_ids:
                    _land_unchecked.add(str(_inp.get('branch')))
            elif (_name == 'mcp__github__actions_run_trigger'
                  and 'land' in str(_inp.get('workflow_id') or '')):
                _landed_pushed = True
                if _tid not in tool_error_ids:
                    _land_unchecked.add('land.yml dispatch')  # its run's head_branch is not a land/ ref
            elif _land_unchecked and _name in ('mcp__github__actions_get', 'mcp__github__actions_list'):
                _res = tool_results_by_id.get(_tid, '') or ''
                for _r in list(_land_unchecked):
                    if _land_pushes.get(_r, 1) == 1 and _newest_run_done(_res, None if _r == 'land.yml dispatch' else _r):
                        _land_unchecked.discard(_r)
            # Not in the elif chain: `git push ... land/x && node ...wait-for-land.js land/x` is both.
            if _land_unchecked:  # no error filter: a refused foreground waiter exits 1
                _res = tool_results_by_id.get(_tid, '') or ''
                _wms = [m.group(1) for m in _wfl_run_re.finditer(_land_code(_inp.get('command') or ''))] if _name == 'Bash' else []
                _mine = [r for r in _wms if r in _land_unchecked]
                if _mine:
                    _bgm = re.search(r'\bID:\s*([0-9A-Za-z_-]{4,})', _res) if _inp.get('run_in_background') else None
                    if _bgm:
                        for _r in _mine:
                            _wfl_pending[_bgm.group(1) + '#' + _r] = _r
                    else:
                        for _vm in _wfl_verdict_re.finditer(_res):
                            if _vm.group(1) in _mine:
                                _land_unchecked.discard(_vm.group(1))
                                _land_verdict(_vm.group(1), 'REFUSED' in _vm.group(0))
                elif not _wms and _wfl_pending and (_name == 'Read' or (_name == 'Bash' and '.output' in (_inp.get('command') or ''))):
                    for _vm in _wfl_verdict_re.finditer(_res):  # a later read of a background waiter's stamped line
                        if _vm.group(1) in _wfl_pending.values():
                            _land_unchecked.discard(_vm.group(1))
                            _land_verdict(_vm.group(1), 'REFUSED' in _vm.group(0))
        _msg_ok = bool(_last_msg) and 'NO-VERIFY:' not in _last_msg
        if _msg_ok and _land_unchecked and _SAFE_RE.match(_closing()[1]) and os.environ.get('LANDUNCHECKED_REMOTE_CHECK', '1') != '0':
            # BRO-7811: land.yml deletes a land ref once it fast-forwards main, so a ref absent from origin has landed (or never
            # existed). Only a clean empty ls-remote counts; any error keeps the ref unchecked.
            for _r in [r for r in _land_unchecked if r.startswith('land/') and r not in _land_nolookup]:
                try:
                    _lr = subprocess.run(shlex.split(os.environ.get('LANDUNCHECKED_LS_REMOTE_CMD', 'git ls-remote --heads origin')) + ['refs/heads/' + _r],
                                         capture_output=True, text=True, timeout=10)
                    if _lr.returncode == 0 and not _lr.stdout.strip():
                        _land_unchecked.discard(_r)
                except Exception:
                    pass
        _stripped_owner = re.sub(r'```.*?```', '', _last_msg or '', flags=re.DOTALL)
        # OWNERMERGE (2026-09-27): the owner never merges — this repo lands via
        # land/** (land.yml). "NOT SAFE TO EXIT — waiting on your merge" used
        # to satisfy the blocker regex below; three iOS sessions in one day
        # parked finished work that way. Merge-asks only: "waiting on your
        # decision" / DECISION NEEDED stay legitimate.
        # Addressed-to-you forms only: "the owner ... merge" reads as a
        # description of the rule ("never ask the owner to merge") and false-
        # positived on the very session that shipped this gate. Quoted and
        # backticked spans are dropped too, so citing the phrase is safe.
        # Review-asks too (2026-09-28): the owner never REVIEWS either.
        # Session 01Fn6CXk parked PR #947 ~11h on "NOT SAFE TO EXIT — PR still
        # open and unreviewed" / "ready for your review", neither of which
        # matched the merge-only forms above. "Waiting ..." (not "wait") so a
        # description like "never wait for review" doesn't trip it.
        # Patterns: _MERGE_ASK_RE / _REVIEW_ASK_RE via _owner_ask() (top of script).
        _owner_scan = re.sub(r'`[^`\n]*`|"[^"\n]*"|\u201c[^\u201d\n]*\u201d', '', _stripped_owner)
        if (_msg_ok and (_opened_pr or _landed_pushed) and not _merged_pr
                and _owner_ask(_owner_scan)):
            _ve_block("OWNERMERGE")
        # A land/** push is follow-through, but not proof it landed (land.yml
        # can refuse): SAFE TO EXIT additionally needs a later run check.
        if (_msg_ok and _land_unchecked and not _merged_pr
                and _SAFE_RE.match(_closing()[1])):
            if not _ve_seen("LANDUNCHECKED") and _ve_allowed("LANDUNCHECKED"):
                print("Unchecked land push(es): " + ", ".join(sorted(_land_unchecked)), file=sys.stderr)
            _ve_block("LANDUNCHECKED")
        # BRO-7701: a REFUSED verdict is followed but not landed. 74 refused land refs sat on origin
        # (prune job, 2026-11-17) while sessions closed SAFE; the closing must say it did not land.
        if (_msg_ok and _land_refused and not _land_unchecked and not _merged_pr
                and _SAFE_RE.match(_closing()[1])
                and not re.search(r'\brefused\b|did not land|didn.t land|not landed|(?:abandon|drop|retir)\w*[^.\n]{0,60}\bland|\bland\w*[^.\n]{0,60}(?:abandon|drop|retir)', _stripped_owner, re.I)):
            # New gate (CLAUDE.md 19): advisory until 2026-11-24, then blocks. LANDREFUSED_GATE_MODE=block|advisory|off.
            if _stall_gate_blocks('LANDREFUSED_GATE_MODE', '2026-11-24T00:00:00Z'):
                if not _ve_seen("LANDREFUSED") and _ve_allowed("LANDREFUSED"):
                    print("Refused landing(s) not reported: " + ", ".join(sorted(_land_refused)), file=sys.stderr)
                _ve_block("LANDREFUSED")
            elif os.environ.get('LANDREFUSED_GATE_MODE') != 'off':
                _stall_advisory_post('LANDREFUSED', ', '.join(sorted(_land_refused)))
        if _landed_pushed:
            _merged_pr = True
        if _opened_pr and not _merged_pr and _msg_ok:
            # Strip fences here too (ship-check adversarial review found this
            # asymmetric with the status gate above) — a quoted example
            # containing blocker-shaped text must not satisfy the check.
            # Bare "blocked" dropped in favor of "blocked on" — too generic on
            # its own (matched unrelated "the cron is blocked on rate limits").
            # `NOT SAFE TO EXIT` and `draft (by design|pending)` no longer
            # count (2026-09-28): the status-line gate REQUIRES every
            # substantial-work message to end in (NOT) SAFE TO EXIT, so
            # accepting it here meant ANY parked PR passed. A still-running CI
            # run is the one common legitimate wait, so it's named explicitly;
            # anything else goes on a `PR-BLOCKER: <specific reason>` line.
            _pr_stripped = re.sub(r'```.*?```', '', _last_msg, flags=re.DOTALL)
            # `DECISION NEEDED:` sits outside the \b(...)\b group: a trailing
            # \b can never match after the colon, so it silently never matched
            # before — the bare NOT SAFE TO EXIT alternative masked that.
            if not _pr_blocker_stated(_pr_stripped):
                _ve_block("PRUNMERGED")
    except Exception:
        pass  # fail-open — never let this gate crash the rest of the script

# ─── Card-first gate (added 2026-09-28) ─────────────────────────────────────
# CLAUDE.md §6: every session files (or claims) its Linear card at the start.
# Cloud had no enforcement — the local ~/.claude notion-card-required-* gates
# never fire here — and the SessionStart banner still pointed at the retired
# notion-brain.js, so a session (01Fn6CXk, 2026-09-27) edited, pushed and
# merged a PR with no card at all. A Stop-time check, not a PreToolUse one on
# commit: a /plan-review found a PreToolUse gate too easy to wedge (compaction,
# stderr-only markers, subagents) for an every-commit block. Runs AFTER the
# PR gates so a card-less session that parks a PR hits the PR gate first.
# Stands down (and falls through) via _board_gate_enforced().
# Bypass: `NO-CARD: <reason ≥10 chars>`. Kill switch: CARD_GATE_DISABLE=1.
if os.environ.get('CARD_GATE_DISABLE', '0') != '1':
    try:
        _did_work_nc = any(
            _kind == 'tool' and _is_work_tool(_payload[0], _payload[1], _payload[2])
            for _kind, _payload in events
        )
        _nc_msg = re.sub(r'```.*?```', '', _last_msg or '', flags=re.DOTALL)
        if (_did_work_nc and 'NO-VERIFY:' not in _nc_msg
                and not re.search(r'NO-CARD:\s*\S.{9,}', _nc_msg)
                and not _session_has_card()
                and not _nocard_light_turn()
                and _board_gate_enforced()):
            _ve_block("NOCARD")
    except Exception:
        pass  # fail-open — never let this gate crash the rest of the script

# ─── Wrap-up-close-out gate (added 2026-08-25, redesigned same day) ──────────
# Real-world evidence: a session's final message read "SAFE TO EXIT — fix
# confirmed live in production, nothing outstanding" — a perfectly formatted
# status line — but when directly asked "did you run /wrap-up and /what-else?"
# the session admitted it had run neither. The session-status-line gate above
# only checks the LINE'S TEXT SHAPE; it has no way to know whether the
# mandatory close-out skill actually ran.
#
# v1 of this gate (shipped same day, PR #708) checked for a `Skill` tool_use
# with skill=='wrap-up' after the last substantial-work event. The owner
# rejected that as too weak: invoking the skill only loads its instructions
# into context — it doesn't verify the session actually DID anything wrap-up
# mandates, so a token Skill call would satisfy the gate while changing
# nothing about the real failure mode (the evidence session never touched
# its board card). Redesigned to check for the concrete ARTIFACT wrap-up.md's
# Phase 4 requires instead of the tool-name gesture: this session's Linear
# card actually closed out (Done, or parked in Backlog) via `linear-brain.js
# update` / `linear-session.js report` (originally a Notion card via
# notion-brain.js; Notion is retired, BRO-4274) — the one
# phase CLAUDE.md §6 independently mandates for every session regardless of
# size ("Session end: ... -> Done/Paused"), unlike /what-else (Phase 2, which
# Quick sessions skip) or the async-op check (Phase 3 — out of scope for THIS
# gate; since 2026-09-28 the in-flight gate above covers its agent and
# self-bound-Routine half from the transcript, CI runs stay the session's job). Satisfying this check IS the required
# outcome, not a proxy for it — it can't be gamed by going through empty
# motions the way a bare Skill call can.
#
# Detection is position-aware (mirrors the ship-check gate's scan_start
# convention: the close-out must appear STRICTLY AFTER the last
# substantial-work event, so an early close-out can't cover later, uncovered
# work — /second-opinion review, task adae199b, found this exact gaming path
# in the first "anywhere in session" draft) and tokenizes the Bash command
# with shlex rather than regex-searching the raw string (a second
# /second-opinion review of THIS redesign found the naive regex exploitable:
# this repo's own docs/commit conventions routinely quote the literal example
# `--status Done` INSIDE an unrelated --outcome/--notes argument's prose, and
# a whole-string regex can't tell that from a real flag — see
# _board_closeout_status()'s comment near the top of this script for the
# fix). Deliberately a separate, self-contained block (not nested in the
# session-status-line gate above, and NOT reusing its locals) so
# SESSION_STATUS_GATE_DISABLE can't accidentally also disable this gate via a
# NameError-then-fail-open path. Kill switch: WRAPUP_GATE_DISABLE=1 (kept
# from v1 — same gate, stronger check).
if os.environ.get('WRAPUP_GATE_DISABLE', '0') != '1':
    try:
        _last_work_idx = None
        for _i, (_kind, _payload) in enumerate(events):
            if _kind == 'tool' and _is_work_tool(_payload[0], _payload[1], _payload[2]):
                _last_work_idx = _i

        # A session that declared NO-CARD and really has no card (none filed
        # or claimed) has nothing to close; NOCARD accepted that, so NOWRAPUP
        # must too. A session that DID file a card can't use NO-CARD to skip
        # closing it (adversarial review, BRO-4274).
        _wu_no_card = (bool(re.search(r'NO-CARD:\s*\S.{9,}', re.sub(r'```.*?```', '', _last_msg or '', flags=re.DOTALL)))
                       and not _session_has_card())
        if (_last_work_idx is not None and _last_msg and 'NO-VERIFY:' not in _last_msg
                and not _wu_no_card):
            _wu_claims_safe = bool(_SAFE_RE.match(_closing()[1]))
            if _wu_claims_safe:
                _wrapup_closed_out = False
                for _i2 in range(_last_work_idx + 1, len(events)):
                    _kind2, _payload2 = events[_i2]
                    if _kind2 != 'tool':
                        continue
                    _name2, _inp2, _tid2 = _payload2
                    if _name2 == 'Bash':
                        _status_val = _board_closeout_status(_inp2.get('command') or '')
                        # A close-out that errored (is_error: exit !=0, denied, crashed)
                        # left the card as it was (BRO-4238 what-else).
                        if (_status_val in _CLOSEOUT_STATES
                                and _tid2 not in tool_error_ids
                                and not _CLOSEOUT_REFUSED_RE.search(tool_results_by_id.get(_tid2, '') or '')):
                            _wrapup_closed_out = True
                            break
                if not _wrapup_closed_out and _board_gate_enforced():
                    _ve_block("NOWRAPUP")
    except Exception:
        pass  # fail-open — never let this gate crash the rest of the script

# Detect audit sweeps: sessions that edit data/review-texts/ flag fields via Bash
# (not Edit tool), so no watched-file edit triggers the scoring gate for them.
# An "audit sweep" is a Bash command that *mutates* files under data/review-texts/.
# Mere mention of the path (e.g., in a notion-brain --notes arg, a ls/grep, or a
# git log string) is NOT a sweep — those tripped this flag for the entire session
# and slapped the scoring-delta gate onto every unrelated edit. Require both:
# the path appears AND a write primitive appears in the same command.
#
# The heredoc-body-stripping helper used below is now defined near the top
# of the script (hoisted 2026-08-25 so the wrap-up-close-out gate can also
# use it before this point in the file executes) — see that definition's
# comment for the stripping rationale and known gaps.

# Keep the matcher outside the hook's line budget. The cwd fallback also
# supports the controlled hook copies used by the heredoc regression tests.
import runpy
_audit_lib = os.path.join(os.environ.get('VE_REPO_ROOT', ''), 'scripts/lib/verify_edits_writes.py')
if not os.path.isfile(_audit_lib) and not os.environ.get('VE_MAC_MASTER'):
    _audit_lib = os.path.join(os.getcwd(), 'scripts/lib/verify_edits_writes.py')
try:
    _audit_match = runpy.run_path(_audit_lib)['is_review_texts_write']
except Exception:
    if not os.environ.get('VE_MAC_MASTER'):
        print('AUDIT_MATCHER_MISSING')
        sys.exit(0)
    _audit_match = lambda _cmd: False  # the Mac hook runs in every project, with or without this repo

def _is_review_texts_write(cmd: str) -> bool:
    return _audit_match(_strip_heredocs(cmd)) if cmd else False

sweep_write_count = sum(
    1 for kind, payload in events
    if kind == 'tool' and payload[0] == 'Bash'
    and _is_review_texts_write(payload[1].get('command', '') or '')
)
ran_audit_sweep = sweep_write_count > 0

# Human-time-estimate gate (added 2026-05-30): fires on every Stop, even with
# no edit. The user said "sessions make bad decisions based on these inflated
# estimates" — catching it must not require a code edit to have happened.
import re as _ht_re
_HUMAN_TIME_ESTIMATE_RE = _ht_re.compile(
    r'\b('
    r'half\s+a?\s*day|'
    r'(?:a\s+)?couple\s+(?:of\s+)?(?:hours?|days?|weeks?)|'
    r'(?:a\s+)?few\s+(?:hours?|days?|weeks?)|'
    r'(?:will|would|should|gonna|going\s+to|takes?|estimate(?:d|s)?|need|require(?:s|d)?)\s+'
    r'(?:about\s+|roughly\s+|~|approximately\s+)?'
    r'\d{1,3}\s*(?:[-–]\s*\d{1,3}\s*)?'
    r'(?:hours?|days?|weeks?|hrs?)|'
    r'\d{1,3}\s*(?:hours?|days?|weeks?)\s+(?:of\s+)?(?:work|effort|engineering|coding|editing)'
    r')\b',
    _ht_re.IGNORECASE,
)
for _i in range(len(events) - 1, -1, -1):
    _k, _p = events[_i]
    if _k == 'text':
        _txt = _p or ''
        _m = _HUMAN_TIME_ESTIMATE_RE.search(_txt)
        if _m and (not _VE_ONLY or 'HUMAN_TIME_ESTIMATE' in _VE_ONLY) and 'NO-VERIFY:' not in _txt and not _ve_seen('HUMAN_TIME_ESTIMATE'):
            print(f"HUMAN_TIME_ESTIMATE:{_m.group(1)}")
            sys.exit(0)
        break  # only the most recent assistant_text counts

# NO-VERIFY satisfaction persists for this edit-set across later turns (card 387).
# New qualifying edits or sweep writes change the fingerprint and re-arm gates.
_edit_fingerprint = total_qualifying_edits * 1000003 + sweep_write_count
_state_path = '/tmp/verify-edits-satisfied-' + \
    hashlib.md5(sys.argv[1].encode()).hexdigest()[:16] + '.json'

def _read_verify_state():
    # Must return a dict — a non-dict value (e.g. corrupted/tampered state
    # file containing a bare number or list) would raise on the .get() call
    # below with no enclosing try/except in this script (unlike
    # finish-line-gate.sh, which fails open on ANY exception by design).
    # That crash would print nothing, bash would see an empty $result, and
    # the gate would silently pass — a fail-OPEN path in a script that's
    # meant to fail closed. Guard it here instead (ship-check finding, card 387).
    try:
        with open(_state_path) as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}

def _write_verify_state(fp):
    try:
        with open(_state_path, 'w') as f:
            json.dump({'bypassSatisfiedAt': fp}, f)
    except OSError:
        pass

# ─── Loose-ends gate (LOOSEENDS, BRO-5881, 2026-10-22) ──────────────────────
# Owner: sessions say SAFE TO EXIT while the same message still holds an open
# decision, an offer to do more, or work that was not finished or carded.
# Real closings from 40 sessions (2026-10-21): "Tell me if you want even that
# one turned off", "BRO-5582 is paused because it needs an owner call ...
# nothing is needed from you", "committed locally but not pushed or landed",
# "I could not confirm that the final follow-up commit has deployed", "I left
# it unfiled", "left three minor review notes for later", "I'll recheck it on
# Oct 22" (nothing armed to do so), "Both will happen naturally". Each phrase
# below is one of those families. The closing line itself is not scanned.
# Deferrals ("for later", "still open") pass with a BACKLOG-OK: line (carded,
# can wait); offers, hidden owner calls and unfinished work never do.
# Loop guard: blocks once per turn chain. Kill switch LOOSEENDS_GATE_DISABLE=1.
_LOOSE_HARD_RE = re.compile(
    r"\b(?:want me to|should I|shall I|would you like(?: me)? to|do you want(?: me)? to"
    r"|(?:tell me|let me know) (?:if|whether) you(?:'d)? (?:want|like|prefer)"
    r"|committed locally|(?:I|it|this|that|they|the \w+) (?:has|have|was|were|is|are)(?:n['\u2019]t| not) (?:yet )?(?:been )?(?:pushed|landed|deployed)"
    r"|(?:could not|couldn['\u2019]t|was unable to|unable to) (?:confirm|verify)|verified:? partly|partly verified"
    r"|(?:didn['\u2019]t|did not|couldn['\u2019]t|could not) (?:get )?fix\b|(?:isn['\u2019]t|wasn['\u2019]t|aren['\u2019]t|not yet|still not) fixed"
    r"|left (?:it|them|this|that|those) (?:alone|unfiled|unfixed)|\bunfiled\b"
    r"|\bI(?:'ll| will) (?:re-?)?check\b|will happen naturally"
    r"|\bI (?:haven['\u2019]t|have not) (?:yet )?(?:run|seen|checked|verified|confirmed|tested|deleted)\b(?!\s+(?:any\b|anything|a single|no\b|out\b|over\b|into\b|errors?\b|issues?\b|problems?\b|failures?\b|regressions?\b|an? (?:problem|regression|failure|error|issue)\b))"
    r"|\bI (?:didn['\u2019]t|did not) (?:yet )?(?:run|see|check|verify|confirm|test|delete)\b(?!\s+(?:any\b|anything|a single|no\b|out\b|over\b|into\b|errors?\b|issues?\b|problems?\b|failures?\b|regressions?\b|an? (?:problem|regression|failure|error|issue)\b)))",
    re.IGNORECASE)
# Phrases that a negation earlier in the same sentence turns into a finished
# statement ("Nothing here needs an owner decision", "No longer waiting on
# your answer"), so they are skipped when one precedes them.
_LOOSE_NEGATABLE_RE = re.compile(
    r"\b(?:needs? (?:an? |your )?(?:owner|human)(?:'s)? (?:call|decision|approval|answer|input)"
    r"|or (?:the owner|you) decides?"
    r"|\b(?:is|it['\u2019]s|that['\u2019]s) your call\b"
    # BRO-6020: SAFE TO ARCHIVE while still waiting on a run or another
    # session's result is exactly the case KEEP OPEN exists for.
    r"|(?<!was )(?<!were )(?<!been )(?<!after )(?<!stopped )(?<!done )\bwaiting (?:on|for)\b"
    r"|\b(?:once|when|after) (?:it|that|they|the (?:other|child|worker|started) sessions?) (?:finishes|lands|reports back|comes back|is done)\b"
    r")",
    re.IGNORECASE)
_LOOSE_DEFER_RE = re.compile(
    r"\b(?:(?:left|leave|leaving|saved?|saving|parked?|held|kept)\b[^.\n]{0,50}\bfor later"
    r"|still (?:open|unresolved|broken|failing)|still (?:has|needs) to\b)",
    re.IGNORECASE)
_LOOSE_NEG_RE = re.compile(r"\b(?:no|nothing|nobody|not|never|none|zero|no longer|without)\b|n['\u2019]t\b", re.IGNORECASE)

def _loose_end(body, backlog_ok):
    m = _LOOSE_HARD_RE.search(body)
    if m:
        return m
    for m in _LOOSE_NEGATABLE_RE.finditer(body):
        sent = re.split(r'[.!?;\n]', body[:m.start()])[-1]
        if not _LOOSE_NEG_RE.search(sent):
            return m
    return None if backlog_ok else _LOOSE_DEFER_RE.search(body)

if os.environ.get('LOOSEENDS_GATE_DISABLE', '0') != '1':
    try:
        _le_text, _le_last = _closing()
        if (_SAFE_RE.match(_le_last) and 'NO-VERIFY:' not in (_last_msg or '')
                and not _ve_seen('LOOSEENDS')):
            _le_body = '\n'.join(ln for ln in _le_text.splitlines()
                                 if not _STATUS_RE.match(ln.strip()))
            _le_m = _loose_end(_le_body, _backlog_ok(_le_text))
            if not _le_m and _backlog_weak(_le_text):
                # BRO-8773: a BACKLOG-OK line is itself a deferral; with no blocker
                # class it is a card for work this session could do.
                _le_m = _BACKLOG_LINE_RE.search(_le_body) or re.search(r'BACKLOG-OK', _le_body, re.IGNORECASE)
            if _le_m:
                _s = max(0, _le_m.start() - 40)
                sys.stderr.write('   loose end: "...%s..."\n' % re.sub(r'\s+', ' ', _le_body[_s:_le_m.end() + 40]).strip())
                _backlog_weak_note(_le_text)
                _ve_block("LOOSEENDS")
    except Exception:
        pass  # fail-open — never let this gate crash the rest of the script

# ─── Queued-not-fixed gate (QUEUEDNOTFIXED, BRO-8914, 2026-12-07) ───────────
# Owner 2026-12-07: a reported problem is fixed in this session; a card is never the fix.
# Blocks a closing that puts the fix on the board / in a queue, unless the owner must act or NO-VERIFY:.
# Kill switch: QUEUEDNOTFIXED_GATE_DISABLE=1.
_QUEUED_RE = re.compile(
    r"\b(?:added|filed|queued|put|created|logged|opened|left|parked)\b[^.!?\n]{0,60}"
    r"\b(?:cards?|tasks?|issues?|tickets?|items?)\b[^.!?\n]{0,60}"
    r"\b(?:board|queue|backlog|workers?|later|follow[- ]?ups?)\b"
    r"|\b(?:queued|left|parked)\b[^.!?\n]{0,40}\bfor (?:the |an? )?(?:board(?:['\u2019]s)? )?(?:automatic |background )?(?:workers?|later|next session)\b"
    r"|\b(?:it|the fix|this|that)(?:['\u2019]s| is) (?:queued|on the (?:project )?board)\b",
    re.IGNORECASE)
_QUEUED_DONE_RE = re.compile(r"\b(?:fixed|landed|shipped|deployed|is (?:now )?live|went live)\b", re.IGNORECASE)
_QUEUED_NEG_RE = re.compile(r"\b(?:no|not|never|without|nobody|instead|rather|stop(?:ped)?)\b|n['\u2019]t\b", re.IGNORECASE)

def _queued_not_fixed(body):
    body = re.sub(r'"[^"\n]*"|\u201c[^\u201d\n]*\u201d|\u2018[^\u2019\n]*\u2019|`[^`\n]+`'
                  r"|(?<!\w)'[^'\n]{1,60}'(?!\w)", '', body)
    for m in _QUEUED_RE.finditer(body):
        clause = re.split(r'[.;:!?\n\u2014\u2013]', body[max(0, m.start() - 60):m.start()])[-1]
        if _QUEUED_NEG_RE.search(clause):
            continue
        # The card was only the record of a fix done here ("created the card, then fixed it"):
        # the same sentence says the fix happened, so nothing was handed off.
        _a = max(body.rfind(c, 0, m.start()) for c in '.!?\n') + 1
        _z = min([i for i in (body.find(c, m.end()) for c in '.!?\n') if i >= 0] or [len(body)])
        if _QUEUED_DONE_RE.search(body[_a:_z]):
            continue
        return m, body
    return None, body

if os.environ.get('QUEUEDNOTFIXED_GATE_DISABLE', '0') != '1':
    try:
        _qn_text, _qn_last = _closing()
        if ('NO-VERIFY:' not in (_last_msg or '')
                and not _owner_must_act(_qn_text)
                and not _ve_seen('QUEUEDNOTFIXED')):
            _qn_body = '\n'.join(_VERDICT_TOKEN_RE.sub(' ', ln) for ln in _qn_text.splitlines())
            _qn_m, _qn_clean = _queued_not_fixed(_qn_body)
            if _qn_m:
                _s = max(0, _qn_m.start() - 40)
                sys.stderr.write('   queued instead of fixed: "...%s..."\n' % re.sub(r'\s+', ' ', _qn_clean[_s:_qn_m.end() + 40]).strip())
                _ve_block("QUEUEDNOTFIXED")
    except Exception:
        pass  # fail-open — never let this gate crash the rest of the script

# ─── Schedule ask helper (for WAKELESS; the standalone gate was cut, BRO-8337) ──
# A closing that asks the owner to approve, allow, tap or "yes" a schedule / trigger /
# reminder / check-in / wake is not an owner ask, so it never excuses WAKELESS. A
# NOT-BEFORE card (linear-brain.js create --dispatch --not-before) needs no tap.
# Negated mentions ("never ask the owner to approve a schedule") do not count.
_SCHED_NOUN = r"(?:schedul\w*|scheduled task|(?:create_)?trigger|send_later|reminder|check-?in|wake-?up|routine|cron)"
_SCHEDULE_ASK_RE = re.compile(
    r"\b(?:approve|allow|tap|accept|confirm|authori[sz]e|ok(?:ay)?)\b[^.\n]{0,60}?\b" + _SCHED_NOUN + r"\b"
    r"|\b(?:reply|say|answer|respond)(?:\s+with)?\s+[\"'\u201c]?yes\b[^.\n]{0,60}?\b" + _SCHED_NOUN + r"\b"
    r"|\bschedule it\b"
    r"|\b(?:want|should|shall)\s+(?:me|I)\s+(?:to\s+)?(?:set up|schedule|arm|create)\b[^.\n]{0,40}?\b" + _SCHED_NOUN + r"\b",
    re.IGNORECASE)

_SCHED_ASK_LINE_RE = re.compile(
    r"^[ \t>*_-]*(?:you need to|action needed|keep open|decision needed|default|my recommendation|option [a-d]\b)",
    re.IGNORECASE)

def _schedule_ask(text):
    """The closing asks the owner to approve/allow/"yes" a schedule (BRO-7880)."""
    # Only lines that address the owner count: "You need to:", the verdict /
    # DECISION lines, and questions. A report that quotes an old ask ("this
    # session's 'reply yes to schedule it' is now blocked") is not an ask.
    text = '\n'.join(l for l in (text or '').splitlines()
                     if _SCHED_ASK_LINE_RE.match(l) or l.rstrip().endswith('?'))
    text = _VERDICT_TOKEN_RE.sub(' ', text)
    for m in _SCHEDULE_ASK_RE.finditer(text):
        clause = re.split(r'[.;:!?\n\u2014\u2013]', text[max(0, m.start() - 40):m.start()])[-1]
        if not _NEGATION_RE.search(clause) and not _NEGATION_RE.search(m.group(0)):
            return True
    return False

# ─── Wake gate (WAKELESS, BRO-5881, 2026-10-22) ─────────────────────────────
# Owner: sessions end "NOT SAFE TO EXIT — waiting on X" and never come back;
# a day later X is long done and nobody checked. Real case (session 014vS4Wn,
# 2026-10-21): "I'll check it at 14:56 and wrap up if it passes ... NOT SAFE
# TO EXIT", nothing armed, idle 11h. Self-scheduled send_later/create_trigger
# are denied in cloud (block-prompting-remote-tools.sh: each prompts the
# owner's phone), so the wake must come from something already running:
# a background Bash or Monitor without a completion notice, a background
# Agent, a started session (plus CHILDWATCH below), a self-bound Routine the owner
# asked for, or a PR subscription. A NOT SAFE that waits on the owner
# (DECISION NEEDED:, or a "You need to:" line that is not "nothing") needs no
# wake. Kill switch WAKELESS_GATE_DISABLE=1. Fail-open.
# A REPORT-BACK child (REPORT-BACK: + BUDGET: lines) is CHILDSTALL's (below).
_cs_on = (os.environ.get('CHILDSTALL_GATE_DISABLE', '0') != '1' and any(_report_back_prompt)
          and os.environ.get('CLAUDE_CODE_REMOTE') == 'true')
if os.environ.get('WAKELESS_GATE_DISABLE', '0') != '1' and not _cs_on:
    try:
        _wk_text, _wk_last = _closing()
        if (_KEEP_RE.match(_wk_last) and 'NO-VERIFY:' not in (_last_msg or '')
                and not _ve_seen('WAKELESS')):
            _wk_owner = (_owner_must_act(_wk_text) and not _schedule_ask(_wk_text)) or bool(re.search(r'\bfires into this session\b', _wk_last, re.I))  # routine host (BRO-6020)
            _lw = _live_work()
            if not _wk_owner and not (_lw['triggers'] or _lw['agents'] or _lw['children']
                                      or _lw['waits'] or _lw['pr_watch']):
                _ve_block("WAKELESS")
        # WAKEPROMISE (BRO-7183): no verdict line (Mac, routines) but the prose promises later
        # action ("I'll check back", "I'm continuing"). SAFE TO ARCHIVE is LOOSEENDS', KEEP OPEN
        # is above. Advisory (ledger row) until PROMISE_GATE_MODE=block.
        elif (not _STATUS_RE.match(_wk_last) and 'NO-VERIFY:' not in (_last_msg or '')
                and _PROMISE_RE.search(_wk_text) and not _ve_seen('WAKEPROMISE')
                and '?' not in (_wk_text.strip().split('\n\n') or [''])[-1]
                and not _owner_must_act(_wk_text)):
            _lw = _live_work()
            if not (_lw['triggers'] or _lw['agents'] or _lw['children'] or _lw['waits'] or _lw['pr_watch']):
                if _stall_gate_blocks('PROMISE_GATE_MODE'):
                    _ve_block("WAKEPROMISE")
                elif os.environ.get('PROMISE_GATE_MODE') != 'off':
                    _stall_advisory_post('WAKEPROMISE', _PROMISE_RE.search(_wk_text).group(0))
                    try:
                        import time
                        _pd = os.path.join(os.path.expanduser('~'), '.claude', 'state')
                        os.makedirs(_pd, exist_ok=True)
                        with open(os.path.join(_pd, 'wake-promise-advisory.jsonl'), 'a') as _pf:
                            _pf.write(json.dumps({'at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'session': os.environ.get('CLAUDE_CODE_SESSION_ID', ''),
                                                  'phrase': _PROMISE_RE.search(_wk_text).group(0)}) + '\n')
                    except Exception:
                        pass
    except Exception:
        pass  # fail-open — never let this gate crash the rest of the script

# ─── Child-wait gates (CHILDWAIT BRO-6264, CHILDJOBS + CHILDWATCH BRO-6717) ─
# CHILDWAIT/CHILDJOBS: KEEP OPEN on a child's CI/jobs requires a live wake.
# CHILDWATCH: KEEP OPEN on a child needs child-idle-watch; fresh long watches
# advise --minutes 3 (BRO-7378). CHILDSTALL: a REPORT-BACK child needs live
# work or a report/question to @parent since its last message (BRO-7183).
# Decisions: scripts/lib/child-session-wait-guard.js; switches <CODE>_GATE_DISABLE=1.
_CW_ALL = ('CHILDSTALL', 'CHILDWAIT', 'CHILDJOBS', 'CHILDWATCH', 'DEADWAIT', 'OPENCLAIM')
_CW_CODES = [c for c in _CW_ALL if os.environ.get(c + '_GATE_DISABLE', '0') != '1' and not _ve_seen(c)]
if _CW_CODES:
    try:
        _cw_text, _cw_last = _closing()
        _cw_js = os.path.join(os.environ.get('VE_REPO_ROOT', ''), 'scripts', 'lib', 'child-session-wait-guard.js')
        _cw_keep = bool(_KEEP_RE.match(_cw_last)) and not _owner_must_act(_cw_text)
        _cw_stall = _cs_on and 'CHILDSTALL' in _CW_CODES
        # OPENCLAIM (BRO-7183 phase 2): a no-human routine leaving a claimed card open.
        _OC_RT = re.compile(r'^\s*New [\w-]+ firing\b|\bRead docs/cloud-routines/\S+\.md\b[^\n]*\bfollow\b|\bno human is (?:watching|in the session)\b', re.I)
        _oc_on = 'OPENCLAIM' in _CW_CODES and bool(_user_prompts and _OC_RT.search(_user_prompts[0]))
        if 'NO-VERIFY:' not in (_last_msg or '') and os.path.isfile(_cw_js) and (_cw_keep or _cw_stall or _oc_on):
            import subprocess, time
            from datetime import datetime
            _cw_done = {m for k, p in events if k in ('user_notice', 'user_text')
                        for n in re.findall(r'<task-notification>(.*?)</task-notification>', p or '', re.DOTALL)  # a Monitor <event> without <status> is progress
                        if '<status>' in re.sub(r'<event>.*?</event>', '', n, flags=re.DOTALL) or '<event>' not in n
                        for m in re.findall(r'^.*?<task-id>\s*([^<\s]+)\s*</task-id>', n, re.DOTALL)}  # first id only, as _live_work
            _cw_tools = []
            for _i, (_k, _p) in enumerate(events):
                if _k != 'tool':
                    continue
                _nm, _inp, _tid = _p
                _inp = _inp if isinstance(_inp, dict) else {}
                if _nm == 'TaskStop':
                    _cw_done.add(str(_inp.get('task_id') or _inp.get('taskId') or ''))
                _bm = re.search(r'\bID:\s*([0-9A-Za-z_-]{4,})|\bMonitor started \(task\s+([0-9A-Za-z_-]{4,})', tool_results_by_id.get(_tid, '') or '')
                _cw_ts = result_ts_by_id.get(_tid, '')
                try:
                    _cw_ts = datetime.fromisoformat(_cw_ts.replace('Z', '+00:00')).timestamp() * 1000 if _cw_ts else None
                except Exception:
                    _cw_ts = None
                _cw_tools.append({'idx': _i, 'name': _nm, 'input': _inp, 'ok': _tid not in tool_error_ids,
                                  'taskId': (_bm.group(1) or _bm.group(2)) if _bm else None, 'startedAt': _cw_ts,
                                  'result': (tool_results_by_id.get(_tid, '') or '')[:300] if (_nm == 'Bash' or re.search(r'(?:^|__)send_?message$', _nm or '', re.I)) else ''})
            # The parent's latest message (a cross-session delivery, also via
            # ReadNotifications) or the owner's prompt: a report must follow it.
            _cw_anchor = max([_j for _j, (_k, _p) in enumerate(events) if _k == 'user_human' or (
                _k in ('user_notice', 'user_text') and '<cross-session-message' in (_p or '')) or (
                _k == 'tool' and _p[0] == 'ReadNotifications'
                and '<cross-session-message' in (tool_results_by_id.get(_p[2], '') or ''))] or [-1])
            _cw_pids = sorted(set(re.findall(r'<cross-session-message from-session=\\?"([^"\\]+)', '\n'.join(
                [_p for _k, _p in events if _k in ('user_notice', 'user_text')]
                + [tool_results_by_id.get(_p[2], '') or '' for _k, _p in events if _k == 'tool' and _p[0] == 'ReadNotifications']))))
            _cw = subprocess.run(['node', _cw_js], capture_output=True, text=True, timeout=10, input=json.dumps({
                'firstPrompt': '\n'.join(_user_prompts + [t for t in _report_back_prompt if t][:1]), 'closing': _cw_text + '\n' + _cw_last, 'tools': _cw_tools,
                'done': sorted(_cw_done), 'env': {k: v for k, v in os.environ.items() if k.endswith('PARENT_SESSION_ID')},
                'all': True, 'now': time.time() * 1000, 'skip': [c for c in _CW_ALL if c not in _CW_CODES or (c == 'DEADWAIT' and not _stall_gate_blocks('DEADWAIT_GATE_MODE', '2026-11-21T00:00:00Z'))],
                'liveChildren': _live_work()['children'] if _cw_keep else [], 'keepOpen': _cw_keep, 'stall': _cw_stall,
                'childCreatedAt': _live_work()['childCreatedAt'] if _cw_keep else {},
                'reportBack': True, 'anchor': _cw_anchor, 'parentIds': _cw_pids, 'openClaim': _oc_on,
                'ocAnchor': max([_j for _j, (_k, _p) in enumerate(events) if _k == 'user_human' or (_k == 'user_text' and _OC_RT.search(_p or ''))] or [-1]),
                'otherLive': bool((_cw_stall or _oc_on or _cw_keep) and (lambda w: w['agents'] or w['pr_watch'] or w['triggers'])(_live_work()))}))
            sys.stderr.write(('⚠️  CHILDWAIT: ' + _cw.stderr.strip()[:200] + '\n') if _cw.stderr.strip() else '')
            _cw_res = json.loads(_cw.stdout or '{}')
            for _cw_advisory in _cw_res.get('advisories', []):
                sys.stderr.write('CHILDWATCH advisory: ' + _cw_advisory + '\n')
            if _cw_res.get('code') == 'OPENCLAIM' and _stall_gate_blocks('OPENCLAIM_GATE_MODE'):
                _ve_block('OPENCLAIM')
            elif _cw_res.get('code') == 'OPENCLAIM':
              if os.environ.get('OPENCLAIM_GATE_MODE') != 'off':
                _stall_advisory_post('OPENCLAIM', _cw_res.get('cards'))
                _pd = os.path.join(os.path.expanduser('~'), '.claude', 'state')
                os.makedirs(_pd, exist_ok=True)
                with open(os.path.join(_pd, 'open-claim-advisory.jsonl'), 'a') as _pf:
                    _pf.write(json.dumps({'at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'session': os.environ.get('CLAUDE_CODE_SESSION_ID', ''), 'cards': _cw_res.get('cards')}) + '\n')
            elif _cw_res.get('code') == 'DEADWAIT' and not _stall_gate_blocks('DEADWAIT_GATE_MODE', '2026-11-21T00:00:00Z'):
                # advisory mode (DEADWAIT_GATE_MODE=advisory): ledger row only
                if os.environ.get('DEADWAIT_GATE_MODE') != 'off':
                    _stall_advisory_post('DEADWAIT', _cw_res.get('target'))
            elif _cw_res.get('block') and (_cw_res.get('code') or 'CHILDWAIT') in _CW_CODES:
                if _cw_res.get('wrongTool'):
                    sys.stderr.write('   SendMessage was used for the report: it is the in-process teammate transport and never reaches the parent session.\n')
                _ve_block(_cw_res.get('code') or 'CHILDWAIT')  # an older guard returns no code
    except Exception:
        pass  # fail-open

# ─── New-session-ask gate (NEWSESSIONASK, BRO-7918, 2026-11-21) ─────────────
# A closing that tells the owner to "start a new session" / "open a fresh session and
# tell it ..." is blocked: the owner never starts sessions. The matcher is
# scripts/lib/new-session-ask.js (negations and quoted mentions do not count).
# Kill switch NEWSESSIONASK_GATE_DISABLE=1. Fail-open.
if os.environ.get('NEWSESSIONASK_GATE_DISABLE', '0') != '1':
    try:
        _ns_text, _ns_last = _closing()
        if 'NO-VERIFY:' not in (_last_msg or '') and not _ve_seen('NEWSESSIONASK'):
            import subprocess
            _ns_js = os.path.join(os.environ.get('VE_REPO_ROOT', ''), 'scripts', 'lib', 'new-session-ask.js')
            if os.path.isfile(_ns_js):
                _ns = json.loads(subprocess.run(['node', _ns_js], capture_output=True, text=True, timeout=10,
                                                input=json.dumps({'text': _ns_text + '\n' + _ns_last})).stdout or '{}')
                if _ns.get('block'):
                    _ve_block('NEWSESSIONASK')
    except SystemExit:
        raise
    except Exception:
        pass  # fail-open

# ─── Clear-closing gate (CLEARCLOSE, BRO-5910, 2026-10-22) ──────────────────
# After real work, say what is running, whether the owner must act, and why.
# Keep technical ids/paths out of the closing (CLOUD.md and wrap-up.md).
# A confirmed background pause can use a concise KEEP OPEN with its reason.
# Blocks once per chain; fails open. Kill switch: CLEARCLOSE_GATE_DISABLE=1.
_CC_ID_RE = re.compile(r'\bBRO-\d+\b|\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b|`'
                       r'|\b[\w.-]*[A-Za-z][\w.-]*/[\w./-]+\.[A-Za-z]\w{0,4}\b|\bsession_[0-9A-Za-z]{10,}')
# Gate tokens other hooks require in the closing; they are not prose for the owner.
_CC_TOKEN_RE = re.compile(r'^\W*(?:NO-[A-Z-]+|BACKLOG-OK|PR-BLOCKER|DISPATCHED)\**:')
if os.environ.get('CLEARCLOSE_GATE_DISABLE', '0') != '1':
    try:
        _cc_text, _cc_last = _closing()
        # RULE21 BRO-7653: a live background pause needs a reason and a wake,
        # while archive claims and owner decisions still need the full closing.
        _cc_pause = (_KEEP_RE.match(_cc_last) and not _LEGACY_STATUS_RE.match(_cc_last)
                     and len(re.findall(r'\w+', _KEEP_RE.sub('', _cc_last, count=1))) >= 2
                     and not _owner_must_act(_cc_text) and bool(_live_work()['confirmed_waits']))
        if (_STATUS_RE.match(_cc_last) and 'NO-VERIFY:' not in (_last_msg or '')
                and not _cc_pause
                and not _ve_seen('CLEARCLOSE')
                and (total_qualifying_edits > 0 or any(_k == 'tool' and _is_work_tool(_p[0], _p[1], _p[2])
                                                       for _k, _p in events))):
            _cc_miss = []
            if not re.search(r'(?im)^\W*still running:|nothing is (?:still )?running', _cc_text):
                _cc_miss.append('a "Still running: ..." (or "Nothing is still running.") line')
            if not re.search(r'(?im)^\W*you need to:|nothing (?:is )?needed from you', _cc_text):
                _cc_miss.append('a "You need to: ..." (or "Nothing needed from you.") line')
            if not _SAFE_RE.match(_cc_last) and len(re.findall(r'\w+', _STATUS_RE.sub('', _cc_last, count=1))) < 2:
                _cc_miss.append('a reason on the KEEP OPEN / ACTION NEEDED FROM YOU line (what is pending and what wakes you, or what the owner must do)')
            # Last four plain lines: fenced blocks dropped, and the gate tokens other
            # hooks require in the closing (NO-SHIP-CHECK:, BACKLOG-OK:, ...) skipped.
            _cc_raw = [ln.strip() for ln in re.sub(r'```.*?```', '', _last_msg or '', flags=re.DOTALL).splitlines()
                       if ln.strip() and not _CC_TOKEN_RE.match(ln.strip())
                       and not ln.lstrip().startswith('>') and not _CLOSE_DIVIDER_RE.match(ln)]
            _cc_tail = '\n'.join(_cc_raw[-4:])
            _cc_id = _CC_ID_RE.search(re.sub(r'https?://\S+', ' ', _cc_tail))  # the one allowed URL
            if _cc_id:
                _cc_miss.append('plain words in the last lines (found "%s": no card ids, commit hashes, file paths or code there)' % _cc_id.group(0))
            if _cc_miss:
                sys.stderr.write('   closing block is missing: ' + '; '.join(_cc_miss) + '\n')
                _ve_block("CLEARCLOSE")
    except Exception:
        pass  # fail-open — never let this gate crash the rest of the script

# ─── Owner-ask plain-words check (OWNERASKPLAIN, BRO-9096) — ADVISORY ───────────
# Owner, 2026-12-09: "BRO 3235 needs work" is not something they can act on. An ask the owner must act
# on (DECISION NEEDED, or a non-empty "You need to:") must (1) name no bare card id inside the ask
# lines and (2) carry a tappable claude.ai link somewhere in the message. Cloud sessions only; a
# REPORT-BACK child is exempt (its reader is the parent, not the owner). Advisory first (CLAUDE.md
# rule 19): prints one stderr line and records a card comment, never blocks.
# OWNERASK_PLAIN_MODE=off silences it. Pure helper, exercised by tests/unit/owner-ask-plain.test.mjs.
_OA_BRO_RE = re.compile(r'\bBRO[- ]?\d{2,6}\b', re.IGNORECASE)
_OA_LINK_RE = re.compile(r'https://claude\.ai/\S+')
_OA_VERDICT_RE = re.compile(r'^\W*(?:(?:NOT )?SAFE TO (?:EXIT|ARCHIVE)|KEEP OPEN|ACTION NEEDED FROM YOU)\b')

def _owner_ask_plain_problems(msg):
    """[] when the owner ask is plain and findable; else short problem strings. Messages that ask nothing return []."""
    text = re.sub(r'```.*?```', '', msg or '', flags=re.DOTALL)
    if not _owner_must_act(text):
        return []
    problems = []
    ask_lines, in_block = [], False
    for ln in text.splitlines():
        st = ln.strip()
        if _DECISION_LINE_RE.match(ln):
            in_block = True
        elif in_block and (not st or _OA_VERDICT_RE.match(st)):
            in_block = False
        if in_block:
            ask_lines.append(st)
        elif re.match(r'^\W*You need to:?\s*(.*)$', st, re.IGNORECASE) and _owner_must_act(st):
            ask_lines.append(st)
    ask_lines = [ln for ln in ask_lines if not _CC_TOKEN_RE.match(ln) and 'REPORT-BACK' not in ln]
    bare = _OA_BRO_RE.search(re.sub(r'https?://\S+', ' ', '\n'.join(ask_lines)))
    if bare:
        problems.append('bare card id "%s" in the ask: say what it is in plain words' % bare.group(0))
    if not _OA_LINK_RE.search(text):
        problems.append('no claude.ai link in an ask the owner must act on (add this session\'s link so they can tap and answer)')
    return problems

if os.environ.get('OWNERASK_PLAIN_MODE', '') != 'off' and os.environ.get('CLAUDE_CODE_REMOTE') == 'true' and not any(_report_back_prompt):
    try:
        _oa_problems = _owner_ask_plain_problems(_last_msg)
        if _oa_problems:
            sys.stderr.write('   OWNERASKPLAIN (advisory): ' + '; '.join(_oa_problems) + '\n')
            _stall_advisory_post('OWNERASKPLAIN', '; '.join(_oa_problems))
    except Exception:
        pass  # fail-open

# ─── Cloud finish-line chain (BRO-4238 phase 2) ──────────────────────────────
# Port of the Mac finish-line-gate's Gates 1 and 4 into the cloud Stop hook.
# A SAFE TO EXIT claim after code edits needs (a) a review since those edits,
# (b) an actual /what-else run and (c) an actual /wrap-up run for this piece
# of work. Before this, the only review gate here fired for scripts/lib/ alone
# (and never for workflows, which EXEMPT_SUBSTRINGS drops), so a session
# edited .claude/hooks/*.sh, claimed SAFE TO EXIT and ran neither until the
# owner asked (2026-09-29).
# Parity with the Mac gate (BRO-4367, same day: a session ran /second-opinion
# plus an Agent "code review", did wrap-up "by hand" and passed): only Skill
# calls or owner-typed slash commands count (an Agent description or a codex
# call is not a review here; the older UNSHIPCHECKED gate still accepts them),
# a session with more than CHAIN_BIG_SESSION_EDITS code edits needs /ship-check
# or /code-review, and /wrap-up must actually run. NOWRAPUP above still
# requires wrap-up's real outcome (the Linear close-out) on top of this.
# Mid-work Stops (NOT SAFE TO EXIT) are left alone. Bypass: NO-SHIP-CHECK:
# <reason> for the review (NO-VERIFY: waives execution evidence only),
# NO-WHAT-ELSE: <reason> and NO-WRAP-UP: <reason> for the other two.
# Kill switch: CLOUD_CHAIN_GATE_DISABLE=1. Fails open on any error.
CHAIN_TRIGGER_DIRS = ('/src/', '/scripts/', '/.claude/hooks/', '/.github/workflows/', '/supabase/')
CHAIN_TRIGGER_EXTS = CODE_EXTS + ('.yml', '.yaml', '.sql')
CHAIN_STRONG_REVIEWS = ('ship-check', 'code-review')
CHAIN_REVIEW_SKILLS = CHAIN_STRONG_REVIEWS + ('second-opinion',)
CHAIN_BIG_SESSION_EDITS = 15   # Mac BIG_SESSION_EDITS
CHAIN_FIXUP_BUDGET = 8   # edits right after a review are its fixups (Mac FIXUP_BUDGET)
# BRO-5068: started sessions sometimes lack .claude/commands ("Unknown skill"). A failed
# Skill call is not a run; reading that command's file after the failure is (by hand).
CHAIN_FALLBACK_FILES = {
    'ship-check': ('.claude/commands/ship-check.md', '.agents/skills/ship-check/SKILL.md'),
    'second-opinion': ('.claude/commands/second-opinion.md', '.agents/skills/second-opinion/SKILL.md'),
    'what-else': ('.claude/commands/what-else.md',),
    'wrap-up': ('.claude/commands/wrap-up.md',),
}
# A bypass whose only reason is "the command did not load" is refused (fallback exists).
_CHAIN_NOT_LOADED_RE = re.compile(
    r'(?:skill|command|/?(?:ship-check|what-else|wrap-up|second-opinion))[^\n]{0,40}?'
    r'(?:(?:not|n\'?t)\s+(?:be\s+)?(?:load\w*|availab\w*|registered)|did\s*n[o\']?t\s+load'
    r'|failed\s+to\s+load|unavailable|absent)'
    r'|unknown\s+skill|no\s+such\s+(?:skill|command)', re.IGNORECASE)

def _skill_ran(inp, tid):
    """Normalized skill name of a Skill call that really ran, else None."""
    if tid in tool_error_ids or 'Unknown skill' in (tool_results_by_id.get(tid, '') or '')[:300]:
        return None
    return (inp.get('skill') or '').split(':')[-1] or None

def _chain_result():
    if not _SAFE_RE.match(_closing()[1]):
        return None
    def is_trigger(fp):
        return (fp.endswith(CHAIN_TRIGGER_EXTS) and '/node_modules/' not in fp
                and (any(d in fp for d in CHAIN_TRIGGER_DIRS)
                     or fp.startswith(tuple(d.lstrip('/') for d in CHAIN_TRIGGER_DIRS))))
    edits, reviews, what_else, wrap_up, humans, bash_cmds = [], [], [], [], [], []
    failed_skills = set()
    for i, (kind, payload) in enumerate(events):
        if kind == 'user_human':
            humans.append(i)
            continue
        if kind == 'user_command':
            if payload in CHAIN_REVIEW_SKILLS:
                reviews.append((i, payload))
            elif payload == 'what-else':
                what_else.append(i)
            elif payload == 'wrap-up':
                wrap_up.append(i)
            continue
        if kind != 'tool':
            continue
        name, inp, _tid = payload
        if name in ('Edit', 'Write', 'MultiEdit', 'NotebookEdit'):
            fp = inp.get('file_path', '') or inp.get('notebook_path', '') or ''
            if is_trigger(fp) and _tid not in tool_refused_ids:
                edits.append((i, os.path.basename(fp)))
        elif name == 'Bash' and _tid not in tool_refused_ids:
            bash_cmds.append((i, inp.get('command', '') or ''))
        if name == 'Skill' and _skill_ran(inp, _tid) is None:
            failed_skills.add((inp.get('skill') or '').split(':')[-1])
            continue
        if name in ('Read', 'Bash') and failed_skills and _tid not in tool_error_ids:
            # By-hand fallback: reading a failed command's own file runs it.
            target = inp.get('file_path', '') if name == 'Read' else ''
            if name == 'Bash':
                m = re.match(r'\s*(?:cd\s+\S+\s*&&\s*)?(?:cat|sed\s+-n\s+\S+|head(?:\s+-n?\s*\d+)?|less)\s+(\S+)\s*$', inp.get('command', '') or '')
                target = m.group(1).strip('\'"') if m else ''
            for sk in list(failed_skills):
                if target and target.endswith(CHAIN_FALLBACK_FILES.get(sk, ())):
                    if sk in CHAIN_REVIEW_SKILLS:
                        reviews.append((i, sk))
                    elif sk == 'what-else':
                        what_else.append(i)
                    elif sk == 'wrap-up':
                        wrap_up.append(i)
        if name == 'Skill':
            # Namespaced skills ("plugin:ship-check") normalize like typed commands.
            sk = _skill_ran(inp, _tid)
            if sk in CHAIN_REVIEW_SKILLS:
                reviews.append((i, sk))
            elif sk == 'what-else':
                what_else.append(i)
            elif sk == 'wrap-up':
                wrap_up.append(i)
    # Bash-side edits (sed -i, cat >, cp, python open(...,'w')): most of the
    # motivating session's edits went through Bash, invisible to Edit/Write.
    edits.extend(_bash_code_edits(bash_cmds, is_trigger))
    edits.sort()
    if not edits:
        return None
    turn_text = '\n'.join(p for k, p in events[(humans[-1] if humans else 0):] if k == 'text')
    turn_text = re.sub(r'```.*?```', '', turn_text, flags=re.DOTALL)
    missing = []
    # Review: every code edit is covered by an earlier review, except up to
    # CHAIN_FIXUP_BUDGET fixups made before the owner's next message. A big
    # session (Mac BIG_SESSION_EDITS) needs a strong review; /second-opinion
    # is for small diffs only.
    big = len(edits) > CHAIN_BIG_SESSION_EDITS
    usable = [i for i, sk in reviews if not big or sk in CHAIN_STRONG_REVIEWS]
    last_review = usable[-1] if usable else None
    after = [e for e in edits if last_review is None or e[0] > last_review]
    if after and last_review is not None:
        next_human = next((h for h in humans if h > last_review), None)
        fixups = [e for e in after if next_human is None or e[0] < next_human]
        if len(fixups) == len(after) and len(after) <= CHAIN_FIXUP_BUDGET:
            after = []
    def bypassed(token):
        return any(not _CHAIN_NOT_LOADED_RE.search(m.group(1))
                   for m in re.finditer(r'^\s*' + token + r':\s*(\S.{9,})', turn_text, re.M))
    if after and not bypassed('NO-SHIP-CHECK'):
        missing.append('review-strong' if big else 'review')
    # /what-else and /wrap-up: once for this piece of work (since the owner's
    # message that started the latest edits). Only real invocations count.
    work_start = max((h for h in humans if h < edits[-1][0]), default=-1)
    for step, seen in (('what-else', what_else), ('wrap-up', wrap_up)):
        token = 'NO-' + step.upper()
        if not any(w > work_start for w in seen) and not bypassed(token):
            missing.append(step)
    # One combined result: the Stop hook blocks each code once per chain, so
    # separate codes would let the second missing step through.
    if missing:
        return f"NOCHAIN:{','.join(missing)}:{after[-1][1] if after else edits[-1][1]}"
    return None

_PY_WRITE_RE = re.compile(r"open\([^)]*,\s*['\"][wa]|\.write_text\(|\.write_bytes\(")
_QUOTED_PATH_RE = re.compile(r"['\"]([^'\"\s]+\.\w{1,5})['\"]")

def _bash_code_edits(bash_cmds, is_trigger):
    out = []
    for i, cmd in bash_cmds:
        # python heredoc edits (p='x.sh'; open(p,'w')): quoted code paths in a
        # command that writes a file.
        if _PY_WRITE_RE.search(cmd):
            for m in _QUOTED_PATH_RE.finditer(cmd):
                if is_trigger(m.group(1)):
                    out.append((i, os.path.basename(m.group(1))))
                    break
    shell = [(i, c) for i, c in bash_cmds if c and not _PY_WRITE_RE.search(c)]
    scope = os.path.join(os.environ.get('VE_REPO_ROOT', '.'), 'scripts', 'lib', 'infra-review-scope.js')
    if not shell or not os.path.isfile(scope):
        return out
    try:
        import subprocess as _cs
        js = ("const s=require(process.argv[1]);let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{"
              "const out=JSON.parse(d).map(c=>{try{return s.bashWriteTargets(c)}catch(e){return []}});"
              "process.stdout.write(JSON.stringify(out))})")
        res = _cs.run(['node', '-e', js, scope], input=json.dumps([c for _, c in shell]),
                      capture_output=True, text=True, timeout=8)
        for (i, _c), targets in zip(shell, json.loads(res.stdout or '[]')):
            hit = next((t for t in targets if is_trigger(t)), None)
            if hit:
                out.append((i, os.path.basename(hit)))
    except Exception:
        pass   # fail open: Edit/Write edits still count
    return out

def _chain_or_ok():
    # Runs at each OK exit below, so the chain never takes the Stop hook's one
    # block ahead of UNVERIFIED / UNSHIPCHECKED / scoring / visual-QA (the
    # stop_hook_active guard lets the second Stop through).
    if os.environ.get('CLOUD_CHAIN_GATE_DISABLE', '0') == '1' or _VE_ONLY:
        return 'OK'
    try:
        r = _chain_result() or 'OK'
        return 'OK' if _ve_seen(r) else r
    except Exception:
        return 'OK'   # fail open

_verify_state = _read_verify_state()
if _edit_fingerprint > 0 and _verify_state.get('bypassSatisfiedAt') == _edit_fingerprint:
    print(_chain_or_ok())
    sys.exit(0)

if last_edit_idx is None and not ran_audit_sweep:
    print(_chain_or_ok())
    sys.exit(0)

# Look for a QUALIFYING Bash tool_use OR a NO-VERIFY override in text after the edit.
# Qualifying = touches the edited file, OR runs a known build/test/typecheck command.
# A bare `ls` or `echo` does NOT count — that's gaming the gate.
basename = os.path.basename(last_edit_file) if last_edit_file else 'audit-sweep'
basename_no_ext = os.path.splitext(basename)[0] if last_edit_file else 'audit-sweep'

# ─── BWSC scoring-logic gate ─────────────────────────────────────────────────
# When an edit touches a scoring-delta watched file, generic "tests passed" is
# NOT sufficient — the 2026-04-14 Giant incident shipped with unit tests green
# but would have excluded 183 legitimate T1 reviews from flagship shows. See
# memory/feedback_scoring_delta_required.md. BRO-5270: the watchlist is the one
# scoring-delta.js replays (scripts/lib/scoring-watchlists.js), and the verdict
# is the exit stamp each run appends there, not output text (a pipe, --json or
# 2>/dev/null hid exit 2). These 5 are the fallback if node can't load it.
SCORING_LOGIC_FALLBACK = ('scripts/lib/review-guards.js', 'scripts/rebuild-all-reviews.js',
                          'src/lib/scoring.ts', 'src/lib/engine.ts', 'src/lib/data-core.ts')

def _scoring_state():
    regex_edit = next((result_ts_by_id.get(p[2], '') for k, p in reversed(events) if k == 'tool'
                       and p[0] in ('Edit', 'Write', 'NotebookEdit') and p[2] not in tool_refused_ids
                       and (p[1].get('file_path') or '').endswith('/scripts/lib/content-quality.js')), None)
    try:
        import subprocess as _ss
        js = ("const w=require(process.argv[1]);process.stdout.write(JSON.stringify({files:[...new Set(["
              "...w.INCLUSION_FILES,...w.SCORE_VALUE_FILES])],llm:w.LLM_INPUT_FILES,stamps:w.readStamps(process.argv[2]),"
              "regex:require(require('path').join(require('path').dirname(process.argv[1]),'regex-audit-gate.js'))"
              ".checkRegexAudit({repoRoot:process.env.VE_REPO_ROOT,sessionId:process.argv[2],editedAt:JSON.parse(process.argv[3])})}))")
        lib = os.path.join(os.environ.get('VE_REPO_ROOT', '.'), 'scripts', 'lib', 'scoring-watchlists.js')
        sid = os.path.basename(sys.argv[1]).rsplit('.', 1)[0]
        return json.loads(_ss.run(['node', '-e', js, lib, sid, json.dumps(regex_edit)], capture_output=True, text=True, timeout=8).stdout)
    except Exception:
        present = os.path.isdir(os.path.join(os.environ.get('VE_REPO_ROOT', '.'), 'data/review-texts'))
        regex = {'blocked': present, 'message': ('BLOCKED: cannot load regex-audit gate; run node scripts/audit-regex-patterns.js --full.' if present else 'WARN: data/review-texts is absent; audit-regex-patterns.js --full could not be verified.')} if regex_edit is not None else None
        return {'files': list(SCORING_LOGIC_FALLBACK), 'llm': [], 'stamps': [], 'noload': True, 'regex': regex}

# ─── BWSC visual-QA gate (added 2026-05-24) ──────────────────────────────────
# Edits to files producing rendered HTML require a verdict.json from
# scripts/visual-qa.mjs whose mtime is newer than the latest UI edit. Reason:
# the FeaturedSpot incident shipped "Live on production" with a clipped
# "HISTORICAL ACCURA" label because the agent read full-page screenshots at
# thumbnail size and missed the clip. The runner takes element crops at full
# pixel resolution AND runs a structural overflow probe AND optionally runs
# two-model LLM diff vs reference designs. See memory/feedback_local_preview_before_push.md.
#
# Bypass: VISUAL_QA_DISABLE=1 env (set at hook entry) → VISUAL_QA_OK=0 here,
# or `NO-VERIFY: <reason>` in last assistant text.
import re as _ui_re
UI_PATH_RE = _ui_re.compile(
    r'(/src/.*\.(?:tsx|jsx|css|scss|module\.css)$'
    r'|/tailwind\.config\.\w+$'
    r'|/postcss\.config\.\w+$)'
)
VISUAL_QA_OK = os.environ.get('VISUAL_QA_OK', '1') == '1'

# A path-based match is necessary but not sufficient — many edits to UI files
# are non-visual (import reordering, string-array data edits, type-only
# changes, comment-only fixes). Inspect the EDIT diff to confirm the change
# actually touches visual surface: className, style/sx props, CSS values,
# JSX structure (open/close tags), or new JSX elements.
#
# This is the second-most-common Stop-hook noise source after stale-edit
# echoes (which the per-commit memo below kills). Sessions 2026-05-25 hit it
# twice in one turn (BeatTheCriticsClient.tsx adding ['Slant', 'TheaterMania']
# to a string array — non-visual but ui_edit fired).
VISUAL_DIFF_HINT_RE = _ui_re.compile(
    r'(?:'
    r'\bclassName\s*=|\bclassname\s*=|\bclass\s*=|'  # className/class attr
    r'\bstyle\s*=|\bsx\s*=|'                          # style/sx props
    r'<[A-Z][A-Za-z0-9]*\b|</[A-Z][A-Za-z0-9]*>|'    # JSX component open/close
    r'<(?:div|span|p|h[1-6]|button|a|img|svg|input|form|section|article|nav|header|footer|main|aside|ul|ol|li)\b|'  # core HTML
    r'background(?:-color)?\s*:|color\s*:|font-(?:size|weight|family)\s*:|'  # CSS props
    r'(?:^|\s)(?:padding|margin|border|width|height|gap|grid|flex|display|position|top|left|right|bottom|z-index|opacity|transform|transition)\s*:|'
    r'@media\b|@keyframes\b'                          # media queries / animations
    r')',
    _ui_re.IGNORECASE | _ui_re.MULTILINE,
)


# P1a (/ship-check 2026-05-26 Codex + Claude): for CSS files, CSS modules,
# tailwind.config, postcss.config — ANY edit is visual. The diff regex misses
# `--brand: #ff0` → `#00f` (no className keyword) and `colors: { brand: '#ff0' }`
# tailwind additions (no JSX). Path-only is sufficient for these classes.
VISUAL_BY_PATH_RE = _ui_re.compile(
    r'(?:^|/)(?:'
    r'.*\.(?:css|scss|module\.css|module\.scss)$'
    r'|tailwind\.config\.(?:js|ts|cjs|mjs)$'
    r'|postcss\.config\.(?:js|ts|cjs|mjs)$'
    r')',
)


# Strip string literals (single/double/backtick) from a code snippet before
# running the visual-diff hint regex. Without this, a TSX file containing a
# DATA string like `text: '<div className="x"/>'` (e.g. an email-template
# fixture, a docs example) trips the gate even though the actual edit was
# data-only. /ship-check 2026-05-26 Codex P1.
#
# Implementation: replace each balanced quoted run with a single space. Honor
# backslash escapes. Backtick template literals don't support interpolation
# parsing here — we treat them as opaque strings, which is conservative
# (might miss visual surface inside `${...}` interpolation, but that's a tiny
# minority and the regex still runs on whatever is OUTSIDE the backticks).
_STRING_LITERAL_RE = _ui_re.compile(
    r"'(?:\\.|[^'\\])*'"      # single-quoted
    r'|"(?:\\.|[^"\\])*"'     # double-quoted
    r'|`(?:\\.|[^`\\])*`'     # backtick
)


def _strip_string_literals(text):
    return _STRING_LITERAL_RE.sub(' ', text)


def _edit_touches_visual_surface(events_list, edit_idx, file_path):
    """Return True iff the Edit/Write at events_list[edit_idx] mutates visual
    surface (className/style/CSS/JSX). False = data-only edit (string array,
    import reorder, comment fix); the Stop hook should NOT fire.

    Short-circuit: edits to *.css/*.scss/tailwind.config/postcss.config always
    count as visual, regardless of diff content.

    For .tsx/.jsx/.ts/.js: strip string literals before running the regex so
    `text: '<div className="x"/>'` (data) doesn't trip the gate. The actual
    JSX `<div className=...>` syntax is NOT inside quotes and survives the
    strip, so real visual edits still match.
    """
    if file_path and VISUAL_BY_PATH_RE.search(file_path):
        return True
    if edit_idx is None or edit_idx >= len(events_list):
        return True  # fail-safe: assume visual, gate stays strict
    kind, payload = events_list[edit_idx]
    if kind != 'tool':
        return True
    name, inp, _ = payload
    text_blob = ''
    if name == 'Edit':
        text_blob = (inp.get('new_string', '') or '') + '\n' + (inp.get('old_string', '') or '')
    elif name == 'Write':
        text_blob = inp.get('content', '') or ''
    elif name == 'NotebookEdit':
        text_blob = inp.get('new_source', '') or ''
    if not text_blob:
        return True
    return bool(VISUAL_DIFF_HINT_RE.search('\n'.join(_strip_string_literals(_ln) for _ln in text_blob.split('\n'))))  # per line (BRO-5844): joined, JSX-text apostrophes paired across lines and hid components


# Per-commit memo: skip the gate when (a) HEAD hasn't moved AND (b) no NEW UI
# edits have happened since the gate was last satisfied. The memo records
# both the HEAD SHA and the timestamp of the latest UI edit at satisfy-time;
# both must match for the short-circuit to apply.
#
# /ship-check 2026-05-26 (Codex P0): the previous SHA-only memo silently
# passed any uncommitted UI edit landing on a HEAD where the gate was
# satisfied earlier in the session. New edit → no verdict → ships unverified.
# This version invalidates the memo on every fresh UI edit.
_last_satisfied_marker = '.claude/visual-qa/last-satisfied'

def _read_last_satisfied():
    try:
        with open(_last_satisfied_marker) as f:
            content = f.read().strip()
        if content.startswith('{'):
            return json.loads(content)
        # Legacy bare-SHA format from v2 pre-hotfix; reject (invalidate memo).
        return None
    except Exception:
        return None

def _current_head_sha():
    try:
        import subprocess as _sp
        return _sp.check_output(['git', 'rev-parse', 'HEAD'], stderr=_sp.DEVNULL, text=True).strip()
    except Exception:
        return None

def _latest_ui_edit_ts(events_list):
    """Return the ts of the most-recent Edit/Write/NotebookEdit on a UI file
    in this session, or None if there are none. Used to invalidate the memo
    when new UI edits land since the gate was satisfied."""
    for i in range(len(events_list) - 1, -1, -1):
        kind, payload = events_list[i]
        if kind != 'tool':
            continue
        name, inp, _tid = payload
        if name not in ('Edit', 'Write', 'NotebookEdit') or _tid in tool_refused_ids:
            continue
        fp = inp.get('file_path', '') or ''
        if fp and UI_PATH_RE.search(fp):
            # ts may not be present on every event; payload's third slot was
            # the tool_use_id, not a timestamp. Read it from the raw events
            # structure: we stored ('tool', (name, input, id)) only. There's
            # no ts captured. Fall back to event index as a monotonic proxy.
            return f"idx:{i}"
    return None

is_ui_edit_path = last_edit_file is not None and bool(UI_PATH_RE.search(last_edit_file))
is_ui_edit_visual = is_ui_edit_path and _edit_touches_visual_surface(events, last_edit_idx, last_edit_file)
is_ui_edit = is_ui_edit_visual and VISUAL_QA_OK

_head_sha = _current_head_sha()
_last_ok = _read_last_satisfied()
_current_edit_marker = _latest_ui_edit_ts(events)

# Short-circuit only if: (a) memo exists, (b) HEAD matches, (c) the latest UI
# edit marker matches what was recorded at satisfy-time. Any new UI edit
# since the last satisfy invalidates (c). Catches the silent-pass bug:
# satisfy on commit X → edit ComponentB without committing → previously
# would skip; now fires.
if (is_ui_edit
        and _head_sha and _last_ok
        and _last_ok.get('headSha') == _head_sha
        and _last_ok.get('latestEditMarker') == _current_edit_marker):
    print(_chain_or_ok())
    sys.exit(0)

def _write_last_satisfied(sha, edit_marker):
    if not sha:
        return
    try:
        os.makedirs(os.path.dirname(_last_satisfied_marker), exist_ok=True)
        with open(_last_satisfied_marker, 'w') as f:
            json.dump({'headSha': sha, 'latestEditMarker': edit_marker}, f)
    except Exception:
        pass

# Track ANY UI edit anywhere in the session (not just most recent), so the
# visual-claim-language and reference-attached triggers fire even when the
# most recent edit was a non-UI file. Both triggers fire independently of
# whether last_edit_file itself is UI.
# /ship-check 2026-05-26 hotfix3: this scan was previously path-only. That
# meant a .tsx edit whose diff only touched a string literal (data, not JSX)
# still flipped the flag, and the outer visual-branch trigger pulled the
# gate. Now: a UI-path edit only counts if it ALSO touched visual surface
# in the diff (same diff-aware check the last-edit branch uses).
def _event_is_visual_ui_edit(idx):
    e = events[idx]
    if e[0] != 'tool': return False
    nm, ip, _tid = e[1]
    if nm not in ('Edit', 'Write', 'NotebookEdit') or _tid in tool_refused_ids: return False
    fp = ip.get('file_path', '') or ''
    if not (fp and UI_PATH_RE.search(fp)): return False
    return _edit_touches_visual_surface(events, idx, fp)

any_ui_edit_in_session = any(_event_is_visual_ui_edit(i) for i in range(len(events)))

# Visual-claim-language: assistant making UI-correctness claim ("Live on production",
# "looks correct", etc.) without a NO-VERIFY: override in the same text block.
# Last assistant_text is checked; needs UI edit in session AND visual gate ENABLED.
VISUAL_CLAIM_RE = _ui_re.compile(
    r'\b(live on production|looks correct|matches the design|ready to ship|'
    r'visually verified|looks good on (mobile|desktop|tablet)|shipped successfully|'
    r'works as designed|renders correctly)\b',
    _ui_re.IGNORECASE,
)
visual_claim_made = False
if any_ui_edit_in_session and VISUAL_QA_OK:
    for i in range(len(events) - 1, -1, -1):
        k, p = events[i]
        if k == 'text':
            txt = p or ''
            if VISUAL_CLAIM_RE.search(txt) and 'NO-VERIFY:' not in txt:
                visual_claim_made = True
            break  # only check most recent assistant_text

# Human-time estimate detection (added 2026-05-30 per user feedback): I keep
# quoting "half a day" / "couple hours" / "a few days" for work *I'm* doing,
# even though I work in minutes. The user explicitly said sessions make bad
# decisions based on these inflated estimates. Block when the last assistant
# text contains human-pace estimate phrases — agent must re-quote in
# Claude-pace minutes or bypass with NO-VERIFY: <reason this is external time>.
# NOTE: the human-time-estimate check itself was moved EARLIER in the script
# (right after event parsing, before the no-edit early-exit) so it fires on
# every Stop, not just when a code edit happened. Its regex lives there too.

# Reference-attached: user pasted a design image. If any UI edit happened + the
# session has a verdict but with verdicts:null (no LLM review), block with the
# instruction to re-run with --refs. Without an image attached, this trigger
# does not fire — the agent isn't expected to invent a reference.
import re as _img_re
# Concrete (not placeholder) image-attachment patterns. The old loose checks
# `'[Image #' in txt` and `'clipboard-' in txt` self-triggered on the hook's
# OWN block-message echoes (which contain literal placeholder examples like
# `/var/folders/.../clipboard-<timestamp>-<id>.png` and `[Image #N]`) re-
# ingested as user_text via Stop-hook feedback. Now we require concrete IDs
# so placeholders / literal documentation don't count as real attachments.
_IMAGE_TAG_RE = _img_re.compile(r'\[Image #\d+\]')
_CLIPBOARD_PATH_RE = _img_re.compile(r'/(?:private/)?var/folders/[^/<>\s]+/[^/<>\s]+/(?:T/)?clipboard-\d+-[A-Za-z0-9]+\.(?:png|jpg|jpeg|webp)', _img_re.IGNORECASE)

def _has_concrete_image_ref(text: str) -> bool:
    if not text:
        return False
    return bool(_IMAGE_TAG_RE.search(text) or _CLIPBOARD_PATH_RE.search(text))

reference_attached = False
# Walk events for image markers in user text, user image blocks, and tool_results.
for kind, payload in events:
    if kind == 'user_text':
        if _has_concrete_image_ref(payload or ''):
            reference_attached = True
            break
    elif kind == 'user_image':
        reference_attached = True
        break
    elif kind == 'tool':
        nm, ip, tid = payload
        # User-provided image attachments sometimes surface in tool_results
        body = tool_results_by_id.get(tid, '') or ''
        if _has_concrete_image_ref(body):
            reference_attached = True
            break

# ─── BWSC ship-check gate (added 2026-05-16) ─────────────────────────────────
# Edits to scripts/lib/ or .github/workflows/ require either /ship-check or an
# adversarial-reviewer Bash (codex exec, OpenAI gpt-4o curl, Agent tool with
# 'review' in description) before the session can claim "done." Reason: tests of
# pure helpers in scripts/lib/ frequently miss bugs in the I/O wrappers that
# consume them. Commit 073db6bab0 shipped two P0s (shape mismatch + wrong-artifact
# jq assertion) that 10 green unit tests + tsc didn't catch. /ship-check (3-reviewer
# adversarial pass) caught both immediately. See memory/feedback_test_pure_function_at_io_boundary.md.
SHIPCHECK_TRIGGER_SUBSTRINGS = (
    '/scripts/lib/',                    # any helper in the lib dir
    '/.github/workflows/',              # any workflow YAML
)
# The latest edit to ANY watched file this session (not just the last edit):
# (event index, repo-relative path, result timestamp).
_sc = _scoring_state() if (total_qualifying_edits or ran_audit_sweep) else {'files': [], 'llm': [], 'stamps': []}
scoring_edit = next(((i, w, result_ts_by_id.get(p[2], '')) for i in range(len(events) - 1, -1, -1)
                     for k, p in [events[i]] if k == 'tool' and p[0] in ('Edit', 'Write', 'NotebookEdit')
                     and p[2] not in tool_refused_ids
                     for w in _sc['files'] if (p[1].get('file_path') or '').endswith('/' + w)), None)
is_shipcheck_edit = last_edit_file is not None and any(s in last_edit_file for s in SHIPCHECK_TRIGGER_SUBSTRINGS)

VERIFICATION_CMD_PATTERNS = (
    'tsc', 'next build', 'next dev', 'npm run build', 'npm run test', 'npm test',
    'vitest', 'jest', 'pytest', 'go test', 'cargo test', 'cargo build',
    'npm run typecheck', 'npm run lint', 'eslint', 'next lint',
    'curl ', 'gh run ', 'gh workflow ', 'playwright',
    'node -e', 'node --check',  # node --check is weak but at least it loaded the file
    'python -c', 'python3 -c',
)

def qualifies(cmd: str) -> bool:
    if not cmd:
        return False
    # Touches the edited file by name (basename or full path)
    if basename in cmd or (last_edit_file is not None and last_edit_file in cmd):
        return True
    # Or runs a recognized verification command
    cl = cmd.lower()
    return any(p in cl for p in VERIFICATION_CMD_PATTERNS)

generic_verified = False
shipcheck_verified = False
no_verify = False

# Ship-check evidence — any one of these in the post-edit transcript satisfies the gate:
#   1. Skill tool_use with skill='ship-check' (the canonical path)
#   2. Bash containing 'codex exec' (adversarial reviewer via Codex CLI)
#   3. Bash containing 'api.openai.com/v1/chat/completions' (GPT-4o reviewer curl)
#   4. Agent tool_use whose description contains 'review' or 'ship-check' or 'audit'
SHIPCHECK_BASH_PATTERNS = ('codex exec', 'api.openai.com/v1/chat/completions')
SHIPCHECK_AGENT_DESC_TOKENS = ('review', 'ship-check', 'shipcheck', 'audit')

scan_start = (last_edit_idx + 1) if last_edit_idx is not None else 0

# NO-VERIFY: scans the CURRENT assistant turn, not just events after the last edit.
# Bug: text comes before the Edit tool call in the transcript within the same turn,
# so scan_start (last_edit_idx+1) would never see a NO-VERIFY: written at turn start.
# Fix: find the last user message, then scan everything after it for NO-VERIFY:.
# The owner's messages arrive as plain strings in current transcripts
# (user_human), not list text (user_text): anchoring on user_text alone left
# the window at the whole session, so one NO-VERIFY: from hours earlier waived
# every later unverified edit (BRO-4238 what-else).
last_user_msg_idx = -1
for i in range(len(events) - 1, -1, -1):
    if events[i][0] in ('user_text', 'user_human'):
        last_user_msg_idx = i
        break
no_verify_scan_start = last_user_msg_idx + 1 if last_user_msg_idx >= 0 else 0
for i in range(no_verify_scan_start, len(events)):
    kind, payload = events[i]
    if kind == 'text':
        if 'NO-VERIFY:' in payload or 'SKIP-VISUAL-CHECK:' in payload:
            no_verify = True
    elif kind == 'tool':
        name, inp, _ = payload
        if name == 'Bash':
            cmd = inp.get('command', '') or ''
            if 'SKIP-VISUAL-CHECK:' in cmd and 'git commit' in cmd:
                # Guard: SKIP-VISUAL-CHECK in a commit claims CI verified the visual.
                # Verify that claim — only accept when CI is actually green.
                # This closes the rot-loop where the token was used while CI was red.
                try:
                    import subprocess as _sc_sp
                    ci_conclusion = _sc_sp.check_output(
                        ['gh', 'run', 'list', '--workflow=test.yml', '--limit=1',
                         '--json=conclusion', '--jq', '.[0].conclusion'],
                        text=True, stderr=_sc_sp.DEVNULL, timeout=10
                    ).strip()
                    if ci_conclusion == 'success':
                        no_verify = True
                    # else: CI is red/pending/unknown — reject the SKIP-VISUAL-CHECK claim
                except Exception:
                    pass  # gh unavailable or timed out — fail closed, reject claim

for i in range(scan_start, len(events)):
    kind, payload = events[i]
    if kind == 'tool':
        name, inp, tid = payload
        if name == 'Bash':
            cmd = inp.get('command', '') or ''
            if qualifies(cmd):
                generic_verified = True
            if any(p in cmd for p in SHIPCHECK_BASH_PATTERNS):
                shipcheck_verified = True
        elif name == 'Skill':
            if _skill_ran(inp, tid) == 'ship-check':
                shipcheck_verified = True
        elif name in ('Agent', 'Task'):
            desc = (inp.get('description') or '').lower()
            if any(tok in desc for tok in SHIPCHECK_AGENT_DESC_TOKENS):
                shipcheck_verified = True

if no_verify:
    # Write the satisfied memo so subsequent turns in the same session don't re-fire.
    _write_last_satisfied(_head_sha, _current_edit_marker)
    _write_verify_state(_edit_fingerprint)
    print(_chain_or_ok())
    sys.exit(0)

if _sc.get('regex'):
    print(_sc['regex']['message'], file=sys.stderr)
    if _sc['regex']['blocked']:
        _ve_final('UNVERIFIED_REGEX')

if scoring_edit or ran_audit_sweep:
    # The LATEST scoring-delta.js run after the latest watched edit / sweep
    # write decides (a re-run after fixing data setup clears an exit 1). Exit 0
    # counts only if that run saw the edited file (or the sweep's flag
    # changes) in its diff: --base=HEAD after a commit reports "nothing to check".
    label = os.path.basename(scoring_edit[1]) if scoring_edit else 'audit-sweep'
    ref_ts = max([scoring_edit[2] if scoring_edit else ''] + [result_ts_by_id.get(p[2], '') for k, p in events
                 if k == 'tool' and p[0] == 'Bash' and _is_review_texts_write(p[1].get('command', '') or '')])
    # A run counts only if it STARTED after the edit (a parallel run read the old
    # tree); no edit timestamp means no run can be shown to follow it.
    runs = [r for r in _sc['stamps'] if ref_ts and isinstance(r, dict) and str(r.get('started') or r.get('ts', '')) > ref_ts]
    last = runs[-1] if runs else {}
    code = last.get('exitCode')
    if not runs:
        _ve_final(f"UNVERIFIED_SCORING:{label}:{'noload' if _sc.get('noload') else 'none'}")
    elif code == 2:
        _ve_final(f"SCORING_FAILED:{label}:{'llm' if set(last.get('changed') or []) & set(_sc['llm']) else 'delta'}")
    elif code != 0:
        _ve_final(f"SCORING_FAILED:{label}:error")
    elif (scoring_edit[1] in (last.get('changed') or [])) if scoring_edit else last.get('dataFlagChanges'):
        if last_edit_idx is None or (scoring_edit and scoring_edit[0] == last_edit_idx):
            generic_verified = True  # the counterfactual ran the edited code
    else:
        _ve_final(f"UNVERIFIED_SCORING:{label}:unmeasured")

if is_shipcheck_edit and not shipcheck_verified:
    # Edits to scripts/lib/ or .github/workflows/ need an adversarial-reviewer pass.
    # Generic tsc/test green is NOT sufficient — see header note.
    _ve_final(f"UNSHIPCHECKED:{basename}")

# Visual-QA branch — triggered ONLY when this session is actually doing UI
# work. reference_attached alone (a screenshot pasted for unrelated reasons)
# must not enter this branch; the original code did, and any stale verdict
# on disk from a prior session then tripped UNVERIFIED_VISUAL_REF /
# UNVERIFIED_VISUAL_SCHEMA against a non-UI session.
# /ship-check 2026-05-26 round 2 — P1b hotfix2.
visual_branch_relevant = (
    is_ui_edit                 # most recent edit is a UI file with visual diff
    or visual_claim_made       # assistant claimed visual correctness
    or any_ui_edit_in_session  # any earlier edit in this session was UI
)
if visual_branch_relevant:
    # Visual-QA branch (triggered by any of):
    #   1. is_ui_edit: most recent edit is to a UI file
    #   2. visual_claim_made: assistant claimed visual correctness w/o NO-VERIFY
    #   3. any_ui_edit_in_session + (reference_attached or implicit): UI work
    #      happened earlier this session
    # Require .claude/visual-qa/<branch>/verdict.json with mtime newer than
    # the edited file. For reference_attached, additionally require verdict
    # has non-null LLM verdicts (so agent actually ran the comparison).
    import subprocess as _ui_sp
    try:
        branch = _ui_sp.check_output(['git', 'branch', '--show-current'],
                                     stderr=_ui_sp.DEVNULL, text=True).strip()
    except Exception:
        branch = ''
    verdict_path = f".claude/visual-qa/{branch}/verdict.json" if branch else ''
    edit_mtime = 0
    try:
        edit_mtime = os.path.getmtime(last_edit_file) if last_edit_file and UI_PATH_RE.search(last_edit_file) and os.path.exists(last_edit_file) else 0
    except Exception:
        pass
    verdict_ok = False
    verdict_has_llm = False
    if verdict_path and os.path.exists(verdict_path):
        try:
            vm = os.path.getmtime(verdict_path)
            if vm >= edit_mtime - 1:
                verdict_ok = True
            with open(verdict_path) as _vf:
                _vj = json.load(_vf)
                if _vj.get('verdicts') is not None:
                    verdict_has_llm = True
        except Exception:
            pass
    # Reference-attached additionally requires LLM review actually ran.
    # Schema-version gate (v2 required after the 2026-05-25 hash overhaul).
    # Stale v1 verdicts must NOT satisfy the gate — they were computed against
    # the old non-content-equivalent hash, so the user's APPROVED hash is
    # meaningless to the new pre-push hook.
    verdict_schema = None
    if verdict_path and os.path.exists(verdict_path):
        try:
            with open(verdict_path) as _vf:
                _vj_sv = json.load(_vf)
                verdict_schema = _vj_sv.get('schemaVersion')
        except Exception:
            pass
    # P1b (/ship-check 2026-05-26): reference_attached alone — with no UI
    # edit in this session AND no visual claim — must not trigger the
    # schema-version gate. Sessions where the user pasted an image earlier
    # (a screenshot of an error, say) but never touched UI files were
    # firing UNVERIFIED_VISUAL_SCHEMA on stale v1 verdicts from prior work.
    schema_gate_relevant = is_ui_edit or any_ui_edit_in_session or visual_claim_made
    if schema_gate_relevant and verdict_ok and verdict_schema != 2:
        _ve_final(f"UNVERIFIED_VISUAL_SCHEMA:{basename or 'ui-edit'}")
    # REF gate fires only when reference attached AND a UI edit / claim
    # made it relevant — bare attachments (a screenshot of an unrelated error)
    # must not trip this. Already guarded by visual_branch_relevant on the
    # outer block, but make the inner condition explicit for clarity.
    if reference_attached and schema_gate_relevant and verdict_ok and not verdict_has_llm:
        _ve_final(f"UNVERIFIED_VISUAL_REF:{basename or 'ui-edit'}")
    if visual_claim_made and not verdict_ok:
        _ve_final(f"UNVERIFIED_VISUAL_CLAIM:{basename or 'ui-edit'}")
    if verdict_ok:
        # Record satisfied HEAD + latest UI-edit marker so delayed echoes
        # don't re-fire the gate, AND so a NEW uncommitted UI edit DOES
        # re-fire it.
        _write_last_satisfied(_head_sha, _current_edit_marker)
        print(_chain_or_ok())
        sys.exit(0)
    # Only block if the CURRENT edit is a visual UI change. If we entered this
    # branch only because any_ui_edit_in_session is True (stale from an earlier
    # turn) but the current edit is text/data, don't re-fire — that's the pain
    # point for copy/prize-amount/legal-text edits after a prior UI edit.
    if is_ui_edit:
        _ve_final(f"UNVERIFIED_VISUAL:{basename or 'ui-edit'}")
    else:
        print(_chain_or_ok())
    sys.exit(0)

if generic_verified:
    print(_chain_or_ok())
    sys.exit(0)

_ve_final(f"UNVERIFIED:{basename}")
PYEOF
}
result=$(_ve_engine "$transcript")
_ve_py_rc=$?
# BRO-7315: every python exit above is sys.exit(0), so a non-zero status means the engine itself
# crashed (a traceback, or no python3). That used to leave $result empty, match no branch below and
# fall through to `exit 0`: every end-of-session check skipped, silently. Now it blocks once per
# chain (the loop guard below) and says so. The traceback is already on stderr.
[ "$_ve_py_rc" -ne 0 ] && result="ENGINE_CRASH:$_ve_py_rc"
# BRO-7194: stall-only mode (app-repo cloud sessions): any verdict outside the list passes.
# Stall-only mode (BRO-7194, app and data repos) keeps its old behaviour on a crash: ENGINE_CRASH is
# not in its list, so it passes. Deliberate: those containers are not guaranteed a working python3.
if [ -n "${VE_ONLY_CODES:-}" ]; then
  case "|$VE_ONLY_CODES|" in *"|${result%%:*}|"*) ;; *) result=OK ;; esac
fi

# Per-gate loop guard (see LOOP GUARD above). The ledger key mirrors python's
# _ve_key(): the code, or for the finish chain NOCHAIN:<missing steps>.
# Backstop: a key that already blocked in this chain lets this Stop through
# (python should already have skipped it).
_ve_code="${result%%:*}"
if [ "$_ve_code" = "NOCHAIN" ]; then
  _ve_rest="${result#NOCHAIN:}"
  _ve_code="NOCHAIN:${_ve_rest%%:*}"
fi
if [ "$stop_hook_active" = "true" ] && grep -qxF -- "$_ve_code" "$_ve_chain_file" 2>/dev/null; then
  exit 0
fi
_ve_record_block() {
  [ "$1" = "2" ] || return 0
  printf '%s\n' "$_ve_code" >> "$_ve_chain_file" 2>/dev/null
  # BRO-7315: one machine-readable line per block, so "did this gate ever fire?" is a count over
  # transcripts and not a guess from message wording. The pre-gates above print RCOV/DRESTATE(escalation gate)/ROOTCAUSE.
  printf '[VE:%s]\n' "${_ve_code%%:*}" >&2
}
trap '_ve_rc=$?; _ve_record_block $_ve_rc; _ve_thread_note $_ve_rc' EXIT

# Block messages: one-liner format (cause + fix + bypass). Full rules live in
# .claude/skills/visual-qa/SKILL.md and the gate comments; the assistant reading
# this only needs the action, not the full incident history. Short messages =
# less for the agent to echo back to the user.

# Once per session, not per chain: a crash that repeats must not cost a turn after every prompt.
_ve_crash_block() {
  _ve_crash_once="${_ve_chain_file}.crash"
  if [ "${ENGINE_CRASH_GATE_DISABLE:-0}" = "1" ] || [ -f "$_ve_crash_once" ]; then exit 0; fi
  { : > "$_ve_crash_once"; } 2>/dev/null
  _ve_code=ENGINE_CRASH
  echo "🛑 BLOCKED: $1 If this session edited that file, fix the error and re-run its tests. If not, tell the owner in one plain line that the end-of-session checks are broken. Blocks once per session. Kill switch ENGINE_CRASH_GATE_DISABLE=1." >&2
  exit 2
}
if [[ "$result" == ENGINE_CRASH:* ]]; then
  _ve_crash_block "the Stop hook's check engine crashed (python exit ${result#ENGINE_CRASH:}; any traceback is printed above, 127 means python3 is not installed), so none of the end-of-session checks in .claude/hooks/verify-edits.sh ran."
fi

if [[ "$result" == HUMAN_TIME_ESTIMATE:* ]]; then
  phrase="${result#HUMAN_TIME_ESTIMATE:}"
  echo "🛑 BLOCKED: human-time estimate detected (\"${phrase}\") for work you're doing. Quote Claude-pace wall-clock (minutes, not hours/days) — bad sessions follow bad estimates. Bypass: NO-VERIFY: <why this estimate is for external/human time, not your own work>." >&2
  exit 2
fi

if [[ "$result" == AUDIT_MATCHER_MISSING ]]; then
  echo "BLOCKED: cannot load scripts/lib/verify_edits_writes.py; restore the review-text write matcher before finishing." >&2
  exit 2
fi

if [[ "$result" == UNVERIFIED_REGEX ]]; then exit 2; fi
if [[ "$result" == SCORING_FAILED:* || "$result" == UNVERIFIED_SCORING:* ]]; then
  fname="${result#*:}"; kind="${fname##*:}"; fname="${fname%:*}"
  [[ "$fname" == "audit-sweep" ]] && what="audit sweep of data/review-texts/" || what="scoring-logic edit (\`${fname}\`)"
  case "$kind" in
    llm) echo "🛑 BLOCKED: scoring-delta.js exited 2 after ${what}: the diff changes LLM scoring input, which it exits 2 on by design (the replay can't measure it). Fix any other delta it reported, re-score through the CLAUDE.md §13 A/B check, then NO-VERIFY: <A/B result: bucket shift, mean drift>." >&2 ;;
    noload) echo "🛑 BLOCKED: ${what}, and the gate could not load scripts/lib/scoring-watchlists.js (node missing from the hook PATH, or a stale checkout), so it cannot read scoring-delta.js results. Run node scripts/scoring-delta.js --base=origin/main, then NO-VERIFY: <its exit code + summary>." >&2 ;;
    delta) echo "🛑 BLOCKED: scoring-delta.js exited 2 (significant delta) after ${what}. Fix the regression and re-run, or NO-VERIFY: <user-approved delta + specifics>." >&2 ;;
    error) echo "🛑 BLOCKED: scoring-delta.js errored after ${what}, so nothing was measured. Fix the run (missing data: npm run data:check) and re-run it." >&2 ;;
    unmeasured) echo "🛑 BLOCKED: the latest scoring-delta.js run did not see ${what} in its diff (committed already? run node scripts/scoring-delta.js --base=origin/main)." >&2 ;;
    *) echo "🛑 BLOCKED: ${what} without a counterfactual. Run: node scripts/scoring-delta.js --base=origin/main (its exit code is the verdict). Bypass: NO-VERIFY: <why this can't affect scoring>." >&2 ;;
  esac
  exit 2
fi

if [[ "$result" == UNVERIFIED:* ]]; then
  fname="${result#UNVERIFIED:}"
  echo "🛑 BLOCKED: unverified edit to \`${fname}\`. Run: npx tsc --noEmit / npm run build / appropriate script. Bypass: NO-VERIFY: <why untestable>." >&2
  exit 2
fi

if [[ "$result" == UNVERIFIED_VISUAL_CLAIM:* ]]; then
  fname="${result#UNVERIFIED_VISUAL_CLAIM:}"
  echo "🛑 BLOCKED: visual-correctness claim without a fresh visual-qa verdict (UI edit: \`${fname}\`). Run /visual-qa, then make the claim. Bypass: NO-VERIFY: <reason>. See .claude/skills/visual-qa/SKILL.md." >&2
  exit 2
fi

if [[ "$result" == UNVERIFIED_VISUAL_REF:* ]]; then
  fname="${result#UNVERIFIED_VISUAL_REF:}"
  echo "🛑 BLOCKED: user attached a design reference but visual-qa ran without --refs (\`${fname}\`). Re-run /visual-qa with --refs=<path>. Bypass: NO-VERIFY: <why the user's reference is being skipped>." >&2
  exit 2
fi

if [[ "$result" == UNVERIFIED_VISUAL_SCHEMA:* ]]; then
  fname="${result#UNVERIFIED_VISUAL_SCHEMA:}"
  echo "🛑 BLOCKED: UI edit (\`${fname}\`) but verdict.json is stale schema (v1, need v2). Re-run /visual-qa. Bypass: NO-VERIFY: <reason>." >&2
  exit 2
fi

if [[ "$result" == UNVERIFIED_VISUAL:* ]]; then
  fname="${result#UNVERIFIED_VISUAL:}"
  echo "🛑 BLOCKED: UI edit (\`${fname}\`) without a fresh visual-qa verdict. Run /visual-qa, read element crops, present manifest. Bypass: NO-VERIFY: <reason>. Disable globally: VISUAL_QA_DISABLE=1. See .claude/skills/visual-qa/SKILL.md." >&2
  exit 2
fi

if [[ "$result" == UNSHIPCHECKED:* ]]; then
  fname="${result#UNSHIPCHECKED:}"
  echo "🛑 BLOCKED: edit to \`${fname}\` (scripts/lib/ or .github/workflows/) without ship-check. Satisfy via /ship-check, codex exec, GPT-4o curl, or Agent with 'review'/'audit' in description (if /ship-check fails with Unknown skill, Read .claude/commands/ship-check.md and run its reviewer Agents). Bypass: NO-VERIFY: <why this can't break anything>." >&2
  exit 2
fi

if [[ "$result" == NOCHAIN:* ]]; then
  rest="${result#NOCHAIN:}"
  steps="${rest%%:*}"
  fname="${rest#*:}"
  todo=""
  bypass=""
  case ",$steps," in
    *,review-strong,*) todo="/ship-check (or /code-review; this session is too big for /second-opinion)"; bypass="NO-SHIP-CHECK: <why no review is needed>" ;;
    *,review,*) todo="/ship-check (or /second-opinion for a small diff)"; bypass="NO-SHIP-CHECK: <why no review is needed>" ;;
  esac
  for s in what-else wrap-up; do
    case ",$steps," in *,$s,*)
      todo="${todo:+$todo, then }/$s"
      bypass="${bypass:+$bypass / }NO-$(echo "$s" | tr 'a-z' 'A-Z'): <reason>" ;;
    esac
  done
  echo "🛑 BLOCKED: SAFE TO ARCHIVE after code edits (latest: \`${fname}\`), but the finish chain is incomplete. Still to run, as real skill calls (an Agent \"review\", a codex call or doing the steps by hand does not count): ${todo}. Fix what they find, then close. If a Skill call fails with Unknown skill (the project's commands did not load), Read .claude/commands/<name>.md and follow it fully by hand: that counts, and \"not loaded\" is not a bypass reason. Step truly n/a: ${bypass}." >&2
  exit 2
fi

if [[ "$result" == "NOSTATUSLINE" ]]; then
  echo "🛑 BLOCKED: session did real work (edit/commit/push/PR) but the final message has no closing verdict line. End with exactly one of: SAFE TO ARCHIVE — <why> (everything finished and verified, nothing this session waits on); KEEP OPEN — <what it waits on and what wakes it> (nothing needed from the owner, but don't archive); ACTION NEEDED FROM YOU — <what the owner must do>. See .claude/commands/wrap-up.md. Bypass: NO-VERIFY: <reason>." >&2
  exit 2
fi

if [[ "$result" == "LEGACYSTATUS" ]]; then
  echo "🛑 BLOCKED: SAFE TO EXIT / NOT SAFE TO EXIT were replaced (BRO-6020, owner 2026-10-22): the old line could not say 'you can walk away, but don't archive this session'. End with exactly one of: SAFE TO ARCHIVE — <why> (all discussed work finished and verified; this session waits on nothing, including another session's result it must act on); KEEP OPEN — <what it waits on and what wakes it> (nothing needed from the owner, a background wait is running); ACTION NEEDED FROM YOU — <what the owner must do or decide>. Bypass: NO-VERIFY: <reason>." >&2
  exit 2
fi

if [[ "$result" == "VERDICTMISMATCH" ]]; then
  echo "🛑 BLOCKED: the closing verdict doesn't match the message (BRO-6020). A DECISION NEEDED block or a 'You need to: <something>' line means the owner must act, so end ACTION NEEDED FROM YOU — <what>. ACTION NEEDED FROM YOU with 'Nothing needed from you.' (and no DECISION NEEDED) is contradictory: end KEEP OPEN — <what you wait on, what wakes you> or SAFE TO ARCHIVE — <why>. Bypass: NO-VERIFY: <reason>." >&2
  exit 2
fi

if [[ "$result" == "FALSESAFE" ]]; then
  echo "🛑 BLOCKED: message has a DECISION NEEDED block but claims SAFE TO ARCHIVE. A pending decision always ends ACTION NEEDED FROM YOU — <what they must decide>. If it's a technical/implementation call, decide it yourself instead (cloud-memory/feedback_decide_technical_calls_myself.md) rather than asking. Bypass: NO-VERIFY: <reason>." >&2
  exit 2
fi

if [[ "$result" == "OWNERMERGE" ]]; then
  echo "🛑 BLOCKED: you asked the owner to merge or review. The owner never merges or reviews PRs in this repo. Once CI is green, land it yourself: git push origin HEAD:refs/heads/land/<name> (land.yml rebases onto main, re-runs the blocking gates, fast-forwards main; MCP fallback: mcp__github__create_branch land/<name> or dispatch land.yml with branch=<name>). Follow the Land run to LANDED, close the PR, then report. Bypass: NO-VERIFY: <reason>." >&2
  exit 2
fi
if [[ "$result" == "LANDUNCHECKED" ]]; then
  echo "🛑 BLOCKED: you pushed to land/** but claim SAFE TO ARCHIVE without checking the Land run of every land push (named above; each push needs its own finished wait). land.yml can refuse a branch. Wait for it: node scripts/lib/wait-for-land.js land/<name> 60 --prod as a background Bash (timeout 7200000), and report LANDED or the refusal once it finishes (or check the run with mcp__github__actions_list / actions_get on land.yml). Bypass: NO-VERIFY: <reason>." >&2
  exit 2
fi
if [[ "$result" == "LANDREFUSED" ]]; then
  echo "🛑 BLOCKED: a land push above was REFUSED and never landed afterwards, but you claim SAFE TO ARCHIVE without saying so. Fix on top of the refused commit, push the land ref again, and wait for LANDED. If you are deliberately dropping it, say in the closing message that it was refused and why. Bypass: NO-VERIFY: <reason>." >&2
  exit 2
fi
if [[ "$result" == "PRUNMERGED" ]]; then
  echo "🛑 BLOCKED: a PR was opened via the GitHub MCP connector this session but never landed, with no stated blocker. This project's owner does not review or merge PRs — once CI is green, land it yourself: git push origin HEAD:refs/heads/land/<name> (land.yml rebases, re-runs the gates, fast-forwards main), follow the Land run, then close the PR. Or state the blocker: CI still running, CI red, a merge conflict, a DECISION NEEDED:, or a line PR-BLOCKER: <specific reason>. KEEP OPEN alone, or waiting on review, is not a blocker (cloud-memory/feedback_no_review_offers_user_not_technical.md). Bypass: NO-VERIFY: <reason>." >&2
  exit 2
fi

if [[ "$result" == "NOCARD" ]]; then
  echo "🛑 BLOCKED: this session did real work (edit/commit/push/PR) but never filed or claimed its Linear card (CLAUDE.md §6: card first). Run: node scripts/linear-brain.js create '<title>' --self --notes '...## Acceptance criteria...' (--self: this session does the work; never --dispatch to hand off a problem the owner reported, BRO-8914) — or, if you were given an existing issue, node scripts/linear-session.js claim --issue=BRO-N. Notion is retired: never notion-brain.js. Bypass: NO-CARD: <reason, 10+ chars>." >&2
  exit 2
fi

if [[ "$result" == "INFLIGHT" ]]; then
  echo "🛑 BLOCKED: claiming SAFE TO ARCHIVE while this session still has work in flight (listed above). SAFE TO ARCHIVE tells the owner this session can be closed or killed right now; a background agent or a Routine scheduled to wake this session dies with it. Collect the agent's hand-back (or TaskStop it) and delete_trigger any check-in you no longer need, or end with: KEEP OPEN — <what is still running and what happens when it finishes>. SAFE TO ARCHIVE tells the owner they can archive this session; KEEP OPEN tells them they can walk away but must not archive. Bypass: NO-VERIFY: <reason>." >&2
  exit 2
fi

if [[ "$result" == "OPENWORK" ]]; then
  echo "🛑 BLOCKED: SAFE TO ARCHIVE, but the closing message hands work to the board worker (quoted above), whose queue is weeks deep (BRO-5040). Do it now, or start it in its own session with create_session (.claude/CLOUD.md 'Starting a worker session'): once that session is running and owns the work, SAFE TO ARCHIVE is fine. A card is only for work THIS session cannot do: add BACKLOG-OK: <class> <detail>, where class is owner-call, needs-mac, needs-access, over-budget, blocked-by, not-before, owned-by or no-data (BRO-8773). \"It can wait\" is not a class. Bypass: NO-VERIFY: <reason>." >&2
  exit 2
fi

if [[ "$result" == "LOOSEENDS" ]]; then
  echo "🛑 BLOCKED: SAFE TO ARCHIVE, but this message still has a loose end (quoted above): an offer or question to the owner, a call only the owner can make, or work that is not finished, verified or carded (BRO-5881, owner 2026-10-22). Pick one, in this order: finish it now; decide it yourself if it is technical; start a session for it (create_session); only if THIS session truly cannot do it, file a card and add BACKLOG-OK: <class> <detail>, class one of owner-call, needs-mac, needs-access, over-budget, blocked-by, not-before, owned-by, no-data (\"it can wait\" is not a class, BRO-8773); or, if it truly needs the owner, write the DECISION NEEDED block and end ACTION NEEDED FROM YOU. Waiting on a run, a landing or another session's result, or promising to check something later, needs a running background wait and KEEP OPEN — <what, and what wakes you>. Then rewrite the message without the loose end. Bypass: NO-VERIFY: <reason>." >&2
  exit 2
fi

if [[ "$result" == "QUEUEDNOTFIXED" ]]; then
  echo "🛑 BLOCKED: this message puts a fix on the board or in a queue instead of doing it (quoted above). Owner rule 2026-12-07 (BRO-8914): when the owner reports a problem, or you find one, fixing it in THIS session is the task; a card tracks the fix, it is never the fix, and the board worker is not where owner-reported problems go. Do the fix now: claim the card (linear-session.js claim --issue=BRO-N), build, test, land, verify, then report. Only a real owner call (money, irreversible, real-person email, taste) is asked, as a DECISION NEEDED: block. If this session truly cannot do it (it needs the owner's Mac or a credential this container lacks), say which in a NO-VERIFY: line. Bypass: NO-VERIFY: <reason>." >&2
  exit 2
fi
if [[ "$result" == "CLEARCLOSE" ]]; then
  echo "🛑 BLOCKED: the closing message is not clear enough for the owner, who reads only its end (BRO-5910, owner 2026-10-22). Rewrite the end of the message as: one or two plain sentences on what changed for them; Still running: <what, and what wakes you> (or Nothing is still running.); You need to: <the one thing> (or Nothing needed from you.); then one verdict: SAFE TO ARCHIVE — <why>, KEEP OPEN — <what is pending and what wakes you>, or ACTION NEEDED FROM YOU — <what they must do>. Keep card ids, commit hashes, file paths and code out of those last lines (they belong in the Linear comment). Bypass: NO-VERIFY: <reason>." >&2
  exit 2
fi

if [[ "$result" == "WAKELESS" ]]; then
  echo "🛑 BLOCKED: KEEP OPEN says this session is waiting on something, but nothing will wake it to check (BRO-5881: sessions sat 10-19 hours on 'I will check it at 14:56'). Before ending the turn, start the wait: a Bash with run_in_background: true and timeout up to 7200000 that polls until the thing finishes (land: node scripts/lib/wait-for-land.js land/<name> 60 --prod; a workflow run: loop on that run's own id (actions/runs/<id>), never on the newest run of the workflow, which another session may have started; a deploy: node scripts/check-prod-deploy.js <sha> --wait), or Monitor. Its exit wakes you; if it times out, start another. send_later is denied here (it prompts the owner's phone); for a check hours or days away, file a held card instead (linear-brain.js create ... --dispatch --not-before <ISO time>, BRO-7880) and end SAFE TO ARCHIVE, never asking the owner to approve a schedule. If you are waiting on the owner, end ACTION NEEDED FROM YOU with a DECISION NEEDED block or a 'You need to:' line naming what they must do. If nothing is actually pending, finish the work or end SAFE TO ARCHIVE. If the wait is on a reply to a send_message or SendMessage call that was refused or errored (BRO-7924), say plainly "could not reach that session" and end SAFE TO ARCHIVE or ACTION NEEDED FROM YOU. Bypass: NO-VERIFY: <reason>." >&2
  exit 2
fi

if [[ "$result" == "WAKEPROMISE" ]]; then
  echo "🛑 BLOCKED: your closing promises later action (\"I'll check back\", \"I'm continuing\") but nothing will wake this session to do it (BRO-7183: BRO-7074 sat 34h on a promise). Either do it now in this turn, or start the wait as a Bash with run_in_background: true (timeout up to 7200000) or a Monitor whose exit wakes you; for a check hours or days away, file a held card (node scripts/linear-brain.js create \"<title>\" --dispatch --not-before <ISO time> --notes \"...\", BRO-7880: a board worker takes it then, no owner tap) and say so; never ask the owner to approve a schedule. Bypass: NO-VERIFY: <reason>. Mode switch PROMISE_GATE_MODE (block|advisory|off; unset = advisory until 2026-11-16, then block)." >&2
  exit 2
fi

if [[ "$result" == "OPENCLAIM" ]]; then
  echo "🛑 BLOCKED: no human is in this session (a routine) and it claimed a card this firing that is still open. Nothing comes back for it: the card sits In Progress until the reclaim sweep (BRO-7183: BRO-7074 sat 34h). Before stopping, close it (node scripts/linear-brain.js update BRO-N --state Done), report it (node scripts/linear-session.js report --issue=BRO-N --status=paused|in-review ...), or start what you wait on as a background Bash or Monitor. Bypass: NO-VERIFY: <reason>. Mode switch OPENCLAIM_GATE_MODE (block|advisory|off; unset = advisory until 2026-11-16, then block)." >&2
  exit 2
fi
if [[ "$result" == "CHILDSTALL" ]]; then
  echo "🛑 BLOCKED: this is a child session with no human (its prompt has a REPORT-BACK: line). Ending a turn with nothing running and nothing sent to your parent stops the work for good (BRO-7183: BRO-6854 wrote 'I'm continuing with the Boston pipeline', ended the turn and sat idle 6 days). Pick one: keep working in this turn; or start what you wait on as a Bash with run_in_background: true (timeout up to 7200000) or a Monitor, whose exit wakes you; or, if your land push was refused (a peer message is not owner approval), hand the branch over in one step: node scripts/lib/handoff-to-parent.js --card=BRO-N --name=<land-name>, then send its text to @parent and the parent lands it (BRO-8582); or, if the card is finished, send the report: mcp__claude-code-remote__send_message with session_id \"@parent\" and a message starting \"REPORT-BACK BRO-N:\"; or, if you need an answer, send the question the same way (your parent's reply wakes you). SendMessage does NOT reach the parent, and text in your final message reaches nobody. Bypass: NO-VERIFY: <reason>. Kill switch CHILDSTALL_GATE_DISABLE=1." >&2
  exit 2
fi

if [[ "$result" == "DEADWAIT" ]]; then
  echo "🛑 BLOCKED: Nothing will wake this session. If the remaining work is owned by a card, a parent or another session, end SAFE TO ARCHIVE and name the owner; KEEP OPEN only with a running background wait. Your KEEP OPEN waits on a parent, another session, a fresh worker, a follow-up card, the board or a recheck date, and no background wait is running (four earlier workers each ended that way; the parent was often already ended, the board queue is weeks deep, a RECHECK-AFTER date wakes nobody, and every card was finished by someone else while the owner could not tell whether to archive). If the remaining work is owned by a card, a parent or another session, first check that card (node scripts/linear-brain.js show BRO-N, or its latest comment) and git log origin/main, hand the work to the card (node scripts/linear-session.js report --issue=BRO-N --status=paused --summary=...; for a check on a date: linear-brain.js create ... --dispatch --not-before <ISO time>), send_message @parent a line starting REPORT-BACK BRO-N: if you have a parent, and end SAFE TO ARCHIVE naming the owner in plain words, for example: SAFE TO ARCHIVE — BRO-7820 owns the remaining reports and a board worker takes it, nothing here is left (that wording passes the LOOSEENDS gate). If a send_message or SendMessage call was refused or errored (BRO-7924), say plainly "could not reach that session" and end SAFE TO ARCHIVE or ACTION NEEDED FROM YOU: no reply will come. KEEP OPEN only with a running background wait: a Bash with run_in_background: true (timeout up to 7200000) or a Monitor whose exit wakes you. Never write that you are waiting on a parent, a fresh worker or a follow-up card without one. Bypass: NO-VERIFY: <reason>. Mode DEADWAIT_GATE_MODE (block|advisory|off). Kill switch DEADWAIT_GATE_DISABLE=1." >&2
  exit 2
fi

if [[ "$result" == "NEWSESSIONASK" ]]; then
  echo "🛑 BLOCKED: your closing tells the owner to start a new or fresh session (or to open one and tell it something). Never: the owner is not technical, never starts sessions, and cannot do it from a closing message (BRO-7918: the BRO-7741 session told the owner to 'start a new session and tell it to finish and release BRO-7741' while that card was already Done and its commits were on main). First read the card's current state and git log origin/main; if the work is finished, say so and end SAFE TO ARCHIVE. If work remains: a worker with create_session starts the worker itself; a worker without it hands the work to its card (node scripts/linear-brain.js create ... --dispatch, or report --status=paused with the summary), sends @parent a REPORT-BACK BRO-N: line, and ends SAFE TO ARCHIVE. Bypass: NO-VERIFY: <reason>. Kill switch NEWSESSIONASK_GATE_DISABLE=1." >&2
  exit 2
fi

if [[ "$result" == "CHILDWAIT" ]]; then
  echo "🛑 BLOCKED: this is a child worker session with no human, and KEEP OPEN says it is waiting on CI or a run it started, but nothing started after that run will wake it (BRO-6264: BRO-6154 sat about a day after firing a workflow). Wait for CI inside your turn: a Bash with run_in_background: true that polls that run's own id (gh run view <id>, actions/runs/<id>) or node scripts/lib/wait-for-land.js land/<name> 60 --prod, or Monitor, started AFTER the run; its exit wakes you. A message to @parent does not wake you. Never end a turn waiting on CI. Bypass: NO-VERIFY: <reason>. Kill switch CHILDWAIT_GATE_DISABLE=1." >&2
  exit 2
fi

if [[ "$result" == "CHILDJOBS" ]]; then
  echo "🛑 BLOCKED: this is a child worker session with no human, and KEEP OPEN says jobs it runs are still going (a loop, crawl, ingest or queue) or that you will check back, but no background task or Monitor is live to wake you (BRO-6717: BRO-6518 said 'I'll check back on them', its container-local loop died, and it sat idle 17h, then 19h; an idle child wakes nobody, its parent included). Pick one: poll in-turn (a Bash with run_in_background: true, timeout up to 7200000, that loops until the jobs finish, or Monitor; its exit wakes you, start another if it times out); or hand the queue to a durable mechanism (a GitHub workflow, the tic-daily pending queue) that runs without this session, then send_message @parent what is queued and where, and end SAFE TO ARCHIVE. A loop started with nohup or & is not a wake. Bypass: NO-VERIFY: <reason>. Kill switch CHILDJOBS_GATE_DISABLE=1." >&2
  exit 2
fi

if [[ "$result" == "CHILDWATCH" ]]; then
  echo "🛑 BLOCKED: KEEP OPEN while a session you started is still live, but nothing will wake you if it goes idle without reporting back (BRO-6717: the BRO-6518 child sat idle 17h, then 19h; an idle child sends neither a report-back nor a failure event). Before ending the turn, start a Bash with run_in_background: true and timeout 7200000: node scripts/lib/child-idle-watch.js watch --session <child id> (one per child you wait on). When it wakes you, call get_session on the child, save the JSON and run node scripts/lib/child-idle-watch.js check --from-json <file> [--reported-at <time of its last report-back>]: rearm starts the watch again; nudge means send_message the child (poll in-turn, or hand its queue to a workflow, then report back); unblock means interrupt_session and send a workaround; restart means it failed; done means collect its report and archive_session it. If the child owns the work end to end and you do not need its result, end SAFE TO ARCHIVE instead (docs/cloud-worker-session-runbook.md step 6). Bypass: NO-VERIFY: <reason>. Kill switch CHILDWATCH_GATE_DISABLE=1." >&2
  exit 2
fi

if [[ "$result" == "NOWRAPUP" ]]; then
  echo "🛑 BLOCKED: claiming SAFE TO ARCHIVE after real work, but this session's Linear card was never closed out after that work. Run: node scripts/linear-brain.js update BRO-N --state Done (needs a PR-EVIDENCE line citing the landed commit URL, https://github.com/thomaspryor/Broadwayscore/commit/<sha on main>, which verifies through GitHub even in a shallow cloud clone, or an Acceptance-criteria check; a refused update doesn't count). Landed but not live yet? Don't stop and idle: re-run node scripts/check-prod-deploy.js <sha> from a background Bash every few minutes (wait-for-land.js land/<name> 60 --prod does this too, within 6h of the landing) and close out once it is live. To pause, or when Done is refused: node scripts/linear-session.js report --issue=BRO-N --status=paused --summary=\"...\" (sets the Paused state if the team has one, else Backlog). Invoking /wrap-up is required but not enough on its own, and a notion-brain.js update does not count (Notion is retired). Bypass: NO-VERIFY: <reason> (or NO-CARD: <reason> if this session has no card by design)." >&2
  exit 2
fi

# Nothing else blocked, but a node check at the top died before it could judge this closing.
[ -n "$_ve_pre_crash" ] && _ve_crash_block "an end-of-session check crashed before it could run (${_ve_pre_crash%, }, under scripts/lib), so it was skipped."
exit 0
