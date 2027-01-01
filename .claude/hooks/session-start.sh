#!/bin/bash

# Self-skip if the user-level master hook exists (local CLI scenario).
# Cloud sandboxes do not have ~/.claude/hooks/, so the project copy runs there.
# Avoids double-firing identical logic on local sessions where the user-level
# Claude Code settings.json already wires the master at ~/.claude/hooks/<this-script-name>.
if [ -f "$HOME/.claude/hooks/$(basename "$0")" ]; then
  exit 0
fi
# Session-start hook: injects critical rules as additionalContext
# Modeled after Superpowers' using-superpowers meta-skill

# Capture event type from stdin (JSON). Fall back to "startup" if stdin is empty
# or jq isn't available. Fetching blocks run on startup/resume only, except the code-checkout
# sync below, which also runs on compact so long sessions pick up hook fixes (BRO-7789).
SESSION_INPUT=$(cat 2>/dev/null || true)
if [ -z "$SESSION_INPUT" ]; then
  SESSION_EVENT="startup"
else
  SESSION_EVENT=$(echo "$SESSION_INPUT" | jq -r '.source // "startup"' 2>/dev/null)
  [ -z "$SESSION_EVENT" ] && SESSION_EVENT="startup"
fi

# ── Xcode toolchain guard (BRO-3375) ─────────────────────────────────────────
# 2026-09-15: an Xcode CLT update revoked license acceptance and every `git`
# command on this Mac died at once, taking out 35+ live sessions and the whole
# launchd fleet. /usr/bin/git is a stub linked against libxcselect (the license
# gate); the real git binaries are not. The guard keeps PATH `git` off the stub
# by maintaining a managed shim at ~/.claude/bin/git and /opt/homebrew/bin/git,
# and repairs it here, at session start, before this session's first git call.
#
# Fail-soft by construction: node missing, lib missing, or the lib throwing must
# all leave session start completely unaffected. Silent when healthy — 35+
# sessions start per day, and a banner that appears every time is a banner
# nobody reads by the end of the week.
#
# NOTE the explicit `exit 0` at the end of this file. session-start.sh has no
# `set -e` and no trailing exit, so whatever the LAST command evaluates to
# becomes the hook's status; a bare `if` that happens to be false would make
# every session start report a failed hook.
XCODE_GUARD_LIB="$HOME/.claude/hooks/lib/xcode-toolchain-guard.js"
if [ -f "$XCODE_GUARD_LIB" ] && command -v node >/dev/null 2>&1; then
  XCODE_GUARD_OUT=$(node -e '
    try {
      const g = require(process.argv[1]);
      // skipLicense: the license layer costs up to ~15s when it is unhappy
      // (two probes plus a sudo -n lookup) and it is NOT what keeps this
      // session alive — the shim is. The launchd job owns the license.
      // probeTimeoutMs is likewise bounded: session start must never stall
      // behind a sick toolchain, which is exactly when it would otherwise be
      // slowest, on every one of 35+ sessions.
      const banner = g.formatBanner(g.ensureToolchain({
        log: () => {},
        skipLicense: true,
        probeTimeoutMs: 3000,
      }));
      if (banner) process.stdout.write(banner);
    } catch (e) {
      // A guard failure must never surface as a session-start failure.
    }
  ' "$XCODE_GUARD_LIB" 2>/dev/null || true)
  if [ -n "${XCODE_GUARD_OUT:-}" ]; then
    echo ""
    echo "$XCODE_GUARD_OUT"
    echo ""
  fi
fi

# Auto-pull claude-config (silent, non-blocking — if it fails, session continues)
if [ -x "$HOME/.claude/bin/claude-sync" ]; then
  "$HOME/.claude/bin/claude-sync" pull >/dev/null 2>&1 || true
fi

# Reap any zombie `gh` polling loops from prior/parallel sessions BEFORE they
# burn the GitHub rate limit. PreToolUse blocks new ones; this catches the
# ones that slipped through (older sessions, crashed sessions). 2026-05-23.
if [ -x "$HOME/.claude/hooks/gh-zombie-reap.sh" ]; then
  "$HOME/.claude/hooks/gh-zombie-reap.sh" 2>&1 || true
fi

# Integrity check: verify critical CLAUDE.md anchor phrases haven't been reverted.
# Source of truth: <repo>/scripts/lib/claude-md-anchors.json (also a blocking CI
# gate in test.yml lint-workflows). Fail-soft: if the JSON or node is unavailable,
# fall back to the built-in phrase list; this block never aborts session start.
REPO_ROOT=$(git rev-parse --show-toplevel 2>/dev/null)
if [ -n "$REPO_ROOT" ] && [ -f "$REPO_ROOT/CLAUDE.md" ]; then
  ANCHORS_JSON="$REPO_ROOT/scripts/lib/claude-md-anchors.json"
  PHRASES=""
  if [ -f "$ANCHORS_JSON" ] && command -v node >/dev/null 2>&1; then
    PHRASES=$(node -e 'try{const a=require(process.argv[1]).anchors||[];process.stdout.write(a.join("\n"))}catch(e){}' "$ANCHORS_JSON" 2>/dev/null || true)
  fi
  # Fallback to the built-in list if the JSON yielded nothing (older checkout,
  # parse error, node missing). Only for a repo with Broadwayscore's layout: every
  # other repo's CLAUDE.md would trip a bogus INTEGRITY FAILURE (2026-07-26).
  [ -z "$PHRASES" ] && [ -d "$REPO_ROOT/scripts/lib" ] && PHRASES=$'Board = Linear\nOpening Night Readiness\nTest Extraction Pattern\nEmail Broadcast Safety'
  MISSING=""
  while IFS= read -r phrase; do
    [ -z "$phrase" ] && continue
    grep -qF "$phrase" "$REPO_ROOT/CLAUDE.md" || MISSING="$MISSING [$phrase]"
  done <<< "$PHRASES"
  if [ -n "$MISSING" ]; then
    echo ""
    echo "!!! CLAUDE.md INTEGRITY FAILURE — required anchor(s) missing:$MISSING"
    echo "!!! Fix IMMEDIATELY: re-apply from git history before doing ANY other work."
    echo ""
  fi
fi

# Load-time size check. Both files load into every session as system context.
# Line limits alone are gamed by long lines — check BOTH line count AND byte size.
# MEMORY.md: 180 lines / 20KB. CLAUDE.md: 150 lines / 12KB. Caps grew silently
# to 345 lines / 23KB before being noticed (2026-05-08), then again to 206/23KB by
# 2026-06-05 because this warning is advisory and got ignored (warning fatigue).
# MEMORY.md is now hard-enforced at WRITE time by memory-index-cap-guard.sh
# (PreToolUse) — this warning is the secondary/visibility layer for CLAUDE.md and
# for catching drift from non-Edit/Write writers (e.g. rebuild-memory-index.js).
if [ -n "$REPO_ROOT" ]; then
  CLAUDE_FILE="$REPO_ROOT/CLAUDE.md"
  CLAUDE_LINE_LIMIT=150
  CLAUDE_BYTES_LIMIT=14336  # 14KB (~3.5K tokens) — don't grow; trim at next /wrap-up
  if [ -f "$CLAUDE_FILE" ]; then
    CLAUDE_LINES=$(wc -l < "$CLAUDE_FILE" | tr -d ' ')
    CLAUDE_BYTES=$(wc -c < "$CLAUDE_FILE" | tr -d ' ')
    if [ "${CLAUDE_LINES:-0}" -gt "$CLAUDE_LINE_LIMIT" ]; then
      echo ""
      echo "🔶 CLAUDE.md is $CLAUDE_LINES lines (cap: $CLAUDE_LINE_LIMIT). Trim before next /wrap-up."
      echo ""
    fi
    if [ "${CLAUDE_BYTES:-0}" -gt "$CLAUDE_BYTES_LIMIT" ]; then
      echo ""
      echo "🔶 CLAUDE.md is ${CLAUDE_BYTES}B (~$((CLAUDE_BYTES/4)) tokens, limit: 12KB)."
      echo "   Line count doesn't capture density — trim descriptions, move detail to memory/."
      echo ""
    fi
  fi

  # MEMORY.md is per-project at ~/.claude/projects/<encoded-cwd>/memory/MEMORY.md
  ENCODED=$(echo "$REPO_ROOT" | sed 's|/|-|g')
  MEMORY_FILE="$HOME/.claude/projects/$ENCODED/memory/MEMORY.md"
  MEMORY_LINE_LIMIT=180
  MEMORY_BYTES_LIMIT=20000  # ~5K tokens; matches memory-index-cap-guard.sh write-time cap
  if [ -f "$MEMORY_FILE" ]; then
    MEMORY_LINES=$(wc -l < "$MEMORY_FILE" | tr -d ' ')
    MEMORY_BYTES=$(wc -c < "$MEMORY_FILE" | tr -d ' ')
    if [ "${MEMORY_LINES:-0}" -gt "$MEMORY_LINE_LIMIT" ]; then
      echo ""
      echo "🔶 MEMORY.md is $MEMORY_LINES lines (cap: $MEMORY_LINE_LIMIT). Harness truncates at ~200."
      echo ""
    fi
    if [ "${MEMORY_BYTES:-0}" -gt "$MEMORY_BYTES_LIMIT" ]; then
      echo ""
      echo "🔶 MEMORY.md is ${MEMORY_BYTES}B (~$((MEMORY_BYTES/4)) tokens, cap: 20KB)."
      echo "   Write-time guard should hold this; if you see it, a non-Edit writer grew it."
      echo "   Trim: each entry = [Title](file.md) — one short hook"
      echo ""
    fi
  fi
fi

# Worktree reminder: if this session is starting in the main repo root (not a
# worktree), and CLAUDE.md is present, surface a prominent reminder to use
# EnterWorktree before any code edits. Added 2026-04-11 after a parallel session
# lost page.tsx/index.ts work to a git hook race. See feedback_worktree_code_changes.md.
if [ -n "$REPO_ROOT" ] && [ -f "$REPO_ROOT/CLAUDE.md" ]; then
  if [[ "$PWD" != *"/.claude/worktrees/"* ]]; then
    echo ""
    echo "🔶 WORKTREE REMINDER: this session is starting in the MAIN repo, not a worktree."
    echo "   If you'll be editing any tracked code file — src/, scripts/, .github/workflows/,"
    echo "   next.config.js, tsconfig.json, package.json — call EnterWorktree FIRST."
    if [ "${CLAUDE_CODE_REMOTE:-}" = "true" ]; then
      echo "   Cloud: make it with Bash instead, EnterWorktree can wait on an approval nobody"
      echo "   answers (BRO-5040): git worktree add -b <branch> .claude/worktrees/<name> origin/main"
    fi
    echo "   Local git hooks and parallel CI commits silently revert uncommitted edits."
    echo "   A parallel session lost page.tsx/index.ts this way on 2026-04-11."
    echo "   Rule: memory/feedback_worktree_code_changes.md"
    echo ""
  fi
fi

# Command-file drift check. The repo mirrors ~/.claude/commands/*.md into
# .claude/commands/ so cloud sessions (no ~/.claude) get the same skills.
# LOCALLY THE GLOBAL ~/.claude COPY IS THE ONE THAT LOADS (BRO-7887: a Mac
# ship-check loaded a month-old global copy without the skeptic step), so drift
# means local sessions silently run a stale skill. A global copy that is strictly
# behind is synced by scripts/lib/sync-stale-commands.sh; the rest warns below.
# Canonical rule: the two copies must be IDENTICAL; merge best-of-both.
if [ -n "$REPO_ROOT" ] && [ -d "$REPO_ROOT/.claude/commands" ] && [ -d "$HOME/.claude/commands" ]; then
  _cf_synced=$([ -f "$REPO_ROOT/scripts/lib/sync-stale-commands.sh" ] && bash "$REPO_ROOT/scripts/lib/sync-stale-commands.sh" "$REPO_ROOT" 2>/dev/null)
  [ -n "$_cf_synced" ] && echo "🔁 COMMAND-FILE SYNC: global ~/.claude/commands was behind the repo; synced and committed:$_cf_synced"
  DRIFTED=""
  for cf in "$REPO_ROOT"/.claude/commands/*.md; do
    [ -f "$cf" ] || continue
    cb=$(basename "$cf")
    gf="$HOME/.claude/commands/$cb"
    if [ -f "$gf" ] && ! cmp -s "$cf" "$gf"; then
      # Direction hint only — claude-sync pull (above) rewrites global mtimes,
      # and -nt is false on ties, so treat this as a starting point, not truth.
      if [ "$cf" -nt "$gf" ]; then
        DRIFTED="$DRIFTED
     $cb (repo copy has newer mtime)"
      elif [ "$gf" -nt "$cf" ]; then
        DRIFTED="$DRIFTED
     $cb (global ~/.claude copy has newer mtime)"
      else
        DRIFTED="$DRIFTED
     $cb (same mtime — inspect the diff)"
      fi
    fi
  done
  if [ -n "$DRIFTED" ]; then
    echo ""
    echo "🔶 COMMAND-FILE DRIFT: repo .claude/commands/ differs from ~/.claude/commands/ —"
    echo "   local sessions load the GLOBAL ~/.claude copy, so one side is running a stale skill:$DRIFTED"
    echo "   First check: if the repo copy is just behind origin/main"
    echo "   (git diff origin/main -- .claude/commands/ is non-empty in a stale worktree),"
    echo "   pull/rebase instead of merging. Otherwise fix NOW (worktree for the repo"
    echo "   side): diff each pair, merge best-of-both, make both sides byte-identical,"
    echo "   commit repo + claude-sync push."
    echo ""
  fi
fi

# Hook-file drift (.claude/hooks vs ~/.claude/hooks) is not checked here: scripts/check-cloud-parity.js owns it (BRO-4239,
# alerts from sync-memory-to-repo.sh), and scripts/sync-stale-hooks.js carries a newer repo hook to its Mac master (BRO-8077).

# Staleness check for private-repo data checkouts (startup event only).
# Pattern: sessions frequently read stale local data, burn context on a bad
# diagnosis, then realize mid-session they need to `git pull`. This check
# surfaces the staleness BEFORE the session's first tool call.
#
# Reuses scripts/sync-review-texts.sh --check-only (added 79bccac7b0) which
# does a 5s-timeout fetch + state reporting without any commits/pushes.
#
# Paths watched (repo | sync-script | label):
#   data/review-texts         → scripts/sync-review-texts.sh      (review-texts)
#   ~/broadway-scorecard-data → inline ancestry check below         (core-data)
#
# Fires on startup AND resume — resume is actually the higher-value case since
# long-running sessions that pause + resume are when local drift matters most.
# Skips /clear and /compact (mid-session); only the code-checkout sync runs on compact (BRO-7789).
# We print to STDOUT (same channel as the CRITICAL RULES banner below) so the
# warning is surfaced via additionalContext, which is empirically guaranteed
# to reach the assistant (system reminder at top of every message).
if { [ "$SESSION_EVENT" = "startup" ] || [ "$SESSION_EVENT" = "resume" ]; } && [ -n "$REPO_ROOT" ] && [ -f "$REPO_ROOT/scripts/sync-review-texts.sh" ]; then
  CHECK_OUT=$(bash "$REPO_ROOT/scripts/sync-review-texts.sh" --check-only 2>/dev/null || true)
  # Parse state=X behind=N ahead=M dirty=Y
  CHECK_STATE=$(echo "$CHECK_OUT" | sed -n 's/.*state=\([a-z]*\).*/\1/p')
  CHECK_BEHIND=$(echo "$CHECK_OUT" | sed -n 's/.*behind=\([0-9]*\).*/\1/p')
  CHECK_AHEAD=$(echo "$CHECK_OUT" | sed -n 's/.*ahead=\([0-9]*\).*/\1/p')
  CHECK_DIRTY=$(echo "$CHECK_OUT" | sed -n 's/.*dirty=\([a-z]*\).*/\1/p')
  # Check signals independently — a dirty tree can ALSO be behind, so we print
  # both warnings when both apply. Only skip when state is clean/nogit/nofetch.
  if [ "$CHECK_STATE" != "clean" ] && [ "$CHECK_STATE" != "nogit" ] && [ "$CHECK_STATE" != "nofetch" ] && [ -n "$CHECK_STATE" ]; then
    if [ "${CHECK_BEHIND:-0}" != "0" ] && [ "${CHECK_AHEAD:-0}" = "0" ] && [ "$CHECK_DIRTY" = "no" ]; then
      echo ""
      echo "🔶 STALE LOCAL DATA: data/review-texts is $CHECK_BEHIND commit(s) behind origin/main."
      echo "   Sessions that read review-texts will see outdated data (this is the #1 cause"
      echo "   of 'why are these files missing?' confusion)."
      echo "   Safe to fast-forward. Run before any read/enrich/audit:"
      echo "     cd data/review-texts && git pull --ff-only origin main"
      echo ""
    elif [ "${CHECK_BEHIND:-0}" = "0" ] && [ "${CHECK_AHEAD:-0}" != "0" ] && [ "$CHECK_DIRTY" = "no" ]; then
      echo ""
      echo "🔶 UNPUSHED LOCAL COMMITS: data/review-texts is $CHECK_AHEAD commit(s) ahead of origin/main."
      echo "   You have local work that hasn't been pushed. Not stale but watch for divergence."
      echo "   Push when ready: cd data/review-texts && bash ../../scripts/lib/push-with-retry.sh"
      echo ""
    elif [ "${CHECK_BEHIND:-0}" != "0" ] && [ "${CHECK_AHEAD:-0}" != "0" ]; then
      echo ""
      echo "🚨 DIVERGED: data/review-texts is $CHECK_BEHIND behind AND $CHECK_AHEAD ahead of origin/main (dirty=$CHECK_DIRTY)."
      echo "   Rebase needed before reading/writing review-texts. Run:"
      echo "     cd data/review-texts && git pull --rebase origin main"
      echo "   If conflicts: resolve with 'checkout --theirs' (CI wins) then rebase --continue."
      echo ""
    elif [ "$CHECK_DIRTY" = "yes" ]; then
      # Pure-dirty case: uncommitted changes (possibly also behind).
      MSG_SUFFIX=""
      if [ "${CHECK_BEHIND:-0}" != "0" ]; then
        MSG_SUFFIX=" AND $CHECK_BEHIND commit(s) behind origin"
      fi
      echo ""
      echo "🔶 DIRTY WORKING TREE: data/review-texts has uncommitted changes${MSG_SUFFIX}."
      echo "   Commit or stash before enrichment/rebuild. See: cd data/review-texts && git status"
      echo ""
    fi
  fi
fi

# CORE-DATA staleness (added 2026-08-20). The block above watches
# data/review-texts; ~/broadway-scorecard-data had NO warning at all — the
# header's own path table already flagged it as "(no --check-only helper yet)".
#
# Why it matters, from an incident that cost two dispatches: the core clone
# supplies shows.json / reviews.json / outlet-registry.json into data/ via
# setup-local-data.sh. A clone 2 commits behind produced a stale
# outlet-registry.json, which read as "this fix never landed". A card was
# reopened against two workers who had BOTH been correct, with a pointed
# "don't close this again" comment on top. Stale core data does not fail
# loudly like a missing file — it silently yields WRONG CONCLUSIONS.
#
# Ancestry only, deliberately: unlike review-texts, this clone legitimately
# carries untracked local artifacts (.notion-corpus-runs/, actor-slugs.json,
# cast-manifest.json), so copying the dirty-tree warning would fire every
# session and train the reader to ignore it (adversarial review, Codex).
#
# Fail-open and bounded: same 5s perl alarm guard the review-texts path uses,
# skipped entirely when the clone is absent (cloud sandboxes, fresh machines).
# session-start runs on ~20 concurrent windows; an unbounded fetch here would
# delay every one of them.
if { [ "$SESSION_EVENT" = "startup" ] || [ "$SESSION_EVENT" = "resume" ]; }; then
  CORE_DATA_DIR="${BSC_DATA_REPO:-$HOME/broadway-scorecard-data}"
  if [ -d "$CORE_DATA_DIR/.git" ]; then
    # Explicit refspec: a bare `git fetch origin main` can leave
    # refs/remotes/origin/main stale under some refspec configs, which would
    # make the rev-list below silently report 0 behind — the exact false
    # negative this block exists to prevent.
    perl -e 'alarm shift; exec @ARGV' 5 \
      git -C "$CORE_DATA_DIR" fetch origin '+refs/heads/main:refs/remotes/origin/main' -q 2>/dev/null
    CORE_BEHIND=$(git -C "$CORE_DATA_DIR" rev-list --count HEAD..refs/remotes/origin/main 2>/dev/null || echo 0)
    CORE_AHEAD=$(git -C "$CORE_DATA_DIR" rev-list --count refs/remotes/origin/main..HEAD 2>/dev/null || echo 0)
    : "${CORE_BEHIND:=0}" "${CORE_AHEAD:=0}"
    if [ "$CORE_BEHIND" != "0" ] && [ "$CORE_AHEAD" != "0" ]; then
      echo ""
      echo "🚨 CORE DATA DIVERGED: $CORE_DATA_DIR is $CORE_BEHIND behind AND $CORE_AHEAD ahead of origin/main."
      echo "   shows.json / reviews.json / outlet-registry.json in data/ may be BOTH stale and locally modified."
      echo "   Reconcile before trusting any data-layer conclusion:"
      echo "     cd $CORE_DATA_DIR && git pull --rebase origin main"
      echo ""
    elif [ "$CORE_BEHIND" != "0" ]; then
      echo ""
      echo "🔶 STALE CORE DATA: $CORE_DATA_DIR is $CORE_BEHIND commit(s) behind origin/main."
      echo "   data/shows.json, data/reviews.json and data/outlet-registry.json are served from"
      echo "   this clone. Stale core data does NOT fail loudly — it silently produces WRONG"
      echo "   CONCLUSIONS (a card was reopened against two correct workers this way on 2026-08-20)."
      echo "   Before asserting anything about the data layer, refresh it:"
      echo "     cd $CORE_DATA_DIR && git pull --ff-only origin main && cd - && ./scripts/setup-local-data.sh"
      echo "   Or check the authoritative copy directly, without pulling:"
      echo "     git -C $CORE_DATA_DIR show origin/main:outlet-registry.json"
      echo ""
    elif [ "$CORE_AHEAD" != "0" ]; then
      echo ""
      echo "🔶 UNPUSHED CORE DATA: $CORE_DATA_DIR is $CORE_AHEAD commit(s) ahead of origin/main."
      echo "   Local core-data commits that CI has not seen. Push before relying on a rebuild:"
      echo "     cd $CORE_DATA_DIR && bash ~/Broadwayscore/scripts/lib/push-with-retry.sh 7 main"
      echo ""
    fi
  fi
fi
{ [ "$SESSION_EVENT" = "startup" ] || [ "$SESSION_EVENT" = "resume" ]; } && [ -f "$REPO_ROOT/scripts/lib/core-data-files.js" ] && perl -e 'alarm shift; exec @ARGV' 5 node "$REPO_ROOT/scripts/lib/core-data-files.js" stale-copies "$REPO_ROOT/data" "${BSC_DATA_REPO:-$HOME/broadway-scorecard-data}" --warn 2>/dev/null  # BRO-3523/BRO-3331: stale data/ copies vs the core-data clone

# CODE-REPO staleness (BRO-2663, added 2026-08-31). The two blocks above watch
# derived data checkouts (review-texts, core-data clone); nothing warned when
# the CODE checkout itself was behind origin/main. Same hazard, same shape: a
# stale checkout does not fail loudly, it produces a WRONG CONCLUSION. On
# 2026-08-31 a crown session read scripts/audit-regex-patterns.test.mjs from a
# checkout 18 commits behind, found a landed commit's 5 new tests apparently
# missing, and nearly reopened a card against a correct worker. The crown
# loop's own "am I ahead" check (`git rev-list --count origin/main..HEAD`)
# answers a different question and reads 0 in both the current AND the
# arbitrarily-behind case — it cannot catch this; the missing direction is
# `HEAD..origin/main`, which is what scripts/lib/code-checkout-staleness.js
# runs. Scoped to the shared MAIN checkout only (`$PWD` not under
# .claude/worktrees/) — a worktree branch is ahead of origin/main by
# definition (its own commits), so this same behind/ahead shape there is
# normal, not the incident's hazard (second-opinion review, BRO-2663 plan
# review). Extracted to a lib (not inlined like the CORE-DATA block above) so
# it's unit-tested — see scripts/tests/session-start-staleness.test.mjs.
#
# BRO-4229: in a CLOUD session the check also fast-forwards the checkout when
# nothing can be lost (trySyncCodeCheckout), so hook fixes landed on main reach
# sessions already in flight. It targets $CLAUDE_PROJECT_DIR, where the hook
# wrappers in .claude/settings.json read their scripts from, even when $PWD is
# a worktree. On the Mac (CODE_SYNC=no) it only reports, on startup and resume.
CODE_DIR="$REPO_ROOT"
CODE_SYNC=no
if [ "${CLAUDE_CODE_REMOTE:-}" = "true" ] && [ -n "${CLAUDE_PROJECT_DIR:-}" ]; then
  CODE_DIR="$CLAUDE_PROJECT_DIR"
  CODE_SYNC=yes
fi
if { [ "$SESSION_EVENT" = "startup" ] || [ "$SESSION_EVENT" = "resume" ] || { [ "$SESSION_EVENT" = "compact" ] && [ "$CODE_SYNC" = yes ]; }; } \
   && [ -n "$CODE_DIR" ] && [[ "$CODE_DIR" != *"/.claude/worktrees/"* ]] \
   && [ -f "$CODE_DIR/scripts/lib/code-checkout-staleness.js" ] \
   && command -v node >/dev/null 2>&1; then
  CODE_STALE_MSG=$(node -e '
    const lib = require(process.argv[1]);
    const repoDir = process.argv[2];
    const cloud = process.argv[3] === "yes", ev = process.argv[4], bg = ev === "compact" ? () => null : lib.startBackgroundSync; // BRO-7789: no background job mid-session
    const r = lib.runCodeCheckoutStalenessCheck({ repoDir, fetchTimeoutMs: cloud ? lib.CLOUD_FETCH_TIMEOUT_MS : undefined });
    if (cloud && r.fetched === false) {
      let d = "";
      try { d = require("child_process").execFileSync("git", ["-C", repoDir, "log", "-1", "--format=%cd"], { encoding: "utf8" }).trim(); } catch {}
      console.log(lib.formatFetchFailedMessage(repoDir, d, bg(repoDir)));
    }
    if (cloud) { lib.recordHookRegistration(repoDir, ev); lib.trackMainWhenNothingLocal(repoDir); }
    if (cloud && r.behind > 0) {
      const s = ev === "compact" && lib.backgroundSyncRunning(repoDir) ? { synced: false, reason: "a background catch-up is still running" } : lib.trySyncCodeCheckout({ repoDir, behind: r.behind, ahead: r.ahead, startBackground: bg });
      const synced = lib.formatCodeCheckoutSyncMessage(s, repoDir);
      if (synced) { console.log(synced); process.exit(0); }
      if (r.message) console.log(`${r.message}\n   (auto-sync skipped: ${s.reason})`);
      process.exit(0);
    }
    if (r.message) console.log(r.message);
  ' "$CODE_DIR/scripts/lib/code-checkout-staleness.js" "$CODE_DIR" "$CODE_SYNC" "$SESSION_EVENT" 2>/dev/null || true)
  if [ -n "$CODE_STALE_MSG" ]; then
    echo ""
    echo "$CODE_STALE_MSG"
    echo ""
  fi
fi


# BRO-7628: Next 16 stops on a telemetry/upgrade notice (SecurityFatalError) unless telemetry is off, and tsc/next build
# run out of memory at the default heap. Persist both for every command of the session. Cloud only, idempotent.
if [ "${CLAUDE_CODE_REMOTE:-}" = "true" ] && [ -n "${CLAUDE_ENV_FILE:-}" ] && ! grep -q "BSC cloud env" "$CLAUDE_ENV_FILE" 2>/dev/null; then
  {
    echo '# BSC cloud env (BRO-7628)'
    echo 'export NEXT_TELEMETRY_DISABLED=1'
    echo 'case "${NODE_OPTIONS:-}" in *max-old-space-size*) ;; *) export NODE_OPTIONS="${NODE_OPTIONS:-} --max-old-space-size=8192" ;; esac'
  } >> "$CLAUDE_ENV_FILE" 2>/dev/null || true
fi

# BRO-7628: put generated files a killed land check left behind (data/gold-lists-computed.json) back to HEAD, in the
# main checkout and its worktrees, so the stop hook stops reporting "uncommitted changes". Cloud only, fail-open.
if [ "${CLAUDE_CODE_REMOTE:-}" = "true" ] && { [ "$SESSION_EVENT" = "startup" ] || [ "$SESSION_EVENT" = "resume" ]; } \
   && [ -n "${CLAUDE_PROJECT_DIR:-}" ] && [ -f "$CLAUDE_PROJECT_DIR/scripts/lib/restore-prebuild-residue.js" ]; then
  perl -e 'alarm shift; exec @ARGV' 15 node "$CLAUDE_PROJECT_DIR/scripts/lib/restore-prebuild-residue.js" "$CLAUDE_PROJECT_DIR" 2>/dev/null || true
fi

# BRO-7492: node_modules vs package-lock drift warning (main checkout only; logic in the lib, fail-open).
{ [ "$SESSION_EVENT" = "startup" ] || [ "$SESSION_EVENT" = "resume" ]; } && [ -n "$REPO_ROOT" ] && [ -f "$REPO_ROOT/scripts/lib/installed-deps-drift.js" ] && perl -e 'alarm shift; exec @ARGV' 10 node "$REPO_ROOT/scripts/lib/installed-deps-drift.js" --session-start "$REPO_ROOT" 2>/dev/null; { [ "${CLAUDE_CODE_REMOTE:-}" = "true" ] && [ -f "$REPO_ROOT/scripts/check-node-modules-completeness.js" ]; } && perl -e 'alarm shift; exec @ARGV' 110 node "$REPO_ROOT/scripts/check-node-modules-completeness.js" --fix --hook 2>/dev/null

# Scoring-delta session baseline (added 2026-06-04). data/review-texts is a single
# clone SHARED by all concurrent CMUX sessions, so `scoring-delta.js`'s `git diff
# HEAD` saw the UNION of every session's uncommitted churn and reported dozens of
# "flips" belonging to OTHER sessions (2026-06-01 incident). Snapshot the files
# already dirty at THIS session's start, keyed by CMUX surface id, so scoring-delta
# can exclude pre-existing churn and report only this session's own changes.
# Best-effort, capped, never blocks startup. Read by scripts/scoring-delta.js
# loadSessionBaseline().
RT_DIR="${REPO_ROOT:-}/data/review-texts"
RT_SID="${CMUX_SURFACE_ID:-${CMUX_WORKSPACE_ID:-}}"
if [ -n "$RT_SID" ] && [ -d "$RT_DIR/.git" ]; then
  RT_BASELINE="/tmp/scoring-delta-baseline-${RT_SID}.tsv"
  (
    cd "$RT_DIR" 2>/dev/null || exit 0
    # First 500 already-dirty .json files + their content sha1. 500 covers the
    # realistic churn (≈90 observed); beyond that the un-listed files just fall
    # back to being reported (no worse than before this fix).
    git diff HEAD --name-only 2>/dev/null \
      | grep '\.json$' | head -500 \
      | while IFS= read -r f; do
          [ -f "$f" ] && printf '%s\t%s\n' "$(shasum -a1 "$f" 2>/dev/null | cut -d' ' -f1)" "$f"
        done > "$RT_BASELINE" 2>/dev/null
  ) || true
fi

# An abandoned merge leaves unmerged index entries but no active marker.
# In a linked checkout .git is a pointer, and each worktree has its own markers.
CHECKOUT_GIT_DIR=""
if [ -n "$REPO_ROOT" ]; then
  CHECKOUT_GIT_DIR=$(git -C "$REPO_ROOT" rev-parse --absolute-git-dir 2>/dev/null) ||
    CHECKOUT_GIT_DIR=$(git -C "$REPO_ROOT" rev-parse --git-dir 2>/dev/null) || CHECKOUT_GIT_DIR=""
  case "$CHECKOUT_GIT_DIR" in *$'\n'*|*$'\r'*) CHECKOUT_GIT_DIR="" ;; /*) ;; *) CHECKOUT_GIT_DIR="" ;; esac
  if [ ! -d "$CHECKOUT_GIT_DIR" ]; then
    CHECKOUT_GIT_DIR=""
    [ ! -d "$REPO_ROOT/.git" ] || CHECKOUT_GIT_DIR="$REPO_ROOT/.git"
  fi
fi
if [ -n "$CHECKOUT_GIT_DIR" ]; then
  UNMERGED_COUNT=$(cd "$REPO_ROOT" && git ls-files -u 2>/dev/null | wc -l | tr -d ' ')
  if [ "${UNMERGED_COUNT:-0}" -gt 0 ]; then
    HAS_ACTIVE_OP=no
    for f in MERGE_HEAD REBASE_HEAD CHERRY_PICK_HEAD REVERT_HEAD; do
      [ -e "$CHECKOUT_GIT_DIR/$f" ] && HAS_ACTIVE_OP=yes && break
    done
    [ -d "$CHECKOUT_GIT_DIR/rebase-merge" ] || [ -d "$CHECKOUT_GIT_DIR/rebase-apply" ] && HAS_ACTIVE_OP=yes
    if [ "$HAS_ACTIVE_OP" = "no" ]; then
      UNMERGED_FILES=$(cd "$REPO_ROOT" && git ls-files -u 2>/dev/null | awk '{print $4}' | sort -u | head -5 | sed 's/^/     /')
      echo ""
      echo "🛑 STALLED MERGE STATE: index has $UNMERGED_COUNT conflict entry/entries but no"
      echo "   MERGE_HEAD / REBASE_HEAD / CHERRY_PICK_HEAD. A prior session aborted mid-merge."
      echo "   This persists across sessions until resolved. Fix before any other work:"
      echo "   Unmerged paths:"
      echo "$UNMERGED_FILES"
      echo "   Resolution options:"
      echo "     # accept incoming (theirs) for one file:"
      echo "     git checkout --theirs <path> && git add <path>"
      echo "     # accept local (ours) for one file:"
      echo "     git checkout --ours <path> && git add <path>"
      echo "     # nuclear: drop the conflict and reset that path to HEAD"
      echo "     git reset HEAD <path> && git checkout -- <path>"
      echo ""
    fi
  fi
fi

# Stale in-progress-operation-marker detection on the SHARED MAIN worktree
# (BRO-142, recurrence of #916/#1279/#1445; generalized from MERGE_HEAD-only
# to REBASE_HEAD/CHERRY_PICK_HEAD/REVERT_HEAD by task #1558 after a second,
# independent incident). Separately inspect shared main even when this
# session is in a linked checkout with its own clean index and no markers.
# Read-only: warns only, never mutates — see detect-stale-merge-head.sh's
# header for why auto-recovery was deliberately rejected for v1.
if [ -n "$REPO_ROOT" ]; then
  BRO142_MAIN_DIR=$(cd "$REPO_ROOT" 2>/dev/null && git worktree list --porcelain 2>/dev/null | awk '/^worktree /{print $2; exit}')
  # Source from the MAIN worktree's copy, not this session's own REPO_ROOT —
  # a worktree branched before this fix landed on main has no such file at
  # $REPO_ROOT even though $BRO142_MAIN_DIR is fully wedged (Codex finding,
  # 2026-08-14 ship-check). Sourcing from main means the fix covers every
  # worktree session the instant it lands, not gradually as each worktree
  # happens to rebase.
  BRO142_LIB="$BRO142_MAIN_DIR/scripts/lib/detect-stale-merge-head.sh"
  if [ -n "$BRO142_MAIN_DIR" ] && [ -d "$BRO142_MAIN_DIR" ] && [ -f "$BRO142_LIB" ]; then
    # shellcheck source=scripts/lib/detect-stale-merge-head.sh
    source "$BRO142_LIB"
    for BRO142_MARKER in ${STALE_MARKER_TYPES:-MERGE_HEAD}; do
      BRO142_RESULT=$(marker_staleness "$BRO142_MAIN_DIR" "$BRO142_MARKER" 2>/dev/null)
      BRO142_STATUS="${BRO142_RESULT%% *}"
      if [ "$BRO142_STATUS" = "stale" ]; then
        echo ""
        marker_staleness_message "$BRO142_MAIN_DIR" "$BRO142_MARKER" "$BRO142_STATUS" "${BRO142_RESULT#* }"
        echo ""
      fi
    done
  fi
fi

# Conflict-marker check for local data/review-texts. Added 2026-04-26 after a
# session found 287 broken-JSON files (<<<<<<< Updated upstream / >>>>>>> Stashed
# changes) in the local working copy with ZERO in the private repo — local-only
# corruption from past stash/rebase ops that silently drops review-texts from
# every local rebuild. See memory/feedback_local_review_texts_conflict_markers.md.
# PERF NOTE: do NOT use `grep -rl '<<<<<<<' data/review-texts/` — it scans 38k+
# files and takes 22s cold. Use `git status` instead: git tracks merge conflicts
# (UU) and unmerged files already; no full-tree scan needed. 2026-05-17.
if { [ "$SESSION_EVENT" = "startup" ] || [ "$SESSION_EVENT" = "resume" ]; } && [ -n "$REPO_ROOT" ] && [ -d "$REPO_ROOT/data/review-texts/.git" ]; then
  # git status --short lists UU (both-modified/conflict) and AA (both-added) entries
  # which are the only states where conflict markers appear. Instant vs 22s grep.
  CONFLICT_COUNT=$(cd "$REPO_ROOT/data/review-texts" && git status --short 2>/dev/null | grep -cE '^(UU|AA|DD|AU|UA|DU|UD) ' || echo 0)
  if [ "${CONFLICT_COUNT:-0}" -gt 0 ]; then
    echo ""
    echo "🚨 LOCAL JSON CORRUPTION: $CONFLICT_COUNT review-text file(s) in data/review-texts"
    echo "   contain unresolved git conflict markers (<<<<<<< / >>>>>>>). These are"
    echo "   syntactically broken JSON and silently drop from every local rebuild."
    echo "   Likely from a past 'git stash pop' or rebase that wasn't fully resolved."
    echo "   The private repo is the authority — sync from it:"
    echo "     while IFS= read -r f; do"
    echo "       rel=\"\${f#./data/review-texts/}\""
    echo "       [ -f \"\$HOME/broadway-review-texts/\$rel\" ] && cp \"\$HOME/broadway-review-texts/\$rel\" \"\$f\""
    echo "     done < <(grep -rl '<<<<<<<' data/review-texts/)"
    echo "   See memory/feedback_local_review_texts_conflict_markers.md."
    echo ""
  fi
fi

# Stash accumulation guard. Added 2026-07-24 (task #427) after 44 stashes piled
# up on the Broadwayscore main repo over months — sessions run defensive
# `git stash -u -m "..."` to park pre-existing data-file drift before a
# merge/rebase, but nothing ever drains them. One stale autostash left
# unresolved conflict markers directly in data/audit/validation-baseline.json
# on main's working tree and silently blocked merge/checkout for every session
# until found by chance (see Broadwayscore commit 91be6c72fdd). Same bug family
# as the conflict-marker check above. Fires on startup/resume only; cheap
# (`git stash list` is local, no network).
if { [ "$SESSION_EVENT" = "startup" ] || [ "$SESSION_EVENT" = "resume" ]; } && [ -n "$CHECKOUT_GIT_DIR" ]; then
  STASH_COUNT=$(git -C "$REPO_ROOT" stash list 2>/dev/null | wc -l | tr -d ' ')
  if [ "${STASH_COUNT:-0}" -gt 10 ]; then
    echo ""
    echo "🔶 STASH BACKLOG: $STASH_COUNT stashes on $(basename "$REPO_ROOT") (threshold: 10)."
    echo "   Unclaimed stashes can silently reintroduce old conflict markers or drift"
    echo "   into the working tree and block merges (blocked a live merge 2026-07-24)."
    echo "   Inspect before dropping: git stash show -p stash@{N}"
    echo "   Data-file/audit/log churn is almost always safe to drop; anything touching"
    echo "   src/ or scripts/ — diff it against current main first (likely already merged)."
    echo ""
  fi
fi

# Board-gate hatch age check (BRO-5845). ~/.claude/BOARD_GATE_DISABLED is a
# meant-to-be-temporary off switch for every board gate on this machine; one
# created 2026-08-31 sat forgotten for 7 weeks, silently disabling the Linear
# Stop gate fleet-wide. Warn once it is older than 24h so a session removes it.
if [ "$SESSION_EVENT" = "startup" ] || [ "$SESSION_EVENT" = "resume" ]; then
  for _bg_hatch in "$HOME/.claude/BOARD_GATE_DISABLED"*; do
    [ -e "$_bg_hatch" ] || continue
    if [ -n "$(find "$_bg_hatch" -maxdepth 0 -mtime +0 2>/dev/null)" ]; then
      echo ""
      echo "🔶 BOARD GATE HATCH LEFT ON: $_bg_hatch is older than 24h — every board gate is off machine-wide."
      echo "   If no session is mid-commit using it, remove it: rm \"$_bg_hatch\" (one-off use: BOARD_GATE_DISABLED=1 <cmd>)."
      echo ""
    fi
  done
fi

# BRO-7631: on resume print what a container restart killed (waits to re-run, unfinished worktrees); RESTART_RECOVERY_DISABLED=true silences. Cloud only: Mac worktrees belong to other live sessions.
[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] && [ "$SESSION_EVENT" = "resume" ] && [ -n "$REPO_ROOT" ] && [ -f "$REPO_ROOT/scripts/lib/restart-recovery.js" ] && perl -e 'alarm shift; exec @ARGV' 10 node "$REPO_ROOT/scripts/lib/restart-recovery.js" resume "$REPO_ROOT" 2>/dev/null
# BRO-7918: on resume print the live Linear status of the BRO-N cards this session worked on, so the first answer is not stale memory; CARD_FRESHNESS_DISABLED=true silences
[ "$SESSION_EVENT" = "resume" ] && [ -n "$REPO_ROOT" ] && [ -f "$REPO_ROOT/scripts/lib/card-freshness.js" ] && echo "$SESSION_INPUT" | perl -e 'alarm shift; exec @ARGV' 10 node "$REPO_ROOT/scripts/lib/card-freshness.js" 2>/dev/null
# Disk-space check (BRO-2258). Added 2026-08-30 after the machine silently
# hit 100% disk (117Mi free of 460Gi) — nothing warned, and it silently broke
# both cmux runtime spawning (can't write workspace state, so tabs came up
# runtime=0/tty=nil) and headless job logging (bsc-runner reported "headless
# job starting" then wrote no log and took no lease — a dispatcher trusting
# that stdout line would have reported a phantom dispatch as successful). A
# whole shift went into diagnosing "cmux is broken" / "the launcher is
# broken" before ENOSPC was found by accident. Runs every fire (not just
# startup/resume) since free space can change mid-session and the check is
# cheap (one df call). Also prunes ~/Library/Logs/bsc-jobs, which nothing
# else does — unbounded growth at 1-2MB/job x ~40 jobs/day is itself a
# slow-motion repeat of this exact incident; the prune itself is cooldown-
# gated (pruneJobLogsIfDue, 1h atomic-mkdir claim under data/audit/ — NOT a
# plain file-mtime check, which isn't atomic across processes; see the lib's
# own header) so ~20 concurrent sessions firing this hook don't all redo the
# same readdir+stat+unlink work on every fire. Both node calls are guarded
# by `[ -f ... ]` existence checks and `2>/dev/null || true` so a missing
# file, missing node, or any runtime exception is swallowed, never fails
# closed. `df` itself is timeout-bounded inside disk-space-check.js so a
# stuck mount can't hang session-start indefinitely (ship-check finding).
# See scripts/lib/disk-space-check.js's header for the relationship to
# scripts/health-check.js's existing (looser, daily-digest) disk-space row.
if [ -n "$REPO_ROOT" ] && [ -f "$REPO_ROOT/scripts/lib/disk-space-check.js" ] && command -v node >/dev/null 2>&1; then
  DISK_MSG=$(node -e '
    const { runDiskSpaceCheck } = require(process.argv[1]);
    const r = runDiskSpaceCheck({});
    if (r.message) process.stdout.write(r.message);
  ' "$REPO_ROOT/scripts/lib/disk-space-check.js" 2>/dev/null || true)
  if [ -n "$DISK_MSG" ]; then
    echo ""
    echo "$DISK_MSG"
    echo ""
  fi
  if [ -f "$REPO_ROOT/scripts/lib/job-log-retention.js" ]; then
    node -e '
      const { pruneJobLogsIfDue } = require(process.argv[1]);
      const r = pruneJobLogsIfDue({}); try { const s = require(require("path").join(require("path").dirname(process.argv[1]), "scratchpad-retention.js")); const m = s.formatPruneResult(s.pruneScratchpadsIfDue({})); if (m) console.log(m); } catch (e) { console.log("🔶 SCRATCHPAD RETENTION: " + e.message); } // BRO-2572
      if (r && r.deleted.length > 0) {
        const mb = (r.bytesFreed / 1024 / 1024).toFixed(1);
        console.log(`🔶 JOB-LOG RETENTION: pruned ${r.deleted.length} log(s) older than 14 days from ${r.dir} (freed ~${mb}MB).`);
      }
      if (r && r.errors.length > 0) {
        console.log(`🔶 JOB-LOG RETENTION: ${r.errors.length} error(s) during prune (see ${r.dir} manually) — first: ${r.errors[0]}`);
      }
    ' "$REPO_ROOT/scripts/lib/job-log-retention.js" 2>/dev/null || true
  fi
fi

# GLOBAL INSTRUCTIONS for cloud sessions (BRO-4237, replaces the BRO-4234
# printed owner banner). Cloud sessions have no ~/.claude, so the owner's
# global rules (who they are, how to talk to them, what never to do) never
# reached them. Fetch them from the private thomaspryor/claude-config repo
# with the session's own GitHub token and install them as ~/.claude/CLAUDE.md
# + anti-slop-rules.md: Claude Code loads that natively for the session AND
# its subagents (proved by a fresh test session, 2026-09-28), while printed
# banner text reaches neither subagents nor anything past the output cap.
# Private (nothing committed to this public repo) and always current. Fails
# open; never touches a ~/.claude file without the GENERATED marker.
# Kill switch: CLOUD_GLOBAL_RULES_DISABLED=1.
# Cloud only: on the Mac ~/.claude/CLAUDE.md IS the original, so the CLAUDE_CODE_REMOTE test below must stay.
if [ "${CLAUDE_CODE_REMOTE:-}" = "true" ] && [ "${CLOUD_GLOBAL_RULES_DISABLED:-}" != "1" ] \
   && command -v node >/dev/null 2>&1; then
  GI_DIR="${CLAUDE_PROJECT_DIR:-$REPO_ROOT}"
  GI_OUT=""
  if [ -f "$GI_DIR/scripts/sync-global-instructions.js" ]; then
    GI_OUT=$(node "$GI_DIR/scripts/sync-global-instructions.js" install --home "$HOME" 2>&1 || true)
  fi
  # A malformed mac-only marker installs the rules unstripped (BRO-5072):
  # say so, or the cloud copy silently keeps every Mac-only block.
  case "$GI_OUT" in *WARNING*) echo "⚠️  $GI_OUT (fix the mac-only markers in thomaspryor/claude-config CLAUDE.md)"; echo "" ;; esac
  # Never fail silently (second opinion): without the file the session knows
  # nothing about the owner, so print a short fallback plus the reason.
  if ! grep -q 'GENERATED from thomaspryor/claude-config' "$HOME/.claude/CLAUDE.md" 2>/dev/null; then
    echo "⚠️  Owner's global instructions not installed (${GI_OUT:-installer missing}). Until fixed: the owner is not technical (plain English, no commands for them to run), never reviews or merges PRs (land your own work), and uses the iPhone app or a browser, not a terminal."
    echo ""
  fi
fi

# Same rules, two wordings: cloud lands with land/<name> and has its own close-out; the Mac has its own gates.
if [ "${CLAUDE_CODE_REMOTE:-}" = "true" ]; then
cat << 'EOF'
CRITICAL SESSION RULES (full text: CLAUDE.md, .claude/CLOUD.md):
1. LINEAR CARD FIRST, before any edit: `node scripts/linear-brain.js create "<title>" --self --notes "...## Acceptance criteria..."`. Dispatched onto an existing issue: `node scripts/linear-session.js claim --issue=BRO-N`. Never notion-brain.js.
2. VERIFY: run the command and show its output before claiming done. `node --check` is not a test.
3. ASYNC = WAIT: started is not done. Verify it succeeded; fix it if it failed.
4. FIX, DON'T REPORT: an owner-reported problem is fixed in this session; a board card is not a fix (BRO-8914). No lists for later, no handoffs.
5. Be brief. Lead with result and step. State work left and owner action. Say if either is none. Save long output, show head/tail. Use repo-sweeper for logs and sweeps.
6. LAND IT YOURSELF: commit alone, then `git push origin HEAD:refs/heads/land/<name>` (after /ship-check and its `--record`, else refused), then the Land run. No PRs.
7. NO OFFERS: act and report. DECISION NEEDED for owner calls (money, irreversible, real-person email, taste). Each visual choice needs an inline screenshot and direct page link.
Flow: implement → /did-it-work → /ship-check → /what-else → /wrap-up, each as a real skill call. Don't stop between skills unless the owner said stop or you hit a real blocker. For long sessions closing SAFE TO ARCHIVE, recap per /wrap-up.
EOF
else
cat << 'EOF'
CRITICAL SESSION RULES (CLAUDE.md has full text — these 6 are the most-violated):
1. LINEAR CARD FIRST, before any edit (Broadwayscore): `node scripts/linear-brain.js create "<title>" --self --notes "...## Acceptance criteria..."`. Dispatched onto an existing issue → `node scripts/linear-session.js claim --issue=BRO-N` instead. Notion is retired: never notion-brain.js create.
2. VERIFY: run the command + show output before claiming done. `node --check` is syntax only, not a test.
3. ASYNC = WAIT: deploys/CI started ≠ done. Verify it succeeded; fix if it failed.
4. FIX, DON'T REPORT: an owner-reported or discovered problem is fixed in this session; a board card is not a fix (BRO-8914).
5. KEEP GOING: do natural follow-ups (rebuild, deploy, fix adjacent). Don't offer handoffs to "a new session" — banned phrase list in CLAUDE.md §5.
6. Be brief. Lead with result and step. State work left and owner action. Say if either is none. Keep the evidence. Each visual choice needs an inline screenshot and direct page link.
Flow: implement → /did-it-work → /ship-check → /wrap-up. Don't stop between skills unless user said stop or you hit a real blocker. For long sessions closing SAFE TO ARCHIVE, recap per /wrap-up.
EOF
fi

# ── Self-heal: data-repo pre-commit guards (conflict markers / invalid JSON) ──
# Source of truth: <web repo>/scripts/data-repo-hooks/pre-commit. Installed into
# each local review-texts clone; a re-clone loses .git/hooks, this restores it.
# Origin: 2026-07-11 stash-pop markers committed into 35 files redded main CI.
HOOK_SRC="$HOME/Broadwayscore/scripts/data-repo-hooks/pre-commit"
if [ -f "$HOOK_SRC" ]; then
  for clone in "$HOME/Broadwayscore/data/review-texts" "$HOME/broadway-review-texts"; do
    if [ -d "$clone/.git" ] && ! cmp -s "$HOOK_SRC" "$clone/.git/hooks/pre-commit" 2>/dev/null; then
      cp "$HOOK_SRC" "$clone/.git/hooks/pre-commit" && chmod +x "$clone/.git/hooks/pre-commit"
    fi
  done
fi

exit 0
