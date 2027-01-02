#!/bin/bash
# build-deps-file: scripts/lib/core-data-clone-guard.sh, scripts/lib/clone-failure.sh, scripts/lib/mirror-dir.sh, scripts/lib/merge-keyed-jsonl.js
# Setup local data files from private repos
# Run this after cloning the public repo to get the data files needed for local dev.
#
# Prerequisites:
#   - GitHub CLI (gh) authenticated with access to thomaspryor private repos
#   OR
#   - REVIEW_TEXTS_TOKEN environment variable set (PAT with repo scope)
#
# Usage:
#   ./scripts/setup-local-data.sh           # Setup core data only
#   ./scripts/setup-local-data.sh --all     # Setup core data + review texts
#   ./scripts/setup-local-data.sh --link-only  # Worktree: link data from the
#       existing ~/broadway-scorecard-data clone and the main checkout. No
#       network, no fetch, no `reset --hard` (other sessions may have
#       uncommitted edits in that clone through these symlinks). BRO-4241.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
# shellcheck source=lib/core-data-clone-guard.sh
source "$SCRIPT_DIR/lib/core-data-clone-guard.sh"
# shellcheck source=lib/clone-failure.sh
source "$SCRIPT_DIR/lib/clone-failure.sh"
# shellcheck source=lib/mirror-dir.sh
source "$SCRIPT_DIR/lib/mirror-dir.sh"
DATA_DIR="$PROJECT_DIR/data"
LINK_ONLY=0
[ "${1:-}" = "--link-only" ] && LINK_ONLY=1

echo "=== Broadway Scorecard Local Data Setup ==="
echo ""

# Register the `ours` merge driver used by .gitattributes for bot-churned audit
# state files (deploy-watermark.json, needs-human-review.json,
# opening-night-completeness-state.json) and src/config/feature-flags.ts.
# Without this, `merge=ours` silently no-ops and human `git merge` to main
# conflicts on files the crons rewrite hundreds of times/day. The `true`
# command always exits 0, keeping the current side; the next cron regenerates.
# Scoped --global so all worktrees/clones on this machine inherit it.
git config --global merge.ours.driver true 2>/dev/null \
  && echo "git: registered merge.ours.driver (audit-state conflict auto-resolution)"
# BRO-7631: merge=keyed-jsonl (claude-session-cost.jsonl). Resolved at run time from the repo being merged.
git config --global merge.keyed-jsonl.driver 'node "$(git rev-parse --show-toplevel)/scripts/lib/merge-keyed-jsonl.js" %O %A %B %P' 2>/dev/null \
  && echo "git: registered merge.keyed-jsonl.driver (session-cost ledger row merge)"
# BRO-10071: main moves every few minutes, so at push time the remote rarely advertises a commit this clone has.
# git then assumes GitHub lacks the recent history and re-packs it: 1,456 MB instead of 2 MB, 10-20 GB of memory,
# and the 8 GB job cap killed three finished Mac jobs mid-push on 2026-12-27. This makes git ask first.
git config --global push.negotiate true 2>/dev/null \
  && echo "git: enabled push.negotiate (a push sends only what the remote lacks)"


# Determine auth method (token takes priority if explicitly set).
# Accept GH_TOKEN too: Anthropic's cloud docs recommend setting GH_TOKEN so the
# gh CLI works in a cloud session, so honoring it here means ONE token env var
# enables both gh and this private-repo clone — no separate REVIEW_TEXTS_TOKEN needed.
TOKEN="${REVIEW_TEXTS_TOKEN:-${GH_TOKEN:-}}"
if [ "$LINK_ONLY" = 1 ]; then
  echo "Link-only mode: no clone (the core-data clone is fast-forwarded when clean, BRO-8670)."
  AUTH_METHOD="none"
elif [ -n "$TOKEN" ]; then
  echo "Using token (REVIEW_TEXTS_TOKEN/GH_TOKEN) for authentication..."
  AUTH_METHOD="token"
