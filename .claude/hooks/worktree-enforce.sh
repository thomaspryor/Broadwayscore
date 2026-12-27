#!/usr/bin/env bash
# PreToolUse hook on Edit|Write|NotebookEdit|Bash — enforces CLAUDE.md §1's worktree
# rule for cloud/iOS sessions, which have no equivalent local-machine hook.
#
# CLAUDE.md §1: "Worktree scope (MANDATORY for ANY tracked code edit): src/,
# scripts/, .github/workflows/, supabase/, next.config.js, tsconfig.json,
# package.json, CLAUDE.md -> must be in a worktree before the first edit
# (local hooks + parallel CI silently revert uncommitted edits; memory/data
# files can skip)."
#
# Why this exists (2026-08-23): .claude/CLOUD.md documents that 12 local
# user-level hooks, including worktree-enforce, do NOT fire in cloud sandboxes
# (they never mount ~/.claude/). Until now, compliance with the worktree rule
# in a cloud/iOS session depended entirely on the model choosing to read and
# follow the CLAUDE.md text, with zero technical backstop -- unlike every
# other rule in this repo, which either has a hook or a CI gate. The
# project's own CLAUDE.md cites a real incident from this exact gap: "A
# parallel session lost page.tsx/index.ts this way on 2026-04-11."
#
# Design mirrors the local-CLI master (cloud-memory/feedback_worktree_code_
# changes.md) rather than reinventing it: git-based root/worktree detection
# (not string-matching on a hardcoded repo dirname), covers Bash writes
# (redirect/cp/mv/sed -i) in addition to Edit/Write/NotebookEdit, and reads
# NotebookEdit's actual `notebook_path` field. A first draft used substring
# matching on "/Broadwayscore/" and only checked `file_path` -- caught by
# /second-opinion review before it shipped: it silently under-enforced
# NotebookEdit (wrong field name -> always empty -> always allowed) and any
# path containing "Broadwayscore" twice, and it never covered Bash at all.
#
# Self-skip if user-level master exists (local CLI scenario) -- same pattern
# as every other hook in this directory.
# Planning-tier check (CLAUDE.md §20, BRO-6249); before the self-skip so no kill switch but PLANNING_TIER_MODE=off hides it.
input=$(cat) || exit 0
# BRO-9346: a project thread's post that shows the owner an image or Artifact needs a live-site side-by-side and a review
# first (scripts/lib/thread-visual-show-gate.mjs; threads only, fails open). Merged here instead of a new hook file.
if printf '%s' "$input" | grep -qE '"tool_name" *: *"mcp__hearthbot__(post_message|edit_message)"'; then
  # BRO-10034: then a "this is fixed/live" message is read by a separate model for the owner's own questions (why, what else).
  _td="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd)/scripts/lib"
  command -v node >/dev/null 2>&1 || exit 0
  for _g in thread-visual-show-gate.mjs thread-done-claim-review.mjs; do
    [ -f "$_td/$_g" ] || continue
    printf '%s' "$input" | node "$_td/$_g"; _rc=$?; [ "$_rc" = "0" ] || exit "$_rc"
  done
  exit 0
fi
if [ "$PLANNING_TIER_MODE" != "off" ] && printf '%s' "$input" | grep -q '"tool_name" *: *"Write"'; then
  PT="${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null)}/scripts/lib/planning-tier-hook.js"
  if [ -f "$PT" ] && command -v node >/dev/null 2>&1; then printf '%s' "$input" | node "$PT"; [ "$?" = "2" ] && exit 2; fi
fi
if [ -f "$HOME/.claude/hooks/$(basename "$0")" ]; then
  exit 0
fi
# BRO-8544: a send_message whose body says done/REPORT-BACK is refused while a parent message sits unread (before-report mode, fail-open).
if printf '%s' "$input" | grep -qE '"tool_name" *: *"mcp__(Claude_Code_Remote|claude-code-remote)__send_message"'; then
  if [ "${SESSION_FANOUT_DISABLE:-0}" != "1" ] && command -v node >/dev/null 2>&1; then
    _d="$(printf '%s' "$input" | timeout 15 node "$(cd "$(dirname "$0")/../.." && pwd)/scripts/lib/session-fanout-guards.mjs" --before-report 2>/dev/null)"
    [ -n "$_d" ] && printf '%s\n' "$_d"
  fi
  exit 0
