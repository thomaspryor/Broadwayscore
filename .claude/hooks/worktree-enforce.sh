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
# Project-thread posts, merged here instead of new hook files. BRO-9346: an image or Artifact needs a live side-by-side and a
# review first. BRO-10034: a "this is fixed/live" post is read by a separate model for the owner's questions (why, what else). BRO-10228: go-live card wording.
if printf '%s' "$input" | grep -qE '"tool_name" *: *"mcp__hearthbot__(post_message|edit_message|request_decision)"'; then
  _tv="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd)/scripts/lib"; command -v node >/dev/null 2>&1 || exit 0
  for _g in go-live-card-gate.mjs thread-visual-show-gate.mjs thread-done-claim-review.mjs; do [ ! -f "$_tv/$_g" ] || printf '%s' "$input" | node "$_tv/$_g" || exit $?; done; exit 0
fi
# The same text is the Mac master ~/.claude/hooks/worktree-enforce.sh (BRO-8077, scripts/check-cloud-parity.js). There the repo
# copy has already run the planning check, and only the owner's one Broadwayscore checkout is enforced.
_we_master=""; [ "$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd -P)" = "$(cd "$HOME/.claude/hooks" 2>/dev/null && pwd -P)" ] && _we_master=1
if [ -z "$_we_master" ] && [ "$PLANNING_TIER_MODE" != "off" ] && printf '%s' "$input" | grep -q '"tool_name" *: *"Write"'; then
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

[ -z "$_we_master" ] && [ -n "$WORKTREE_ENFORCE_DISABLE" ] && exit 0   # no bypass on the Mac

command -v jq >/dev/null 2>&1 || exit 0
command -v git >/dev/null 2>&1 || exit 0

tool_name=$(printf '%s' "$input" | jq -r '.tool_name // empty' 2>/dev/null)