elif [ "${CLAUDE_CODE_REMOTE:-}" = "true" ]; then
  # BRO-7890: checked BEFORE gh. Cloud has a gh binary, but `gh repo clone` goes through GraphQL and 403s there.
  # Cloud Claude Code session: no token. Cloud sessions route ALL git
  # operations through Anthropic's GitHub proxy, which authenticates with the
  # connected account's credential for ANY repo that account can see — including
  # this private core-data repo. So a plain, tokenless clone works here even
  # though it would fail locally. GIT_TERMINAL_PROMPT=0 makes it fail fast rather
  # than hang if the proxy doesn't inject auth (e.g. account lacks repo access).
  # See .claude/CLOUD.md. If this path fails, the caller falls back to a stub.
  echo "Cloud session detected — cloning via GitHub proxy (no token needed)..."
  AUTH_METHOD="proxy"
elif command -v gh &>/dev/null; then
  echo "Using GitHub CLI for authentication..."
  AUTH_METHOD="gh"
else
  echo "ERROR: No authentication method available."
  echo ""
  echo "Option 1: Install and authenticate GitHub CLI"
  echo "  brew install gh && gh auth login"
  echo ""
  echo "Option 2: Set REVIEW_TEXTS_TOKEN environment variable"
  echo "  export REVIEW_TEXTS_TOKEN=ghp_your_token_here"
  exit 1
fi

# Setup core data files
echo ""
echo "--- Core Data (from broadway-scorecard-data) ---"

# Clone the private core-data repo to a STABLE local path so we can symlink
# data/shows.json and data/reviews.json to it. The symlinks mean local edits
# write directly to the private repo — avoiding the dual-repo sync gotcha
# where CI's "Checkout core data" step silently overwrites public-repo edits.
# See memory/feedback_dual_repo_data_files.md for full context.
CORE_DATA_DIR="$HOME/broadway-scorecard-data"

if [ "$LINK_ONLY" = 1 ]; then
  # BRO-10054: a multi-repo cloud session attaches the data repo NEXT TO the main checkout
  # (/home/user/broadway-scorecard-data) while HOME is /root, so link-only failed, land-local-check
  # could not run (exit 3) and two broken landings went out unchecked. Use the attached clone.
  if [ ! -e "$CORE_DATA_DIR" ] && [ ! -L "$CORE_DATA_DIR" ]; then
    LO_MAIN="$(git -C "$PROJECT_DIR" worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p')"
    LO_SIBLING="$(dirname "${LO_MAIN:-$PROJECT_DIR}")/broadway-scorecard-data"
    if [ -d "$LO_SIBLING/.git" ]; then
      ln -s "$LO_SIBLING" "$CORE_DATA_DIR" && echo "Core data: using the attached clone at $LO_SIBLING."
    fi
  fi
  if [ ! -d "$CORE_DATA_DIR" ]; then
    echo "ERROR: --link-only needs an existing $CORE_DATA_DIR (run this script once without flags first)."
    exit 1
  fi
  # BRO-8670: link-only used to serve whatever the clone held, so a verifier saw a landed data
  # fix as unapplied (clone 1.5h behind origin). Fast-forward a CLEAN clone; never reset or touch
  # one with local work. A fetch failure (offline) is not fatal, but a clone left behind origin
  # prints a loud STALE line so nobody trusts the data silently. LINK_ONLY_NO_FETCH=1 skips the fetch.
  if [ -d "$CORE_DATA_DIR/.git" ]; then
    LO_FETCHED=0
    if [ "${LINK_ONLY_NO_FETCH:-0}" != 1 ]; then
      LO_TIMEOUT=""
      LO_DEPTH=""
      [ "$(git -C "$CORE_DATA_DIR" rev-parse --is-shallow-repository 2>/dev/null)" = true ] && LO_DEPTH="--depth 1"
      command -v timeout >/dev/null 2>&1 && LO_TIMEOUT="timeout 60"
      command -v gtimeout >/dev/null 2>&1 && [ -z "$LO_TIMEOUT" ] && LO_TIMEOUT="gtimeout 60"
      # Fetch always (it never touches the working tree) so the STALE check below is current;
      # only the fast-forward is gated on the clone being clean.
      # BRO-8694: token URL first when set (tokenless origin), then origin; see core_data_fetch_srcs.
      LO_FETCH_OK=1
      while IFS= read -r LO_SRC; do
        # unbounded-fetch-ok: the separate core-data clone, never a workflow checkout; LO_DEPTH adds --depth 1 when that clone is shallow, and the 60s timeout bounds the rest
        (cd "$CORE_DATA_DIR" && GIT_TERMINAL_PROMPT=0 $LO_TIMEOUT git fetch ${LO_DEPTH} "$LO_SRC" +main:refs/remotes/origin/main >/dev/null 2>&1) && { LO_FETCH_OK=0; break; }
      done < <(core_data_fetch_srcs "$CORE_DATA_DIR")
      if [ "$LO_FETCH_OK" = 0 ]; then
        LO_FETCHED=1
        if ! core_clone_local_work "$CORE_DATA_DIR" >/dev/null; then
          # A depth-1 clone (cloud) cannot prove ancestry, so ff-only fails there; the guard above says
          # the clone has no local work or unpushed commits, so a hard reset to origin/main loses nothing.
          (cd "$CORE_DATA_DIR" && { git merge --ff-only origin/main >/dev/null 2>&1 \
            || { [ -n "$LO_DEPTH" ] && git reset -q --hard origin/main >/dev/null 2>&1; }; }) || true
        fi
      else
        echo "WARN: could not reach origin to check the core-data clone for staleness; its data may be behind landed fixes."
      fi
    fi
    LO_HEAD="$(git -C "$CORE_DATA_DIR" rev-parse HEAD 2>/dev/null || true)"
    LO_REMOTE="$(git -C "$CORE_DATA_DIR" rev-parse origin/main 2>/dev/null || true)"
    if { [ "$LO_FETCHED" = 1 ] || [ "${LINK_ONLY_NO_FETCH:-0}" = 1 ]; } && [ -n "$LO_HEAD" ] && [ -n "$LO_REMOTE" ] && [ "$LO_HEAD" != "$LO_REMOTE" ] \
       && ! git -C "$CORE_DATA_DIR" merge-base --is-ancestor "$LO_REMOTE" "$LO_HEAD" 2>/dev/null; then
      LO_WHY="not fast-forwardable (local work, a diverged history, or a shallow boundary)"
      # BRO-10517: a shallow clone cannot prove divergence, so only a full one is called diverged.
      [ "$(git -C "$CORE_DATA_DIR" rev-parse --is-shallow-repository 2>/dev/null)" = true ] \
        || git -C "$CORE_DATA_DIR" merge-base --is-ancestor "$LO_HEAD" "$LO_REMOTE" 2>/dev/null || LO_WHY="diverged from origin/main"
      echo "STALE: core-data clone $CORE_DATA_DIR is at ${LO_HEAD:0:7} but origin/main is ${LO_REMOTE:0:7} ($LO_WHY); data below may not include landed fixes."
    fi
  fi
