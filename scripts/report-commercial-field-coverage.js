#!/usr/bin/env node
'use strict';
/** Daily per-show commercial coverage (BRO-9017). Writes data/audit/commercial-field-coverage.json for the money email. */
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const path = require('path');
const { buildCoverage, summarize } = require('./lib/commercial-field-coverage');
const root = path.join(__dirname, '..');
const rd = (n) => JSON.parse(fs.readFileSync(path.join(root, 'data', n), 'utf8'));
const shows = rd('shows.json').shows;
const c = rd('commercial.json');
const rows = buildCoverage(shows, c.shows || c);
const sum = summarize(rows);
const out = path.join(root, 'data', 'audit', 'commercial-field-coverage.json');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify({ generatedAt: new Date().toISOString(), summary: sum, rows }, null, 2) + '\n');
console.log(`[commercial-field-coverage] ${sum.shows} running/recent show(s), ${sum.withGaps} with gaps, ${sum.staleGaps} gap(s) older than 30 days`);
for (const s of sum.stale.slice(0, 15)) console.log(`  ${s.id}: ${s.gaps.join(', ')} (record ${s.ageDays == null ? 'never updated' : s.ageDays + 'd old'})`);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Commercial coverage\n${sum.shows} shows, ${sum.staleGaps} with gaps older than 30 days\n`);
