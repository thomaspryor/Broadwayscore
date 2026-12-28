#!/usr/bin/env bash
# pre-push-review-gate.sh — PreToolUse hook on Bash. The prose-independent
# review gate (Notion 39c637c5, incident 2026-07-12 gate-ab monitor).
#
# Problem: finish-line-gate.sh (Stop hook) only enforces the review chain when
# the assistant's final message CLAIMS completion. A session that ships code
# across turns ending in questions never emits a claim, so substantial
# unreviewed code lands on main (gate-ab monitor: 1 P0 + 4 P1s found only by
# user-prompted review). This hook anchors enforcement to the push itself.
#
# Scope: pushes whose DESTINATION is main (that's the threat model — unreviewed
# code landing on the prod trunk; Vercel deploys main HEAD). WIP branch backup
# pushes ("push every ~30 min") flow freely. Blocks when:
#   - the main-bound gated diff (src/, scripts/, .github/workflows/ code files
#     vs origin/main) exceeds the line budget (30) AND
#   - no fresh pass verdict exists in .claude/review-verdicts.jsonl
#     (written by /ship-check, /code-review, /second-opinion via
#     scripts/lib/review-gate.mjs --query=record) AND
#   - no `NO-SHIP-CHECK: <reason ≥15 chars>` in the in-flight assistant turn
#     (transcript scan) OR as a `# NO-SHIP-CHECK: <reason>` shell comment in
#     the gated command itself (2026-07-20, card #233: the transcript scan
#     alone can never see in-flight text — see the in-command check below) AND
#   - no user "ship immediately for: <reason>" override (review-gate namespace)
#
# Compound commands (ship-check round 3 P0-1): `git merge X && git push origin
# main` / `git commit … && git push` are evaluated on what WILL be pushed —
# the merge source ref / the working tree — not just the pre-merge branch tip.
#
# Decision logic lives in scripts/lib/review-gate.mjs (testable); transcript
# scanning in scripts/lib/transcript-scan.mjs. Emergency disable:
# REVIEW_GATE_DISABLE=1. Fail-open on any infrastructure error — this gate
# must never wedge an unrelated push.

# Self-skip preamble (project copy only): if the user-level master exists,
# it is the registered one on local CLI — let it fire and exit here. On cloud
# sandboxes ~/.claude/hooks/ doesn't exist, so this project copy runs.
if [ -f "$HOME/.claude/hooks/pre-push-review-gate.sh" ] && \
   [ "${BASH_SOURCE[0]}" != "$HOME/.claude/hooks/pre-push-review-gate.sh" ]; then
  exit 0
fi

[ "${REVIEW_GATE_DISABLE:-0}" = "1" ] && exit 0

input=$(cat)
command=$(echo "$input" | jq -r '.tool_input.command // empty' 2>/dev/null)
session_id=$(echo "$input" | jq -r '.session_id // empty' 2>/dev/null)
transcript=$(echo "$input" | jq -r '.transcript_path // empty' 2>/dev/null)
tool_use_id=$(echo "$input" | jq -r '.tool_use_id // empty' 2>/dev/null)

[ -z "$command" ] && exit 0

# BRO-5915's PR-write refusal (gh pr create/ready/merge, the gh api / curl /
# graphql equivalents) used to sit HERE, and was therefore dead on the Mac: the
# self-skip preamble above hands local CLI to ~/.claude/hooks's master copy,
# which has no such check, so the refusal only ever fired in cloud sandboxes
# (BRO-5926). It now lives in .claude/hooks/pr-write-guard.sh, a repo-only hook
# with no ~/.claude twin — the github-main-guard.sh pattern. Do not re-add it
# here: a guard that must hold everywhere cannot live behind that preamble.
# No transcript → we can't offer the NO-SHIP-CHECK escape hatch; fail open
# rather than wedge (matches pre-push-visual-gate.sh).
[ -z "$transcript" ] && exit 0
[ ! -f "$transcript" ] && exit 0