elif [ -n "${REVIEW_TEXTS_SOURCE:-}" ] && [ -d "$CORE_DATA_DIR/.git" ]; then
  # BRO-5008: review-texts-from-attached-clone mode. The caller (cloud bootstrap)
  # already refreshed core data only when that clone was clean; never fetch or
  # reset it here, and never let a failed fetch stop the review-texts copy.
  echo "Keeping the existing core-data clone at $CORE_DATA_DIR (REVIEW_TEXTS_SOURCE mode)."
elif [ -d "$CORE_DATA_DIR/.git" ] && LOCAL_WORK="$(core_clone_local_work "$CORE_DATA_DIR")"; then
  # BRO-3337: this clone is shared by every session; a reset here destroyed
  # other sessions' uncommitted edits and unpushed commits. Keep it as is.
  echo "WARNING: not updating $CORE_DATA_DIR: $LOCAL_WORK."
  echo "  Another session may own that work. Linking the clone as it stands;"
  echo "  push or discard the work there, then re-run to refresh."
elif [ -d "$CORE_DATA_DIR/.git" ]; then
  echo "Updating existing core-data clone at $CORE_DATA_DIR..."
  # Retry with backoff: this clone is shared across parallel local sessions, so
  # a `git fetch`/`reset --hard` can transiently fail on lock contention
  # (index.lock from a concurrent session) rather than a real divergence.
  # Capture stderr instead of swallowing it so a genuine failure is diagnosable.
  # Backoff kept short (1s+2s=3s total) because callers like check-data-health.js
  # run this whole script under a 60s execSync timeout — a long retry sleep would
  # eat that budget and get killed before ever printing the diagnostic below.
  UPDATE_OK=0
  UPDATE_ERR=""
  for attempt in 1 2 3; do
    # BRO-8694: token URL first when set (tokenless origin), then origin; see core_data_fetch_srcs.
    while IFS= read -r FETCH_SRC; do
      if UPDATE_ERR="$(cd "$CORE_DATA_DIR" && { GIT_TERMINAL_PROMPT=0 git fetch "$FETCH_SRC" +main:refs/remotes/origin/main --depth 1 && git reset --hard origin/main; } 2>&1)"; then  # depth1-fetch-ok: separate core-data clone, reset to origin/main
        UPDATE_OK=1
        break
      fi
    done < <(core_data_fetch_srcs "$CORE_DATA_DIR")
    [ "$UPDATE_OK" = 1 ] && break
    if [ "$attempt" -lt 3 ]; then
      echo "  Attempt $attempt failed, retrying in ${attempt}s..."
      sleep "$attempt"
    fi
  done
  if [ "$UPDATE_OK" -ne 1 ]; then
    echo "ERROR: Failed to update existing $CORE_DATA_DIR after 3 attempts:"
    UPDATE_ERR="$(printf '%s' "$UPDATE_ERR" | sed -E 's#(https?://)[^/@[:space:]]*@#\1***@#g')"
    echo "    ${UPDATE_ERR//$'\n'/$'\n    '}"
    echo "Delete it and re-run if this isn't transient lock contention."
    exit 1
  fi
