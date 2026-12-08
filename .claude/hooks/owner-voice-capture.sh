#!/usr/bin/env bash
# BRO-9032: UserPromptSubmit hook. Capture real owner messages to a private spool; never block a prompt.
# EXIT 0 ON EVERY PATH: exit 2 from a UserPromptSubmit hook blocks the owner's message.
R="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd)"
[ -f "$R/scripts/owner-voice-capture.js" ] && timeout 8 node "$R/scripts/owner-voice-capture.js" 2>/dev/null
exit 0