# `git -C <path> push` (ship-check round 3 P0-2): resolve the -C target FIRST —
# the session cwd may not be a git repo at all when -C carries the real target.
_GIT_C=$(printf '%s' "$command" | grep -oE 'git[[:space:]]+-C[[:space:]]+[^[:space:];&|)]+' | head -1 | awk '{print $3}')
GIT_C_REPO=""
if [ -n "$_GIT_C" ]; then
  case "$_GIT_C" in
    \~/*)  _GIT_C="$HOME/${_GIT_C#\~/}" ;;  # \~ : a bare tilde in a case pattern or prefix-strip is tilde-EXPANDED, so it never matched (BRO-4134)
    \~)    _GIT_C="$HOME" ;;
  esac
  [ -d "$_GIT_C" ] && GIT_C_REPO=$(git -C "$_GIT_C" rev-parse --show-toplevel 2>/dev/null)
fi

# SESSION_ROOT: git root of the CWD (may be a linked worktree); falls back to
# the -C target when the cwd isn't a repo.
SESSION_ROOT=$(git rev-parse --show-toplevel 2>/dev/null)
[ -z "$SESSION_ROOT" ] && SESSION_ROOT="$GIT_C_REPO"
[ -z "$SESSION_ROOT" ] && exit 0

# CANONICAL_ROOT: the main-worktree root (shared ledger + canonical libs).
_GIT_COMMON=$(git -C "$SESSION_ROOT" rev-parse --git-common-dir 2>/dev/null)
if [ -z "$_GIT_COMMON" ]; then
  CANONICAL_ROOT="$SESSION_ROOT"
else
  case "$_GIT_COMMON" in
    /*) CANONICAL_ROOT=$(dirname "$_GIT_COMMON") ;;
    *)  CANONICAL_ROOT=$(dirname "$SESSION_ROOT/$_GIT_COMMON") ;;
  esac
fi

# The gate only applies to repos that carry the libs (i.e. Broadwayscore).
# Canonical copies, so a worktree branch can't shadow the gate's logic.
SCAN="$CANONICAL_ROOT/scripts/lib/transcript-scan.mjs"
GATE="$CANONICAL_ROOT/scripts/lib/review-gate.mjs"
[ ! -f "$SCAN" ] && exit 0
[ ! -f "$GATE" ] && exit 0

# ── BRO-3425 transitional guard: a stale copy of the landing script ────────
# scripts/merge-worktree-to-main.sh is the ONLY session path to main; a
# worktree branched before BRO-3873 step 4 carries a copy that still merges
# into the SHARED main checkout and then pushes main directly (refused by
# scripts/hooks/pre-push — but only after the shared checkout was touched).
# The new copy carries the MERGE_SCRIPT_STALENESS_GUARD marker and re-execs
# origin/main's copy itself; a copy without the marker is refused here with
# the exact way to run origin/main's copy instead.
if [ "${LAND_ENFORCE_OFF:-0}" != "1" ] && ! printf '%s' "$command" | grep -qE '(^|[[:space:];&|(])LAND_ENFORCE_OFF=1([[:space:]]|;|$)'; then
  # Only an EXECUTION of the script: at a command boundary (optionally
  # behind VAR=val prefixes) or behind bash/sh/source. `cat …`, `sed -n …`,
  # `git diff -- …`, `git checkout origin/main -- …` name the file without
  # running it and must pass (ship-check finding: ~20 pre-change worktrees
  # could not even read or refresh their copy).
  _MS_TOKEN=$(printf '%s' "$command" | grep -oE '(^|[;&|(][[:space:]]*|(bash|sh|source)[[:space:]]+)([A-Z_][A-Z0-9_]*=[^[:space:]]*[[:space:]]+)*[^[:space:];&|("'"'"']*scripts/merge-worktree-to-main\.sh' | head -1 | grep -oE '[^[:space:];&|("'"'"']*scripts/merge-worktree-to-main\.sh$')
  if [ -n "$_MS_TOKEN" ]; then
    # SESSION_ROOT (EVAL_ROOT is not resolved until the push section below);
    # a `cd <path> && bash scripts/…` from another checkout resolves there.
    _MS_BASE="$SESSION_ROOT"
    _MS_CD=$(printf '%s' "$command" | grep -oE '(^|[[:space:];&|(])cd[[:space:]]+[^[:space:];&|<>)]+' | head -1 | sed 's/^[[:space:];&|(]*cd[[:space:]]*//')
    case "$_MS_CD" in \~/*) _MS_CD="$HOME/${_MS_CD#\~/}" ;; esac
    [ -n "$_MS_CD" ] && [ -d "$_MS_CD" ] && _MS_BASE="$_MS_CD"
    case "$_MS_TOKEN" in
      /*) _MS_PATH="$_MS_TOKEN" ;;
      *)  _MS_PATH="$_MS_BASE/${_MS_TOKEN#./}" ;;
    esac
    if [ -f "$_MS_PATH" ] && ! grep -q 'MERGE_SCRIPT_STALENESS_GUARD' "$_MS_PATH"; then
      echo "🛑 BLOCKED: $_MS_TOKEN is a pre-BRO-3425 copy of the landing script — it would merge into the SHARED main checkout and then be refused at push. Run origin/main's copy instead (it lands via land/** + land.yml, never touching the shared checkout): git fetch origin main && git show origin/main:scripts/merge-worktree-to-main.sh > \"\${TMPDIR:-/tmp}/land-main.sh\" && bash \"\${TMPDIR:-/tmp}/land-main.sh\" <branch>   (rollback only, logged: LAND_ENFORCE_OFF=1)" >&2
      exit 2
    fi
  fi
fi

# Is this a push-ingress command?
PUSH_RESULT=$(node "$SCAN" --query=push-ingress --command="$command" 2>/dev/null)
IS_PUSH=$(echo "$PUSH_RESULT" | jq -r '.isPush // false' 2>/dev/null)
[ "$IS_PUSH" != "true" ] && exit 0

# BRO-6136: resolve every operation's directory, including successive cds
# and generated shell scripts. Only exempt commands whose targets ALL belong
# to other repo families; unknown contexts keep the gate in scope.
_REPO_TARGET=$(node "$CANONICAL_ROOT/scripts/lib/command-repo.mjs" \
  --command="$command" --cwd="$PWD" --canonical-root="$CANONICAL_ROOT" \
  --operation=push 2>/dev/null)
EVAL_ROOT=$(printf '%s' "$_REPO_TARGET" | jq -r '.evalRoot // empty' 2>/dev/null)
if [ -n "$EVAL_ROOT" ]; then
  [ "$(printf '%s' "$_REPO_TARGET" | jq -r '.outOfScope // false' 2>/dev/null)" = "true" ] && exit 0
else
  # Fallback (BRO-8077): a lagging checkout without command-repo.mjs, or a
  # resolver crash, keeps the first-cd / -C routing instead of losing it.
  _FIRST_CD=$(printf '%s' "$command" | grep -oE '(^|[[:space:];&|(])cd[[:space:]]+[^[:space:];&|<>)]+' | head -1 | sed 's/^[[:space:];&|(]*cd[[:space:]]*//')
  EVAL_ROOT="$SESSION_ROOT"
  # Several cds: the first one does not say where the operation runs, so stay in scope.
  [ "$(printf '%s' "$command" | grep -oE '(^|[[:space:];&|(])cd[[:space:]]' | wc -l)" -gt 1 ] && _FIRST_CD=""
  if [ -n "$_FIRST_CD" ]; then
    case "$_FIRST_CD" in
      \~/*)  _FIRST_CD="$HOME/${_FIRST_CD#\~/}" ;;  # \~ : a bare tilde in a case pattern or prefix-strip is tilde-EXPANDED, so it never matched (BRO-4134)
      \~)    _FIRST_CD="$HOME" ;;
    esac
    if [ -d "$_FIRST_CD" ]; then
      _CD_REPO=$(git -C "$_FIRST_CD" rev-parse --show-toplevel 2>/dev/null)
      if [ -n "$_CD_REPO" ]; then
        if [ "$_CD_REPO" != "$CANONICAL_ROOT" ] && [ "$_CD_REPO" != "$SESSION_ROOT" ]; then
          _CD_CANON=$(cd "$_CD_REPO" && dirname "$(git rev-parse --git-common-dir 2>/dev/null)" 2>/dev/null)
          [ "$_CD_CANON" != "$CANONICAL_ROOT" ] && exit 0  # different repo — not our gate
        fi
        EVAL_ROOT="$_CD_REPO"  # same repo family: evaluate where the command runs
      fi
    fi
  fi
  # -C target resolved above; route evaluation there (same repo family) or
  # skip entirely (different repo — not our gate).
  if [ -n "$GIT_C_REPO" ]; then
    _C_COMMON=$(git -C "$GIT_C_REPO" rev-parse --git-common-dir 2>/dev/null)
    case "$_C_COMMON" in
      /*) _C_CANON=$(dirname "$_C_COMMON") ;;
      *)  _C_CANON="$GIT_C_REPO" ;;
    esac
    if [ "$_C_CANON" = "$CANONICAL_ROOT" ]; then
      EVAL_ROOT="$GIT_C_REPO"
    else
      exit 0
    fi
  fi
fi

# ── What is being pushed, and is any of it bound for main? ──────────────────
# Tokenize after `push`: skip flags (and the value of value-taking flags like
# -o/--push-option), stop at a command separator; first bare token is the
# remote, the rest are refspecs (ship-check round 3 P0-3: `src:dst` gated the
# wrong ref; P2: `-o ci.skip` ate the remote slot).
REFSPECS=$(printf '%s' "$command" | awk '
{
  in_push=0; skipped_remote=0; skipnext=0
  for(i=1;i<=NF;i++){
    raw=$i
    if(in_push && raw ~ /^[;&|]+$/) exit         # && ; || — push cmd ended
    tok=raw
    gsub(/^[;&|(]+/, "", tok)
    gsub(/["\047]/, "", tok)                      # "HEAD:main" -> HEAD:main (BRO-4238)
    if(tok=="push" && !in_push) { in_push=1; continue }
    if(!in_push) continue
    if(skipnext) { skipnext=0; continue }
    if(tok=="-o" || tok=="--push-option") { skipnext=1; continue }
    if(tok~/^-/) continue
    if(tok=="") continue
    if(!skipped_remote) { skipped_remote=1; continue }
    print tok
  }
}')

CANDIDATES=""
CUR_BRANCH=$(git -C "$EVAL_ROOT" branch --show-current 2>/dev/null)
# `bash scripts/lib/push-with-retry.sh [N] [branch]` has no `push` token for
# the awk above; its destination is its 2nd positional arg (default main),
# a HEAD->main push regardless of CUR_BRANCH (ported from the Mac master).
if [ -z "$REFSPECS" ] && printf '%s' "$command" | grep -qE 'push-with-retry\.sh'; then
  _PWR_DST=$(printf '%s' "$command" | sed -nE 's/.*push-with-retry\.sh[[:space:]]+[0-9]+[[:space:]]+([^[:space:];&|)]+).*/\1/p' | head -1)
  [ -z "$_PWR_DST" ] && _PWR_DST="main"
  case "$_PWR_DST" in main|refs/heads/main) REFSPECS="HEAD:main" ;; esac