# in_scope_path REL -- true (rel_path set) if REL (repo-root-relative) falls
# under CLAUDE.md §1's scope list.
is_in_scope() {
  case "$1" in
    src|src/*|scripts|scripts/*|.github/workflows|.github/workflows/*|supabase|supabase/*) return 0 ;;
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
  # The directory may not exist yet (Write creates it): its nearest existing parent has the right repo.
  while [ ! -d "$dir" ] && [ "$dir" != "/" ] && [ "$dir" != "." ]; do dir=$(dirname -- "$dir"); done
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
  [ -z "$_we_master" ] || [ "$main_root" = "$(cd "${BROADWAYSCORE_REPO:-$HOME/Broadwayscore}" 2>/dev/null && pwd -P)" ] || return
  REL="${abs#"$toplevel"/}"
  [ "$REL" = "$abs" ] && return   # abs wasn't actually under toplevel -- not this repo
  is_in_scope "$REL" && BLOCK=1
}

block_message() {
  cat >&2 <<EOF
🛑 BLOCKED: editing tracked code ("$1") outside a worktree (CLAUDE.md §1: parallel sessions and CI revert uncommitted edits in the main checkout).
Mac: call EnterWorktree, then retry at the path it gives you. Already in one: your path points at the main checkout, add the worktree prefix.
Cloud: use Bash, since EnterWorktree can wait on an approval nobody answers (BRO-5040):
  git fetch origin main && git worktree add -b <branch> .claude/worktrees/<name> origin/main
memory/, cloud-memory/ and data/ are exempt. Cloud bypass for a genuine false positive: WORKTREE_ENFORCE_DISABLE=1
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
    # Scan write targets, not incidental mentions in prose. Direct git rm/mv
    # need both sides checked, including moves out of a protected directory.
    command=$(printf '%s' "$input" | jq -r '.tool_input.command // empty' 2>/dev/null)
    [ -z "$command" ] && exit 0
    # Write targets, per shell clause (BRO-8077 folds in the Mac master's verbs):
    #   > >> &> 2> : the token after the operator, with or without a space.
    #   cp, install: the destination (last argument, or -t DIR).
    #   mv, git mv, git rm, tee, sed -i: every argument, since each one changes.
    # Redirects and trailing comments are dropped before the arguments are read,
    # so `cp a scripts/x.js 2>/dev/null # note` still sees scripts/x.js.
    # False negatives fail open; a false positive would wedge an unrelated command.
    # BRO-7723: scan a copy with heredoc bodies dropped and each quoted string
    # made one plain word (spaces and shell characters become \x01), so prose
    # that mentions a redirect (a --notes "... > scripts/x.js") is not read as a
    # write, while cp a "scripts/a b.js" still names its target.
    # One left-to-right pass over both quote kinds, so an apostrophe inside "..."
    # (or a " inside '...') never pairs with a later quote. Quoted code stays:
    # a string after -c or eval, or one holding $( or a backtick, is kept whole.
    # Known gap: a << inside quoted prose is read as a heredoc opener.
    # A plain git rm/mv (alone or after one cd) is read exactly by worktree-git-targets.mjs (BRO-10141). In a longer
    # command, or when that reader cannot run, the clause scan below also reads its operands. perl missing -> redirects only.
    wd=$(printf '%s' "$input" | jq -r '.cwd // empty' 2>/dev/null); base=$(cd "${wd:-.}" 2>/dev/null && pwd -P) || base="$wd"
    gitpaths=""; WE_GIT=""
    case "$command" in
      *git[[:blank:]]*rm[[:blank:]]*|*git[[:blank:]]*mv[[:blank:]]*)
        reader="$(dirname -- "${BASH_SOURCE[0]}")/../../scripts/lib/worktree-git-targets.mjs"
        [ -z "$_we_master" ] || reader="${BROADWAYSCORE_REPO:-$HOME/Broadwayscore}/scripts/lib/worktree-git-targets.mjs"
        gitpaths=$(cd "$base" 2>/dev/null && printf '%s' "$command" | node "$reader" 2>/dev/null) || WE_GIT=1 ;;
    esac
    parsed=$(printf '%s' "$command" | WE_GIT="$WE_GIT" perl -0ne '
      s/\\\n/ /g; my $home = s/\$(?:HOME\b|\{HOME\})/$ENV{HOME}/g;
      $home += s/\$(?:PWD\b|\{PWD\}|\(pwd\))/./g; $home += s/\$(?:CLAUDE_PROJECT_DIR\b|\{CLAUDE_PROJECT_DIR\})/$ENV{CLAUDE_PROJECT_DIR} || "."/ge;
      s/(<<-?[ \t]*["\x27]?(\w+)["\x27]?[^\n]*)\n(?:.*?\n)??[ \t]*\2[ \t]*(?=\n|$)/$1/gs;
      s{((?<![\w-])(?:-\w*c|eval)[ \t]+)?(?:"((?:[^"\\]|\\.)*)"|\x27([^\x27]*)\x27)}{
        my ($all, $pre, $c) = ($&, $1, defined $2 ? $2 : $3);
        if (defined $pre || $c =~ m{\$\(|`}) { $all } elsif ($c eq "") { "\"\"" } else { $c =~ tr/ \t\r\n;&|()<>#/\x01/; $c }
      }ge;
      s/(^|[\s;])#[^\n]*/$1/g;
      my ($cd) = /^\s*cd\s+([^\s;&|]+)\s*(?:&&|;)/; $cd //= ""; $cd =~ tr/"\x27//d; $cd =~ tr/\x01/ /; print "$cd\n";
      my $git = $ENV{WE_GIT} || $home || !/^\s*(?:cd\s+\S+\s*&&\s*)?git\s/ || /[;|<>\n]/ || (() = /&&/g) > ($cd ne "" ? 1 : 0);
      my @t;
      push @t, $1 while /(?<![-=<>])(?:&|\d+)?>>?\|?[ \t]*([^\s;&|()<>]+)/g;
      s/(?:&|\d+)?>>?\|?[ \t]*(?:&[\d-]+|[^\s;&|()<>]+)//g;
      s/\s\\;/ ;/g; s/\s-exec(?:dir)?\s/ ; /g;
      for (split /[;&|\n()`]/) {
        s/^\s*(?:(?:then|do|else|if|while|!|\{|(?:sudo|command|time|timeout|nice|nohup|env|exec|xargs)(?:\s+-[InPLsdu]\s+\S+|\s+-\S+|\s+\d\S*)*|[A-Za-z_]\w*=\S*|(?:\S*\/)?(?:ba|z)?sh\s+-\w*c|eval)\s+)*["\x27]?\s*//;
        my ($v, @a) = grep { !/^(?:""|\+|\\)$/ } split; next unless defined $v; $v =~ s{.*/}{}; my $dir = "";
        if ($v eq "git") {
          next unless $git;
          while (@a && $a[0] =~ /^-/) { my $f = shift @a; if ($f eq "-C") { $dir = shift(@a) . "/" } elsif ($f eq "-c") { shift @a } }
          my $sub = shift @a // ""; next if $sub !~ /^(?:rm|mv)$/ || grep { /^-[a-z]*n|^--dry-run$/ } @a; @a = grep { !/\$/ } @a;
        } elsif ($v eq "sed") {   # the script is not a file
          next unless grep { /^-[A-Za-z]*i|^--in-place/ } @a;
          my $e = 0; for my $i (reverse 0 .. $#a) { if ($a[$i] =~ /^-[A-Za-z]*[ef]$|^--(?:expression|file)$/) { splice @a, $i, 2; $e = 1 } elsif ($a[$i] =~ /^--(?:expression|file)=/) { $e = 1 } }
          @a = grep { !/^-/ } @a; shift @a unless $e;
        }
        elsif ($v !~ /^(?:cp|mv|install|tee)$/) { next }
        my ($into) = join(" ", @a) =~ /(?:^| )(?:-t ?|--target-directory[= ])(\S+)/;
        @a = grep { !/^-/ } @a;
        if ($v =~ /^(?:cp|install)$/) { @a = defined $into ? ("$into/x") : @a > 1 ? ($a[-1]) : () }
        push @t, map { m{^/} ? $_ : "$dir$_" } @a;
      }
      for (@t) { tr/"\x27//d; tr/\x01/ /; print "$_\n" if length }
    ' 2>/dev/null) || parsed=$(printf '\n'; printf '%s' "$command" | grep -oE '(^|[[:space:]])>>?[[:space:]]*[^[:space:];&|]+' | sed 's/^[[:space:]]*>*[[:space:]]*//')
    targets=$(printf '%s\n' "$parsed" | tail -n +2; printf '%s\n' "$gitpaths")
    [ -z "$targets" ] && exit 0
    # Relative targets resolve against a leading `cd DIR &&|;` (2026-11-18); dirs normalized so ./scripts/x cannot dodge the scope check.
    d=$(printf '%s\n' "$parsed" | head -1)
    case "$d" in "~"|"~/"*) d="$HOME${d#\~}" ;; esac
    [ -n "$d" ] && { d=$(cd "$base" 2>/dev/null; cd "$d" 2>/dev/null && pwd -P) && base="$d"; }
    while IFS= read -r t; do
      case "$t" in "") continue ;; "~/"*) abs="$HOME${t#\~}" ;; /*) abs="$t" ;; *) abs="$base/$t" ;; esac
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