else
  echo "Cloning broadway-scorecard-data to $CORE_DATA_DIR..."
  if [ "$AUTH_METHOD" = "gh" ]; then
    if ! run_clone "Failed to clone broadway-scorecard-data" "Check your access permissions." gh repo clone thomaspryor/broadway-scorecard-data "$CORE_DATA_DIR" -- --depth 1; then
      exit 1
    fi
  elif [ "$AUTH_METHOD" = "proxy" ]; then
    # Tokenless clone through the cloud GitHub proxy (see auth-method selection above).
    # Do NOT disable the credential helper here: this branch only runs in a cloud
    # session (CLAUDE_CODE_REMOTE=true), where the GitHub proxy authenticates git
    # THROUGH a credential helper. `-c credential.helper=` would kill that and force
    # a stub. GIT_TERMINAL_PROMPT=0 still prevents an interactive hang if there's no
    # helper. (The osxkeychain-hang concern only applies locally, and this branch
    # never runs locally.)
    if ! GIT_TERMINAL_PROMPT=0 run_clone "Proxy clone of broadway-scorecard-data failed" "The connected GitHub account may lack access to the private repo. Set REVIEW_TEXTS_TOKEN as a fallback." git clone --depth 1 "https://github.com/thomaspryor/broadway-scorecard-data.git" "$CORE_DATA_DIR"; then
      exit 1
    fi
  else
    if ! run_clone "Failed to clone broadway-scorecard-data" "Check your access permissions." git clone --depth 1 "https://x-access-token:${TOKEN}@github.com/thomaspryor/broadway-scorecard-data.git" "$CORE_DATA_DIR"; then
      exit 1
    fi
  fi
fi

# Files that should be symlinks (so local edits write through to private repo).
# diary-shows.json added 2026-07-14 (Notion 39d637c5, import self-heal loop) --
# scripts/resolve-unmatched-imports.js and scripts/refresh-mezzanine-catalog.js
# need to test against the real file locally, same as shows.json/reviews.json.
# retired-show-ids.json + deleted-shows.json added 2026-09-28 (2026 data audit,
# S0-T2): scripts/lib/retired-show-ids.js retireId() appends to both from a
# local session, and a retirement that lands in a plain data/ copy (gitignored,
# never pushed) would leave the deleted row free to come back -- the registry
# only works when the write reaches the core-data clone, like shows.json.
# critic-slug-aliases.json added 2026-09-28 (2026 data audit, S5-T9): the
# retired-critic-slug → canonical map is hand-edited from a local session, and
# an edit that lands in a plain data/ copy never reaches prebuild in CI -- the
# redirect only exists once the entry is in the core-data clone.
SYMLINK_FILES=(shows.json reviews.json commercial.json diary-shows.json retired-show-ids.json deleted-shows.json critic-slug-aliases.json)

# Files that should be regular copies (read-only for most purposes)
COPY_FILES=(audience-buzz.json audience-reviews-lbo.json awards.json critic-consensus.json critic-registry.json grosses.json grosses-history.json mezzanine-productions-raw.json opening-night-sent.json season-payback-history.json)

