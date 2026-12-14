#!/usr/bin/env bash
# BRO-9346: in a Claude project thread, a post_message that shows the owner an image or an Artifact needs a
# side-by-side against the live site at phone width (scripts/visual-compare.mjs) and an independent review after it.
# Logic in scripts/lib/thread-visual-show-gate.mjs (threads only, fails open). Kill switch THREAD_VISUAL_SHOW_GATE_DISABLED=1.
[ "${CLAUDE_CODE_ENTRYPOINT:-}" = remote_projects ] || exit 0
command -v node >/dev/null 2>&1 || exit 0
R="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd)" || exit 0
[ -f "$R/scripts/lib/thread-visual-show-gate.mjs" ] || exit 0
T=""; command -v timeout >/dev/null 2>&1 && T="timeout 15"
exec $T node "$R/scripts/lib/thread-visual-show-gate.mjs"
