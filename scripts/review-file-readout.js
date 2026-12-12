#!/usr/bin/env node
'use strict';
// Read-only: print scoring state of named review files, never review text.
//   node scripts/cloud-run-script.js --review-texts scripts/review-file-readout.js --file=<show>/<file>.json[,...]
const fs = require('fs');
const path = require('path');
const arg = process.argv.slice(2).find((a) => a.startsWith('--file='));
if (!arg) { console.error('--file=<show>/<file>.json[,...] is required'); process.exit(1); }
const root = process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '..', 'data', 'review-texts');
for (const spec of arg.slice(7).split(',')) {
  const p = path.join(root, spec);
  if (!fs.existsSync(p)) { console.log(`${spec} MISSING`); continue; }
  const d = JSON.parse(fs.readFileSync(p, 'utf8'));
  const s = d.llmScore || {};
  console.log(`${spec} score=${s.score} label=${s.label || s.verdict || ''} conf=${s.confidence || ''} scoredAt=${s.scoredAt || d.llmScoredAt || ''} needsRescore=${d.needsRescore} reason=${d.rescoreReason || ''} retryAfter=${d.fetchRetryAfter ? 'yes' : 'no'}`);
}
