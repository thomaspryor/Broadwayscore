#!/usr/bin/env bash
# PreToolUse hook on the cloud-session tools send_later, create_trigger,
# add_repo (BRO-4236) and list_sessions (BRO-4635). They prompt the owner on
# their phone in every mode, even with an allow rule (list_sessions: seen in
# Auto mode, owner screenshot 2026-10-04). Deny the calls that have a
# prompt-free equivalent before the prompt appears.
#
# Scope, on purpose:
#   send_later / create_trigger: denied unless initiation is human_request (the
#     owner is asking right now, so they are there to confirm). human_schedule
#     re-arms are denied too: they prompt later, often while the owner sleeps,
#     and the unanswered prompt silently ends the watch (BRO-4258).
#   add_repo: denied only for thomaspryor/Broadwayscore when the session's
#     project checkout already is that repo. Every other repo passes through.
#   list_sessions: always denied; get_session by id is pre-approved.
#   create_session: allowed (BRO-5040, owner 2026-10-11: "Trigger sessions
#     yourself"). It was denied 2026-10-05 (BRO-4664) in favour of START-NOW
#     cards, but the board worker takes one card per firing and its queue ran
#     ~100-200 cards deep, so important work waited weeks. The owner accepts
#     one approval tap per started session. How to start and follow one:
#     .claude/CLOUD.md "Starting a worker session". Denied for a misspelled Broadwayscore
#     source_url: it starts in /home/user without project commands or hooks (BRO-5068); and with no `BUDGET: <1-12>h` prompt line (BRO-5673: ran 8-28 h uncapped) or `REPORT-BACK:` line (BRO-5781).
#     All create_session rules live in scripts/lib/create-session-gate.js and are reported together (BRO-8239);
#     `node scripts/session-model.js BRO-N --create-args` prints a payload that passes them.
#   PushNotification: denied when a scheduled run's summary, or any message that says
#     nothing is needed, names no owner action (BRO-10338, owner 2026-12-30: "Why do I
#     keep getting many of these notifications"). The task's own notification setting
#     does not cover this call. A push that names a real ask passes.
# Fails open (exit 0, no decision) on missing jq or unparseable input.
# Kill switch: REMOTE_TOOL_BLOCKER_DISABLE=1.

if [ -f "$HOME/.claude/hooks/$(basename "$0")" ]; then
  exit 0
fi
[ -n "$REMOTE_TOOL_BLOCKER_DISABLE" ] && exit 0
command -v jq >/dev/null 2>&1 || exit 0

input="$(cat)"
tool="$(printf '%s' "$input" | jq -r '.tool_name // ""' 2>/dev/null)" || exit 0

deny() {
  jq -n --arg r "$1" '{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:$r}}'
  exit 0
}

