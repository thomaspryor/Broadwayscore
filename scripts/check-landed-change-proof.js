#!/usr/bin/env node
/**
 * Read-only landed-change proof from data/audit/landed-change-proof.jsonl.
 * Usage: node scripts/check-landed-change-proof.js --sha=<sha,sha,...>
 * Exit 0: all latest verdicts proven/deployed/waiting; 1: unproven or missing; 2: unreadable evidence or invalid arguments.
 */
'use strict';
require('./lib/cli-help.js').exitOnHelp(module);
if (require.main === module) process.exitCode = require('./lib/ledger-proof-checks.js').landedMain();
