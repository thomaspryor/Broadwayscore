#!/usr/bin/env bash
# BRO-9032: UserPromptSubmit / SessionEnd hook. Capture real owner messages to a private spool; never block a prompt.
# EXIT 0 ON EVERY PATH: exit 2 from a UserPromptSubmit hook blocks the owner's message.
# Usage: owner-voice-capture.sh [flush]   (flush = SessionEnd: push the spool now, not only when 10 min are due)
R="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd)"
[ -f "$R/scripts/owner-voice-capture.js" ] || exit 0
if [ "$1" = "flush" ]; then
  timeout 50 node "$R/scripts/owner-voice-sink.js" >/dev/null 2>&1 || true
else
  timeout 8 node "$R/scripts/owner-voice-capture.js" 2>/dev/null || true
fi
exit 0