case "$tool" in
  PushNotification)
    # "quiet" phrases are removed before looking for an ask, so "ACTION NEEDED: none" is not one
    # and "ACTION NEEDED: approve the send. Nothing else needed." still is.
    verdict="$(printf '%s' "$input" | jq -r '
      (.tool_input.message // "" | tostring | ascii_downcase | gsub("’"; "\u0027") | gsub("\\*"; "")) as $m
      | ([ "(action|decision|input|reply|approval)s? (needed|required)( from you)? *[:–—-]+ *(none|nothing)\\b",
           "you need to( do)?: *(none|nothing)\\b",
           "(nothing|no (further |other )?(action|decision|input|reply|approval)s?)( else)?( is| are| was)? (needed|required)( from (you|the owner)| on your (end|side|part))?( (right now|now|at this time|today|tonight))?(?= *([.!,;:<)–—-]|$))",
           "(nothing|no action) for you to do", "nothing( else)? (that )?you need to do", "you (don\u0027t|do not) (need|have) to do anything",
           "no need to do anything", "nothing( is)? waiting (on|for) you", "nothing needs you\\b", "none needs? (you\\b|your [a-z]+)" ] | join("|")) as $quiet
      | ($m | test("<routine_summary\\b")) as $routine
      | ($m | gsub($quiet; " ")) as $rest
      | ($rest | test("(action|decision|input|reply|approval) (needed|required)|needs? you\\b|you need to|waiting (on|for) you|your (yes|ok|approval|answer|decision|reply)|please (approve|reply|answer|choose|pick|confirm|check|sign)")) as $ask
      | if ($routine or $rest != $m) and ($ask | not) then "deny" else "pass" end' 2>/dev/null)"
    [ "$verdict" = deny ] || exit 0
    deny "Blocked: this would ping the owner's phone to say nothing is needed (BRO-10338, owner 2026-12-30: \"Why do I keep getting many of these notifications every day on my phone. They're annoying.\"). If nothing is needed from the owner, do not reword it or retry: put the result in your final reply and end the turn without a push. An ordinary question goes on its Linear card as DECISION NEEDED. Only if something urgent really needs the owner now, send once more starting \"ACTION NEEDED: <what to do>\", which passes."
    ;;
  mcp__Claude_Code_Remote__create_session|mcp__claude-code-remote__create_session)
    # BRO-8239: every create_session rule (model BRO-5228, source_url BRO-5068, BUDGET BRO-5673, REPORT-BACK BRO-5781,
    # Opus cap + card policy BRO-6684) is checked in one pass by scripts/lib/create-session-gate.js, which lists every
    # violation in one refusal. A crash, a timeout or a missing node refuses loudly instead of letting every rule lapse.
    root="$(cd "$(dirname "$0")/../.." && pwd)"; canon='https://github.com/thomaspryor/Broadwayscore'
    url="$(printf '%s' "$input" | jq -r '.tool_input.source_url // "" | tostring' 2>/dev/null)"
    command -v node >/dev/null 2>&1 || deny "Blocked: node is not on PATH, so the create_session rules (scripts/lib/create-session-gate.js) cannot be checked. Start the session from a shell with node; the owner-only kill switch is REMOTE_TOOL_BLOCKER_DISABLE=1."
    # Stock macOS has no `timeout`: gtimeout, else no wrapper (the settings.json hook timeout still bounds it), as pr-write-guard.sh.
    if command -v timeout >/dev/null 2>&1; then TO=(timeout); elif command -v gtimeout >/dev/null 2>&1; then TO=(gtimeout); else TO=(); fi
    if gate="$(printf '%s' "$input" | "${TO[@]}" ${TO[0]:+12} node "$root/scripts/lib/create-session-gate.js" 2>/dev/null)"; then
      [ -n "$gate" ] && { printf '%s' "$gate" | jq . 2>/dev/null || printf '%s\n' "$gate"; exit 0; }
    else
      deny "Blocked: the create_session gate (scripts/lib/create-session-gate.js) crashed or timed out, so its rules could not be checked. Run \`printf '%s' '<this call as hook JSON>' | node scripts/lib/create-session-gate.js\` to see the error and fix it; the owner-only kill switch is REMOTE_TOOL_BLOCKER_DISABLE=1."
    fi
    # BRO-8468 items 8+9: one worker per card (no second worker while this session's child or another live session holds the
    # card) and a worker never starts a session for its own card. scripts/lib/session-fanout-guards.mjs; budgeted, fails open,
    # dead holder: TAKEOVER: <reason> prompt line; kill SESSION_FANOUT_CREATE_DISABLE=1.
    { [ -z "$url" ] || [ "$url" = "$canon" ]; } && fanout="$(printf '%s' "$input" | "${TO[@]}" ${TO[0]:+15} node "$root/scripts/lib/session-fanout-guards.mjs" --create-session 2>/dev/null)" && [ -n "$fanout" ] && { printf '%s\n' "$fanout"; exit 0; }
    # BRO-6088: allowed create_session -> advisory if this session's own card is plan-only (never denies; script fails open, kill switch PLAN_ONLY_CREATE_SESSION_DISABLE=1).
    printf '%s' "$input" | node "$root/scripts/plan-only-create-session-hook.js" 2>/dev/null
    ;;
  mcp__Claude_Code_Remote__send_later|mcp__claude-code-remote__send_later|\
  mcp__Claude_Code_Remote__create_trigger|mcp__claude-code-remote__create_trigger)
    initiation="$(printf '%s' "$input" | jq -r '.tool_input.initiation // ""' 2>/dev/null)"
    case "$initiation" in human_request) exit 0 ;; esac
    deny "Blocked: send_later and create_trigger put an approval prompt on the owner's phone every time (BRO-4236), so they are reserved for a reminder or schedule the owner is asking for in their current message. Re-arming a watch or loop is blocked too: nobody answers that prompt at night, so the watch would silently stop (BRO-4258). To check something again later (in a few hours, tomorrow), never ask the owner to approve a schedule or to reply \"yes, schedule it\": file a held card instead, which needs no tap (BRO-7880): node scripts/linear-brain.js create \"<title>\" --dispatch --priority <n> --not-before <ISO time, e.g. 2026-11-21T01:40:00Z> --notes \"<what to check, with a VERIFY: line>\" . Every board worker leaves it until that time and takes it after. Overnight watches the owner asks for are scheduled up front while they are awake; see docs/cloud-overnight-watch-runbook.md. Inside this turn, to follow work that must finish (a land.yml run, a deploy), wait in this turn with a run_in_background Bash loop or Monitor (e.g. poll until the land/<name> ref is deleted, which land.yml does on success); subscribe_pr_activity when a PR exists; ScheduleWakeup (always pass a prompt; max 3600s) only as a best-effort nudge, since it can fail to fire. If a watch you are running is now blocked, say so in your status line and next report (no push notification: the owner may be asleep) instead of retrying. Do not retry with the other scheduling tool, and do not relabel initiation: human_request means the owner's own current message asked for this reminder."
    ;;
  mcp__Claude_Code_Remote__add_repo|mcp__claude-code-remote__add_repo)
    owner="$(printf '%s' "$input" | jq -r '.tool_input.owner // "" | ascii_downcase | gsub("^\\s+|\\s+$"; "")' 2>/dev/null)"
    repo="$(printf '%s' "$input" | jq -r '.tool_input.repo // "" | ascii_downcase | gsub("^\\s+|\\s+$"; "") | sub("\\.git$"; "")' 2>/dev/null)"
    [ "$owner/$repo" = "thomaspryor/broadwayscore" ] || exit 0
    origin="$(git -C "${CLAUDE_PROJECT_DIR:-.}" config --get remote.origin.url 2>/dev/null | tr '[:upper:]' '[:lower:]')"
    case "$origin" in
      */thomaspryor/broadwayscore|*/thomaspryor/broadwayscore.git|*/thomaspryor/broadwayscore/) ;;
      *:thomaspryor/broadwayscore|*:thomaspryor/broadwayscore.git) ;;
      *) exit 0 ;;
    esac
    deny "Blocked: Broadwayscore is this session's own repository, attached when the session started, so add_repo would only put an approval prompt on the owner's phone (BRO-4236). Use the existing checkout. If a push or GitHub write is refused for lack of access, stop and tell the owner instead of retrying add_repo."
    ;;
  mcp__Claude_Code_Remote__list_sessions|mcp__claude-code-remote__list_sessions)
    deny "Blocked: list_sessions puts an approval prompt on the owner's phone in every mode, Auto included (BRO-4635). To check a session you started, call get_session with its session id (pre-approved, no prompt). For card workers, read the Linear card state or check for the land/<name> ref instead. If the owner asks which sessions are running, tell them to open the sessions list in the Claude app."
    ;;
esac
exit 0