# BRO-5217: a cloud session gets plain COPIES of SYMLINK_FILES instead. The
# clone lives outside the session's working directory, so every Bash command
# that touched a data/*.json link stopped on a permission prompt nobody answers
# (workers sat 2+ hours, 2026-10-12). Cloud never pushes the clone (data changes
# go through data/pending-fixes plans, .claude/CLOUD.md), so a write-through link
# only ever dirtied it; a copy is disposable and cloud-bootstrap-data.sh
# re-copies it at each session start (data/.core-data-sha marks the clone commit
# copied). Always overwrite, never the .pre-symlink-backup move below: that would
# park private data under a name git does not ignore. Kill switch:
# BSC_CLOUD_DATA_SYMLINK=1 restores the links.
CLOUD_COPY=0
if [ "${CLAUDE_CODE_REMOTE:-}" = "true" ] && [ "${BSC_CLOUD_DATA_SYMLINK:-}" != "1" ]; then
  CLOUD_COPY=1
fi
# Kill switch on a converted checkout: the marker says the regular files are
# disposable cloud copies, so drop them and link instead of keeping them.
UNDO_CLOUD_COPY=0
if [ "$CLOUD_COPY" != 1 ] && [ -f "$DATA_DIR/.core-data-sha" ]; then
  UNDO_CLOUD_COPY=1
  rm -f "$DATA_DIR/.core-data-sha"
fi

SYMLINK_COUNT=0
CLOUD_COPY_COUNT=0
for f in "${SYMLINK_FILES[@]}"; do
  src="$CORE_DATA_DIR/$f"
  dst="$DATA_DIR/$f"
  if [ ! -f "$src" ]; then
    echo "  WARN: $f missing in core-data repo, skipping"
    continue
  fi
  if [ "$CLOUD_COPY" = 1 ]; then
    # Temp name is dot-prefixed and gitignored; mv replaces a link itself, not its target.
    tmp="$DATA_DIR/.$f.cloudcopy.$$"
    if cp "$src" "$tmp" && mv -f "$tmp" "$dst"; then
      CLOUD_COPY_COUNT=$((CLOUD_COPY_COUNT + 1))
    else
      rm -f "$tmp"
      echo "  WARN: could not copy $f from $CORE_DATA_DIR"
    fi
    continue
  fi
  if [ "$UNDO_CLOUD_COPY" = 1 ] && [ -f "$dst" ] && [ ! -L "$dst" ]; then
    rm -f "$dst"
  fi
  # --link-only never replaces a real file: a checkout that already has data
  # keeps it (ship-check: it rewrote the tracked *.pre-symlink-backup file).
  if [ "$LINK_ONLY" = 1 ] && { [ -L "$dst" ] || [ -f "$dst" ]; }; then
    echo "  Kept existing $f"
    continue
  fi
  # If there's a regular file at the destination, back it up first (don't trash tracked data).
  if [ -f "$dst" ] && [ ! -L "$dst" ]; then
    mv "$dst" "${dst}.pre-symlink-backup"
    echo "  Backed up existing $f → ${f}.pre-symlink-backup"
  elif [ -L "$dst" ]; then
    rm "$dst"
  fi
  ln -s "$src" "$dst"
  SYMLINK_COUNT=$((SYMLINK_COUNT + 1))
  echo "  Linked $f → $src"
done

COPY_COUNT=0
for f in "${COPY_FILES[@]}"; do
  src="$CORE_DATA_DIR/$f"
  [ -f "$src" ] || continue
  [ "$LINK_ONLY" = 1 ] && [ "$CLOUD_COPY" != 1 ] && [ -e "$DATA_DIR/$f" ] && continue
  # BRO-5261: a file this repo tracks (audience-reviews-lbo.json, awards.json)
  # keeps its committed copy. Overwriting it left every session's checkout dirty,
  # and 9b495d640 swept 782 lines of it into an unrelated fix.
  git -C "$PROJECT_DIR" ls-files --error-unmatch "data/$f" >/dev/null 2>&1 && continue
  cp -f "$src" "$DATA_DIR/"
  COPY_COUNT=$((COPY_COUNT + 1))
