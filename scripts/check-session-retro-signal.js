#!/usr/bin/env node
/**
 * Read-only recurring-friction check from data/audit/session-retro.jsonl.
 * Usage: node scripts/check-session-retro-signal.js --signal-hex=<UTF-8 hex> [--days=7]
 * Exit 0: signal in fewer than two sessions; 1: still recurring; 2: insufficient evidence or invalid arguments.
 */
'use strict';
require('./lib/cli-help.js').exitOnHelp(module);
if (require.main === module) process.exitCode = require('./lib/ledger-proof-checks.js').retroMain();