fi
if [ -z "$REFSPECS" ]; then
  # Bare `git push` / wrapper script / gh pr merge: destination is the current
  # branch's upstream. Only gate when that's main.
  [ "$CUR_BRANCH" != "main" ] && exit 0
  CANDIDATES="HEAD"
else
  while IFS= read -r spec; do
    [ -z "$spec" ] && continue
    spec="${spec#+}"                    # +src:dst force form
    case "$spec" in
      *:*) src="${spec%%:*}"; dst="${spec#*:}" ;;
      *)   src="$spec";       dst="$spec" ;;
    esac
    [ -z "$src" ] && continue           # `:branch` deletion — pushes nothing
    case "$dst" in main|refs/heads/main) ;; *) continue ;; esac   # exact: not land/main (BRO-4238)
    if [ "$src" != "HEAD" ] && ! git -C "$EVAL_ROOT" rev-parse --verify --quiet "$src^{commit}" >/dev/null 2>&1; then
      src="HEAD"                        # unresolvable src — gate conservatively on HEAD
    fi
    CANDIDATES="$CANDIDATES $src"
  done <<EOF
$REFSPECS
EOF
  [ -z "${CANDIDATES// /}" ] && exit 0  # explicit refspecs, none bound for main
fi

# ── Sessions do not push main (BRO-3425 on the Mac, BRO-4238 in cloud) ──────
# Reaching here means a push whose destination is main. The only session path
# to main is a land/<name> branch: land.yml re-runs the gates on the rebased
# tree and fast-forwards main. Refused BEFORE the review-verdict check below: a
# reviewed diff still may not skip those gates. This repo only (on the Mac
# an origin that is missing or a local path counts as this repo too). Only an EXECUTED push at a command boundary counts (quoted strings
# stripped first), so `grep "git push origin main" file` passes. `gh pr merge`
# is caught only when the checkout is on main; `bash -c "..."` pushes are not
# seen (push-ingress). On the Mac every attempt is a `direct-push-attempt`
# row in the dispatch ledger. Overrides: LAND_ENFORCE_OFF=1 (prefix or env, logged as
# direct-push-allowed); REVIEW_GATE_DISABLE=1 skips this whole hook.
_DPA_REMOTE=$(git -C "$EVAL_ROOT" remote get-url origin 2>/dev/null | tr '[:upper:]' '[:lower:]')
_DPA_STRIPPED=$(printf '%s' "$command" | sed -E "s/\"[^\"]*\"//g; s/'[^']*'//g")
_DPA_OURS='thomaspryor/broadwayscore(\.git)?/?$'
[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] || _DPA_OURS="^\$|^/|^file:|$_DPA_OURS"
if printf '%s\n' "$_DPA_REMOTE" | grep -qE "$_DPA_OURS" \
   && printf '%s' "$_DPA_STRIPPED" | grep -qE '(^|[;&|(][[:space:]]*|&&[[:space:]]*|\|\|[[:space:]]*)([A-Z_][A-Z0-9_]*=[^[:space:]]*[[:space:]]+)*(env[[:space:]]+([A-Z_][A-Z0-9_]*=[^[:space:]]*[[:space:]]+)*)?((command|time|exec)[[:space:]]+)*(git([[:space:]]+(-[Cc][[:space:]]+[^[:space:]]+|--?[^[:space:]]+))*[[:space:]]+push|(bash[[:space:]]+)?[^[:space:]]*push-with-retry\.sh|gh[[:space:]]+pr[[:space:]]+merge)'; then