done
if [ "$CLOUD_COPY" = 1 ]; then
  git -C "$CORE_DATA_DIR" rev-parse HEAD > "$DATA_DIR/.core-data-sha" 2>/dev/null || echo unknown > "$DATA_DIR/.core-data-sha"
  echo "Core data: $CLOUD_COPY_COUNT copied as cloud copies (BRO-5217), $COPY_COUNT copied to data/"
else
  echo "Core data: $SYMLINK_COUNT symlinked, $COPY_COUNT copied to data/"
fi

# Generated files that live only in the main checkout's data/ (cast pipeline
# output, not in the core-data repo). tsc fails in a fresh worktree without
# them (data-actors.ts, data-tony-nominees.ts import them directly).
GENERATED_FILES=(cast-manifest.json actor-slugs.json)
MAIN_REPO="$(git worktree list --porcelain 2>/dev/null | head -1 | sed 's/^worktree //')"
GEN_COUNT=0
for f in "${GENERATED_FILES[@]}"; do
  src="$MAIN_REPO/data/$f"
  dst="$DATA_DIR/$f"
  if [ ! -f "$dst" ] && [ -f "$src" ] && [ "$src" != "$dst" ]; then
    cp "$src" "$dst"
    GEN_COUNT=$((GEN_COUNT + 1))
  fi
done
[ "$GEN_COUNT" -gt 0 ] && echo "Generated files: $GEN_COUNT copied from main checkout"
# BRO-7110 follow-up: a cloud main checkout never has them either, so the copy
# above finds nothing and land-local-check refuses every fresh worktree. Build
# any that are missing, unreadable (a killed or disk-full write) or an empty
# stub (cloud-stub-data.js) from the tracked data/cast/ (seconds, no network).
generator_for() {
  case "$1" in
    cast-manifest.json) echo build-cast-manifest.js ;;
    actor-slugs.json) echo build-actor-slugs-manifest.js ;;
  esac
}
manifest_ok() {
  node -e 'const e=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).entries;process.exit(e&&Object.keys(e).length?0:1)' "$1" 2>/dev/null
}
for f in "${GENERATED_FILES[@]}"; do
  gen="$(generator_for "$f")"
  [ -n "$gen" ] || continue
  manifest_ok "$DATA_DIR/$f" && continue
  if (cd "$PROJECT_DIR" && node "scripts/$gen" >/dev/null 2>&1) && manifest_ok "$DATA_DIR/$f"; then
    echo "Generated files: built $f from data/cast/"
  else
    rm -f "$DATA_DIR/$f"
    echo "WARN: could not build data/$f (run: node scripts/$gen)"
  fi
done

# Env files (gitignored — symlinks can't be committed; needed for
# `npm run build` in a fresh worktree: .env has API tokens, .env.local has
# NEXT_PUBLIC_SANITY_* — blog pages fail to build without them). Symlinked,
# not copied, so worktrees stay fresh when keys rotate in the main checkout.
ENV_COUNT=0
for f in .env .env.local; do
  src="$MAIN_REPO/$f"
  dst="$PROJECT_DIR/$f"
  if [ ! -e "$dst" ] && [ -f "$src" ] && [ "$src" != "$dst" ]; then
    ln -s "$src" "$dst"
    ENV_COUNT=$((ENV_COUNT + 1))
  fi
done
[ "$ENV_COUNT" -gt 0 ] && echo "Env files: $ENV_COUNT symlinked from main checkout"

# Review texts (gitignored as a whole, so a directory link is safe): a new
# worktree has none, which makes every review-texts script and test fail for
# reasons unrelated to the change (BRO-4241).
# --link-only only: with --all the copy below would write THROUGH the link into
# the main checkout's review texts.
if [ "$LINK_ONLY" = 1 ] && [ ! -e "$DATA_DIR/review-texts" ] && [ -d "$MAIN_REPO/data/review-texts" ] && [ "$MAIN_REPO/data" != "$DATA_DIR" ]; then
  ln -s "$MAIN_REPO/data/review-texts" "$DATA_DIR/review-texts"
  echo "Review texts: linked from main checkout"
fi

# Verify key files
if [ ! -f "$DATA_DIR/shows.json" ] || [ ! -f "$DATA_DIR/reviews.json" ]; then
  echo "WARNING: shows.json or reviews.json missing after copy!"
fi

