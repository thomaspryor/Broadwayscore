#!/usr/bin/env bash
# BRO-9032: SessionEnd hook. Push whatever the owner-voice spool holds to the private repo now. Always exit 0.
R="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd)"
[ -f "$R/scripts/owner-voice-sink.js" ] && timeout 50 node "$R/scripts/owner-voice-sink.js" >/dev/null 2>&1
exit 0