_DPA_OFF=0
if [ "${LAND_ENFORCE_OFF:-0}" = "1" ] || printf '%s' "$command" | grep -qE '(^|[[:space:];&|(])LAND_ENFORCE_OFF=1([[:space:]]|;|$)'; then _DPA_OFF=1; fi
_DPA_LEDGER="${DIRECT_PUSH_LEDGER_PATH:-$CANONICAL_ROOT/data/audit/dispatch-ledger.jsonl}"
_DPA_EVENT="direct-push-attempt"; [ "$_DPA_OFF" = 1 ] && _DPA_EVENT="direct-push-allowed"
if [ "${CLAUDE_CODE_REMOTE:-}" = "true" ]; then
  : # the ledger is Mac-local
elif [ -f "$CANONICAL_ROOT/scripts/lib/dispatch-ledger.js" ]; then
  DPA_LIB="$CANONICAL_ROOT/scripts/lib/dispatch-ledger.js" DPA_LEDGER="$_DPA_LEDGER" DPA_EVENT="$_DPA_EVENT" \
  DPA_SESSION="$session_id" DPA_CMD="$command" DPA_CWD="$EVAL_ROOT" DPA_BRANCH="$CUR_BRANCH" \
  node -e '
    try {
      const { appendEntry } = require(process.env.DPA_LIB);
      appendEntry({ event: process.env.DPA_EVENT, taskId: "direct-push", source: "pre-push-review-gate.sh",
        sessionId: process.env.DPA_SESSION || null, command: String(process.env.DPA_CMD || "").slice(0, 300),
        cwd: process.env.DPA_CWD, branch: process.env.DPA_BRANCH || null }, process.env.DPA_LEDGER);
    } catch (e) { process.exit(0); }
  ' >/dev/null 2>&1 || true