fi
# BRO-8468 item 10: after PARTIAL/BLOCKED REPORT-BACK, no mutations until a new message; pre-check child markers before Node.
# Budgeted, fail-open logic: scripts/lib/session-fanout-guards.mjs. WORKTREE_ENFORCE_DISABLE does not apply; SESSION_FANOUT_REPORT_DISABLE does.
if [ "${SESSION_FANOUT_DISABLE:-0}" != "1" ] && [ "${SESSION_FANOUT_REPORT_DISABLE:-0}" != "1" ] && command -v node >/dev/null 2>&1; then
  _t="$(printf '%s' "$input" | sed -n 's/.*"transcript_path" *: *"\([^"]*\)".*/\1/p' | head -1)"
  if [ -n "$_t" ] && { [ -n "${CLAUDE_PARENT_SESSION_ID:-}${PARENT_SESSION_ID:-}" ] || grep -q 'BUDGET:' "$_t" 2>/dev/null; } && grep -q '__send_message"' "$_t" 2>/dev/null && grep -qE 'REPORT-BACK BRO-[0-9]' "$_t" 2>/dev/null; then
    _d="$(printf '%s' "$input" | timeout 15 node "$(cd "$(dirname "$0")/../.." && pwd)/scripts/lib/session-fanout-guards.mjs" --after-report 2>/dev/null)"
    [ -n "$_d" ] && { printf '%s\n' "$_d"; exit 0; }
  fi
fi

[ -n "$WORKTREE_ENFORCE_DISABLE" ] && exit 0

command -v jq >/dev/null 2>&1 || exit 0
command -v git >/dev/null 2>&1 || exit 0

tool_name=$(printf '%s' "$input" | jq -r '.tool_name // empty' 2>/dev/null)

# in_scope_path REL -- true (rel_path set) if REL (repo-root-relative) falls
# under CLAUDE.md §1's scope list.
is_in_scope() {
  case "$1" in
    src/*|scripts/*|.github/workflows/*|supabase/*) return 0 ;;
    next.config.js|next.config.ts|next.config.mjs|tsconfig.json|package.json|package-lock.json|CLAUDE.md) return 0 ;;
    *) return 1 ;;
  esac
}

# resolve_and_check ABS_PATH -- given an absolute file path, resolves its
# containing directory's git toplevel + common-dir via git itself (the same
# idiom pre-push-review-gate.sh / session-start.sh already use in this repo,
# rather than string-matching a hardcoded repo dirname). Prints nothing;
# sets globals BLOCK=1/0 and REL (relative path, for the message) as a side
# effect. Fails open (BLOCK=0) on any git error -- this hook must never wedge
# on a path git can't reason about (e.g. scratch files outside any repo).
BLOCK=0
REL=""
resolve_and_check() {
  local abs="$1" dir toplevel common_dir main_root
  [ -z "$abs" ] && return
  dir=$(dirname -- "$abs")
  [ -d "$dir" ] || dir="."   # file may not exist yet (Write) -- cwd's repo is still the right context
  toplevel=$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null) || return
  # --path-format=absolute (git >=2.31) sidesteps git-common-dir's relative-
  # vs-absolute ambiguity: it's relative ("`.git`") when the repo IS its own
  # common dir (main checkout), but absolute for a linked worktree. A first
  # draft branched on leading "/" and got the main-checkout case wrong
  # (caught by this hook's own test suite before shipping).
  common_dir=$(git -C "$toplevel" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return
  main_root=$(dirname -- "$common_dir")
  [ -z "$main_root" ] && return
  # Already inside a linked worktree (toplevel != the main checkout) -- the
  # rule is satisfied regardless of which repo-relative path is being touched.
  [ "$toplevel" != "$main_root" ] && return
  [ -f "$toplevel/.claude/hooks/worktree-enforce.sh" ] || return  # BRO-9156: only a repo carrying this rule (the app repo works on main)
  REL="${abs#"$toplevel"/}"
  [ "$REL" = "$abs" ] && return   # abs wasn't actually under toplevel -- not this repo
  is_in_scope "$REL" && BLOCK=1
}

block_message() {
  cat >&2 <<EOF
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
🛑 BLOCKED: editing tracked code ("$1") outside a worktree

CLAUDE.md §1: any edit under src/, scripts/, .github/workflows/, supabase/,
next.config.js, tsconfig.json, package.json, or CLAUDE.md must happen inside
a worktree -- local git hooks + parallel CI can silently revert uncommitted
edits made directly in the main checkout (real incident: 2026-04-11,
page.tsx/index.ts lost this way).

Call EnterWorktree first, then retry this edit inside the worktree path it
gives you. In a cloud session make it with Bash instead (EnterWorktree can
wait on an approval nobody answers, BRO-5040):
  git fetch origin main && git worktree add -b <branch> .claude/worktrees/<name> origin/main
then work under that path. (memory/, cloud-memory/, and data/ files are exempt -- this only
fires for the tracked-code paths above.)

Bypass for a genuine false positive: WORKTREE_ENFORCE_DISABLE=1
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
EOF
}

case "$tool_name" in
  Edit|Write)
    file_path=$(printf '%s' "$input" | jq -r '.tool_input.file_path // empty' 2>/dev/null)
    [ -z "$file_path" ] && exit 0
    resolve_and_check "$file_path"
    ;;
  NotebookEdit)
    # NotebookEdit's schema field is notebook_path, not file_path -- a first
    # draft of this hook read file_path here and silently never enforced on
    # NotebookEdit calls (caught in /second-opinion review, 2026-08-23).
    file_path=$(printf '%s' "$input" | jq -r '.tool_input.notebook_path // .tool_input.file_path // empty' 2>/dev/null)
    [ -z "$file_path" ] && exit 0
    resolve_and_check "$file_path"
    ;;
  Bash)
    # Mirrors the local-CLI master's Bash coverage (added 2026-04-12 after
    # incident #2: a session's protected-path edit was made via a redirect,
    # not Edit/Write, and slipped through). Only flags a redirect/cp/mv/sed -i
    # whose TARGET resolves (via resolve_and_check) to an in-scope path
    # outside a worktree -- read-only commands (grep/cat/ls) and paths that
    # only appear inside string args (e.g. `notion-brain.js --notes "..."`)
    # are not matched because we require an adjacent redirect/cp/mv/sed -i
    # operator immediately before the path token.
    command=$(printf '%s' "$input" | jq -r '.tool_input.command // empty' 2>/dev/null)
    [ -z "$command" ] && exit 0
    # Extract candidate target paths. Two shapes, deliberately kept separate:
    #   - >, >>, tee: target is the single token right after the operator.
    #   - cp, mv, sed -i: target is the LAST token of that clause (cp/mv take
    #     SRC... DST; sed -i takes an expression before the file). Taking
    #     $NF of the >/tee match would be wrong here (it'd grab the first
    #     source arg, not the destination) -- caught by this hook's own test
    #     suite (T13/T14 initially failed to block a `cp`/`sed -i` write)
    #     before shipping, so the two cases stay on separate patterns.
    # Deliberately conservative -- false negatives (missed writes) fail open
    # per this hook's design; false positives would wedge an unrelated
    # command with no escape hatch beyond WORKTREE_ENFORCE_DISABLE.
    # BRO-7723: scan a copy with heredoc bodies and multi-word quoted strings
    # blanked, so prose that mentions a redirect (a --notes "... > scripts/x.js")
    # is not read as a write. Single-token quotes keep their content: > "x.js".
    # One left-to-right pass over both quote kinds, so an apostrophe inside "..."
    # (or a " inside '...') never pairs with a later quote. Quoted code stays:
    # a string after -c or eval, or one holding $( or a backtick, is kept whole.
    # Known gap: a << inside quoted prose is read as a heredoc opener.
    # perl missing or failing -> scan the raw command (old behaviour).
    scan=$(printf '%s' "$command" | perl -0pe '
      s/(<<-?[ \t]*["\x27]?(\w+)["\x27]?[^\n]*)\n(?:.*?\n)??[ \t]*\2[ \t]*(?=\n|$)/$1/gs;
      s{((?<![\w-])(?:-c|eval)[ \t]+)?(?:"((?:[^"\\]|\\.)*)"|\x27([^\x27]*)\x27)}{
        my ($all, $pre, $c) = ($&, $1, defined $2 ? $2 : $3);
        (defined $pre || $c =~ m{\$\(|`}) ? $all : ($c =~ m{\s} ? "\"\"" : $c)
      }ge;
    ' 2>/dev/null) || scan="$command"
    [ -z "$scan" ] && scan="$command"
    targets=$(
      {
        printf '%s' "$scan" | grep -oE '(^|[[:space:]])(>>?|tee)[[:space:]]+[^[:space:];&|]+' | awk '{print $NF}'
        printf '%s' "$scan" | grep -oE '(^|[;&|]|&&|\|\|)[[:space:]]*(cp|mv|sed[[:space:]]+-i[a-zA-Z0-9]*)[[:space:]]+[^;&|]+' | awk '{print $NF}'
      }
    )
    [ -z "$targets" ] && exit 0
    # Relative targets resolve against a leading `cd DIR &&|;` (2026-11-18); dirs normalized so ./scripts/x cannot dodge the scope check.
    base=$(pwd -P); d=$(printf '%s' "$scan" | sed -nE '1s/^[[:space:]]*cd[[:space:]]+([^[:space:];&|]+)[[:space:]]*(&&|;).*/\1/p' | tr -d "\"'")
    case "$d" in "~"|"~/"*) d="$HOME${d#\~}" ;; esac
    [ -n "$d" ] && { base=$(cd "$d" 2>/dev/null && pwd -P) || base=$(pwd -P); }
    while IFS= read -r t; do
      case "$t" in "") continue ;; /*) abs="$t" ;; *) abs="$base/$t" ;; esac
      tdir=$(cd "$(dirname -- "$abs")" 2>/dev/null && pwd -P) && abs="$tdir/$(basename -- "$abs")"
      resolve_and_check "$abs"
      [ "$BLOCK" = "1" ] && break
    done <<EOF
$targets
EOF
    ;;
  *) exit 0 ;;
esac

[ "$BLOCK" != "1" ] && exit 0
block_message "$REL"
exit 2
