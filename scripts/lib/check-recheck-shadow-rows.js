#!/usr/bin/env node
'use strict';
// BRO-8803 VERIFY: exit 0 only when data/audit/autonomous-recheck-ledger.jsonl holds >= 7 nights of
// valid recheck-level-shadow rows (event, runId, cardId, level, verdict), so the L2/L3 review can start.
const fs = require('fs');
const path = require('path');
const { summarizeShadowRows, parseLines } = require('./recheck-shadow-rows');

const file = process.env.RECHECK_LEDGER_PATH || path.join(__dirname, '..', '..', 'data', 'audit', 'autonomous-recheck-ledger.jsonl');
if (!fs.existsSync(file)) { console.error(`check-recheck-shadow-rows: no ledger at ${file}`); process.exit(2); }
const s = summarizeShadowRows(parseLines(fs.readFileSync(file, 'utf8')));
console.log(`recheck-level-shadow: ${s.nights} night(s) (need ${s.minNights}), ${s.invalid} invalid row(s)`);
for (const [n, c] of Object.entries(s.rowsPerNight)) console.log(`  ${n}: ${c} rows`);
process.exit(s.ok ? 0 : 1);