else
  mkdir -p "$(dirname "$_DPA_LEDGER")" 2>/dev/null
  jq -nc --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg e "$_DPA_EVENT" --arg s "$session_id" --arg c "${command:0:300}" --arg d "$EVAL_ROOT" --arg b "$CUR_BRANCH" \
    '{ts:$ts,event:$e,taskId:"direct-push",source:"pre-push-review-gate.sh",sessionId:$s,command:$c,cwd:$d,branch:$b}' \
    >> "$_DPA_LEDGER" 2>/dev/null || true
fi
if [ "$_DPA_OFF" != 1 ]; then
  echo "🛑 BLOCKED: sessions never push main directly (BRO-4238), data-only pushes included. On the Mac land via scripts/merge-worktree-to-main.sh (land/** branch) — direct pushes to main are refused (BRO-3425); run it with bash from your worktree, it prints LANDED with the sha (re-run to resume). Cloud: git push origin HEAD:refs/heads/land/<name>, then follow the Land run (CLOUD.md § Landing). land.yml runs the gates on the rebased tree and fast-forwards main. On the Mac this attempt was recorded in data/audit/dispatch-ledger.jsonl. Emergency override only, logged: LAND_ENFORCE_OFF=1 git push …" >&2
  exit 2
fi
fi

# Compound-command candidates (round 3 P0-1): the pushed state may not exist as
# a commit yet at hook time.
#   `git merge <ref> … && git push origin main` → evaluate the merge source(s)
#   `git commit … && git push`                 → evaluate the working tree
if printf '%s' "$command" | grep -qE '(^|[[:space:];&|(])git([[:space:]]+-[^[:space:]]+)*[[:space:]]+merge[[:space:]]'; then
  MERGE_TOKENS=$(printf '%s' "$command" | awk '
  {
    in_merge=0
    for(i=1;i<=NF;i++){
      raw=$i
      if(in_merge && raw ~ /^[;&|]+$/) { in_merge=0; continue }
      tok=raw
      gsub(/^[;&|(]+/, "", tok)
      if(tok=="merge") { in_merge=1; continue }
      if(!in_merge) continue
      if(tok~/^-/) continue
      gsub(/["'"'"']/, "", tok)
      if(tok!="") print tok
    }
  }')
  while IFS= read -r mt; do
    [ -z "$mt" ] && continue
    if git -C "$EVAL_ROOT" rev-parse --verify --quiet "$mt^{commit}" >/dev/null 2>&1; then
      CANDIDATES="$CANDIDATES $mt"
    fi
  done <<EOF
$MERGE_TOKENS
EOF
fi
if printf '%s' "$command" | grep -qE '(^|[[:space:];&|(])git([[:space:]]+-[^[:space:]]+)*[[:space:]]+commit'; then
  CANDIDATES="$CANDIDATES WORKTREE"
fi

# The task #584 CI-red claim-conflict check used to sit HERE too, and never ran
# (same preamble self-skip as above; its ledger was Mac-local). Removed with the
# whole claim mechanism in BRO-5931.

# ── Evaluate every candidate; the strictest verdict wins. ───────────────────
BLOCK_RESULT=""
for ref in $CANDIDATES; do
  RESULT=$(node "$GATE" --query=push-allowed --repo="$EVAL_ROOT" --ledger-root="$CANONICAL_ROOT" --ref="$ref" 2>/dev/null)
  [ -z "$RESULT" ] && continue          # lib error — fail open for this ref
  ALLOWED=$(echo "$RESULT" | jq -r '.allowed // false' 2>/dev/null)
  if [ "$ALLOWED" != "true" ]; then
    BLOCK_RESULT="$RESULT"
    break
  fi
done
[ -z "$BLOCK_RESULT" ] && exit 0

log_bypass() {
  # CLAUDE_LOG_DIR: test runners point this at a temp dir so fixture rows never
  # land in the real audit log. The reason is flattened to one line: a newline
  # in it split one row into several unparseable ones (BRO-4134).
  local _ld="${CLAUDE_LOG_DIR:-$HOME/.claude/logs}"
  mkdir -p "$_ld" 2>/dev/null
  printf '%s\t%s\t%s\t%s\n' "$(date +%s)" "$1" "$transcript" "$(printf '%s' "$2" | tr '\n\t' '  ' | cut -c1-200)" \
    >> "$_ld/finish-line-bypass.log" 2>/dev/null
  local log_file="$_ld/finish-line-bypass.log"
  if [ -f "$log_file" ] && [ "$(wc -l < "$log_file")" -gt 5000 ]; then
    tail -n 2000 "$log_file" > "$log_file.tmp" 2>/dev/null && mv "$log_file.tmp" "$log_file"
  fi
}

# NO-SHIP-CHECK override in the gated command itself, as a shell comment:
#   git push ...  # NO-SHIP-CHECK: <reason ≥15 chars>
# Assistant transcript text is flushed after PreToolUse; blocked turns can be lost.
# Read in-flight overrides from the command, as in pre-push-visual-gate.sh
# (2026-07-20 audit #233). Match a `#` preceded by whitespace/line-start,
# using the same visual-gate pattern, so a bare mid-string mention cannot match.
# A `#`-prefixed line inside a commit message or heredoc can still match.
# This accepted gap guards Claude's discipline, not hostile actors.
# Every use is logged. The reason must be at least 15 characters,
# matching the queryBypassToken convention.
_NSC_MATCH=$(printf '%s' "$command" | grep -oE '(^|[[:space:]])#[[:space:]]*NO-SHIP-CHECK:[[:space:]]+.{15,}' | head -1)
if [ -n "$_NSC_MATCH" ]; then
  log_bypass "NO-SHIP-CHECK-CMD" "$_NSC_MATCH"
  exit 0
fi

# NO-SHIP-CHECK: <reason ≥15 chars> in the in-flight assistant turn.
[ -n "$transcript" ] && [ -f "$transcript" ] && {
  SCAN_ARGS=(--query=bypass-token --token=NO-SHIP-CHECK --transcript="$transcript")
  [ -n "$tool_use_id" ] && SCAN_ARGS+=(--tool-use-id="$tool_use_id")
  BYPASS_RESULT=$(node "$SCAN" "${SCAN_ARGS[@]}" 2>/dev/null)
  HAS_BYPASS=$(echo "$BYPASS_RESULT" | jq -r '.hasBypass // false' 2>/dev/null)
  if [ "$HAS_BYPASS" = "true" ]; then
    log_bypass "NO-SHIP-CHECK-PUSH" "$(echo "$BYPASS_RESULT" | jq -r '.line // empty' 2>/dev/null)"
    exit 0
  fi

  # User override "ship immediately for: <reason>" — own marker namespace so
  # the visual gate's consumption of the same phrase doesn't starve this gate.
  OVERRIDE_RESULT=$(node "$SCAN" --query=override-active-for-push --transcript="$transcript" --session-id="$session_id" --marker-ns=review-gate --consume=true 2>/dev/null)
  OVERRIDE_OK=$(echo "$OVERRIDE_RESULT" | jq -r '.override // false' 2>/dev/null)
  if [ "$OVERRIDE_OK" = "true" ]; then
    log_bypass "SHIP-IMMEDIATELY-REVIEW-GATE" "$session_id"
    exit 0
  fi
}

GATED_LINES=$(echo "$BLOCK_RESULT" | jq -r '.gatedLines // "?"' 2>/dev/null)
REASON=$(echo "$BLOCK_RESULT" | jq -r '.reason // "no review verdict"' 2>/dev/null)
FILES=$(echo "$BLOCK_RESULT" | jq -r '(.gatedFiles // [])[:5] | join(" ")' 2>/dev/null)
echo "🛑 BLOCKED: push to main of $GATED_LINES unreviewed code lines ($REASON). Files: $FILES. This gate fires on the push itself — no completion claim needed. Run /ship-check (or /second-opinion for small diffs) NOW, fix findings, then push; the skill records the verdict automatically. Docs/data-only or pure-revert pushes may bypass with a line starting \`NO-SHIP-CHECK: <specific reason ≥15 chars>\` (logged and audited)." >&2
exit 2
