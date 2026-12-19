# Multi-repo cloud sessions (BRO-5008, BRO-5221)

Moved from `.claude/CLOUD.md` (BRO-7994, byte cap).

Several repos attached, or a misspelled `create_session` source_url, start the session in `/home/user`: `--add-dir` loads commands, never hooks. The setup-script line (below) runs `scripts/install-home-claude-config.js`, which wires every hook into `/home/user/.claude` and links `commands/`, `skills/`, `agents/`; startup repairs drift. Check with its `--check`.

If that reports DRIFT, or `--check` does not exist (no checkout), no repo hooks fire: follow the hook rules by hand (no `POST /broadcasts/{id}/send`, no MCP writes to `main`, review before landing, close the card). Stall Stop gates load via the app repo `stall-stop-bootstrap.sh`; a `BRO-7194:` message means they did not.

`--adopt-hookless-settings` preserves unmarked, hookless settings, including permissions and `autoMode`, across install and uninstall.

## Claude Projects threads (BRO-9168)

A project thread (`CLAUDE_CODE_ENTRYPOINT=remote_projects`, `HOME=/root`) reads no project settings, so `/home/user/.claude/settings.json` never fires there. The same installer run also merges the guard hooks listed in `THREAD_HOOKS` (`scripts/install-home-claude-config.js`) into `/root/.claude/settings.json`, each gated on that entrypoint so ordinary sessions do not run them twice. Off in threads by owner decision (2026-12-11): `block-prompting-remote-tools.sh` (threads may use `send_later`). The Stop chain is ON in threads since BRO-9346 (owner, Dec 14 2026): the setup script's Stop hook (`stall-stop-bootstrap.sh`) runs `verify-edits.sh`, which in a thread runs every gate and reads the thread's closing through `scripts/lib/thread-stop-input.mjs` (`set_thread_resolved` counts as SAFE TO ARCHIVE, a decision card as ACTION NEEDED FROM YOU; kill `THREAD_FULL_STOP_DISABLED=1`). `worktree-enforce.sh` (BRO-9346) refuses a `post_message`/`edit_message` that shows an image or Artifact without a `scripts/visual-compare.mjs` side-by-side against the live site at phone width and an independent review after it. A new PreToolUse/PostToolUse hook must be added to `THREAD_HOOKS` or `THREAD_OFF` (test-enforced).

Rollback: remove only the thread hooks with `node -e "require('./scripts/install-home-claude-config.js').syncThreadHooks('/home/user',{remove:true})"` (run the new code, before reverting it; the old installer does not know them). The setup script's writers run in sequence (installer, stall-hook python, background installer), so the merge needs no lock; a changed-underneath file is skipped with a warning, never overwritten.