# Optional: setup review texts
# BRO-5938: with a real clone at ~/broadway-review-texts (the owner's Mac), link
# data/review-texts to it instead of copying, so local writes land in a checkout
# that can commit them. Cloud and CI keep the copy. REVIEW_TEXTS_COPY=1 forces it.
RT_LINKED=0
if [ "${1:-}" = "--all" ]; then
  # shellcheck source=lib/link-review-texts-clone.sh
  . "$SCRIPT_DIR/lib/link-review-texts-clone.sh" || { echo "FATAL: cannot load lib/link-review-texts-clone.sh" >&2; exit 1; }
  link_review_texts_clone "$DATA_DIR" "$HOME/broadway-review-texts"
  case $? in
    0) RT_LINKED=1 ;;
    2) echo "FATAL: linking data/review-texts to ~/broadway-review-texts failed." >&2; exit 1 ;;
  esac
fi
if [ "${1:-}" = "--all" ] && [ "$RT_LINKED" = 0 ]; then
  echo ""
  echo "--- Review Texts (from broadway-review-texts) ---"
  echo "This may take a few minutes (~234 MB)..."

  # Throwaway clone dir (rsync'd into $DATA_DIR below). Previously referenced but
  # never assigned — under `set -u` that aborted --all with an unbound-variable error.
  TEMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TEMP_DIR"' EXIT

  mkdir -p "$DATA_DIR/review-texts"

  # BRO-5253: a partial (blobless) attached clone cannot be cloned locally (missing
  # blobs), so it falls through to the network clone below.
  # shellcheck source=lib/is-partial-clone.sh
  . "$SCRIPT_DIR/lib/is-partial-clone.sh" || { echo "FATAL: cannot load lib/is-partial-clone.sh" >&2; exit 1; }
  if [ -n "${REVIEW_TEXTS_SOURCE:-}" ] && [ -d "$REVIEW_TEXTS_SOURCE/.git" ] && ! is_partial_clone "$REVIEW_TEXTS_SOURCE"; then
    # BRO-5008: a cloud session with broadway-review-texts attached already has a
    # fresh clone next to this repo. Clone it locally (hardlinked objects, no
    # network, no token) and check out its origin/main, so a working branch or
    # uncommitted edits in that clone never leak into data/.
    # shellcheck source=lib/clone-review-texts-source.sh
    . "$SCRIPT_DIR/lib/clone-review-texts-source.sh" || { echo "FATAL: cannot load lib/clone-review-texts-source.sh" >&2; exit 1; }
    if ! clone_review_texts_source "$REVIEW_TEXTS_SOURCE" "$TEMP_DIR/review-texts" >/dev/null; then
      exit 1
    fi
  elif [ "$AUTH_METHOD" = "gh" ]; then
    if ! run_clone "Failed to clone broadway-review-texts" "Check your access permissions." gh repo clone thomaspryor/broadway-review-texts "$TEMP_DIR/review-texts" -- --depth 1; then
      exit 1
    fi
  elif [ "$AUTH_METHOD" = "proxy" ]; then
    if ! GIT_TERMINAL_PROMPT=0 run_clone "Proxy clone of broadway-review-texts failed" "The connected GitHub account may lack access to the private repo. Set REVIEW_TEXTS_TOKEN as a fallback." git clone --depth 1 "https://github.com/thomaspryor/broadway-review-texts.git" "$TEMP_DIR/review-texts"; then
      exit 1
    fi
  else
    if ! run_clone "Failed to clone broadway-review-texts" "Check your access permissions." git clone --depth 1 "https://x-access-token:${TOKEN}@github.com/thomaspryor/broadway-review-texts.git" "$TEMP_DIR/review-texts"; then
      exit 1
    fi
  fi

  # rsync isn't installed in every environment this script runs in (cloud
  # sessions built from a minimal image) — `rsync: command not found` failed
  # silently here (no `set -e`, the follow-on `find`/echo still ran against
  # whatever was already in $DATA_DIR/review-texts from a prior, possibly
  # stale copy), so `--all` looked like it worked while actually copying
  # nothing (2026-09-02 incident: an opening-night show's review-texts stayed
  # at an 11-show snapshot from a much earlier run). `cp -a` is POSIX-ish and
  # present on every image `git`/`node` already require; strip `.git` and
  # peel off `aggregator-archive` into its own destination first (rsync's
  # `--exclude` behavior) rather than excluding on copy.
  # The copy has no .git, so record which commit it is (BRO-5892): the resolver
  # (scripts/lib/review-texts-dir.js) accepts this marker as a checkout, and
  # cloud-doctor.js compares it with the clone to tell a stale copy.
  git -C "$TEMP_DIR/review-texts" rev-parse HEAD > "$TEMP_DIR/review-texts/.review-texts-sha" 2>/dev/null || echo unknown > "$TEMP_DIR/review-texts/.review-texts-sha"
  rm -rf "$TEMP_DIR/review-texts/.git"

  # BRO-9363: delete files absent from the clone only on a cloud/CI checkout. On
  # any other machine data/aggregator-archive, or a shared dir data/review-texts
  # links to, may hold unpushed local writes (see lib/link-review-texts-clone.sh).
  MIRROR_PRUNE=0
  if [ "${CLAUDE_CODE_REMOTE:-}" = "true" ] || [ "${CI:-}" = "true" ]; then MIRROR_PRUNE=1; fi
  # Validate the clone BEFORE touching either destination: a broken clone must
  # not replace the archive and then fail on review-texts.
  RT_JSON=$(find "$TEMP_DIR/review-texts" -path "$TEMP_DIR/review-texts/aggregator-archive" -prune -o -type f -name '*.json' -print | wc -l | tr -d ' ')
  if [ "$RT_JSON" -lt 1000 ]; then
    echo "FATAL: review-texts clone has only $RT_JSON files matching *.json (need 1000) — data/ left untouched." >&2
    exit 1
  fi

  # Copy aggregator-archive to its own directory (peeled off before the main
  # copy below so it doesn't also land under data/review-texts/)
  if [ -d "$TEMP_DIR/review-texts/aggregator-archive" ]; then
    # BRO-9363: mirror, not overlay — files deleted upstream are removed here too.
    # mirror_dir checks every step (this script runs without -e) and leaves the
    # old copy in place when the clone is empty or a copy fails.
    if [ "$MIRROR_PRUNE" = 1 ]; then
      mirror_dir "$TEMP_DIR/review-texts/aggregator-archive" "$DATA_DIR/aggregator-archive" 1 aggregator-archive || exit 1
    else
      overlay_dir "$TEMP_DIR/review-texts/aggregator-archive" "$DATA_DIR/aggregator-archive" aggregator-archive || exit 1
    fi
    AA_COUNT=$(find "$DATA_DIR/aggregator-archive/" -type f | wc -l | tr -d ' ')
    echo "Aggregator archive: $AA_COUNT files copied to data/aggregator-archive/"
    # Only after a VERIFIED copy — deleting the source on a failed copy loses it.
    rm -rf "$TEMP_DIR/review-texts/aggregator-archive"
  fi

  # Copy review text directories.
  # MIRROR, not overlay (2026-09-29): overlaying with cp -a kept every file
  # origin had since deleted or renamed (outlet renames, tombstones), so the
  # local copy drifted 1,396 commits of deletions behind and corpus tests
  # (timeout-london-attribution) failed on files that no longer exist. Build
  # the fresh copy beside the old one, then swap (scripts/lib/mirror-dir.sh).
  if review_texts_link_is_checkout "$DATA_DIR"; then
    echo "FATAL: data/review-texts links to a git checkout; copying into it would overwrite that clone's working tree." >&2
    echo "       Run with ~/broadway-review-texts present to keep the link, or remove the link first." >&2
    exit 1
  elif [ -L "$DATA_DIR/review-texts" ] && [ "$MIRROR_PRUNE" = 0 ]; then
    overlay_dir "$TEMP_DIR/review-texts" "$DATA_DIR/review-texts" review-texts || exit 1
  elif ! mirror_dir "$TEMP_DIR/review-texts" "$DATA_DIR/review-texts" 1000 review-texts '*.json'; then
    # BRO-9363: a plain copy, or a symlinked one on cloud/CI, is mirrored: files
    # absent from the clone are deleted. A broken clone leaves the old copy.
    exit 1
  fi
  RT_COUNT=$(find "$DATA_DIR/review-texts/" -name "*.json" -type f | wc -l | tr -d ' ')
  echo "Review texts: $RT_COUNT files copied to data/review-texts/"
fi

echo ""
echo "=== Setup complete ==="
echo "Run 'npm run dev' to start the development server."
