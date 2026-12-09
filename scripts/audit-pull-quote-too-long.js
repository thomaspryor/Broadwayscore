#!/usr/bin/env node
/**
 * audit-pull-quote-too-long.js (BRO-8678): count review-text files whose LLM pull quote was rejected
 * as too-long and that now ship NO llmPullQuote (so the live quote is a fallback line).
 *
 * Exit 0 when the count is <= --max (default 5), 1 when above, 3 when data/review-texts is not
 * readable here (private repo; a token-free recheck must report "cannot verify", never a pass).
 */
'use strict';
const fs = require('fs');
const path = require('path');

function countTooLongWithoutQuote(root) {
  let n = 0;
  const files = [];
  for (const d of fs.readdirSync(root)) {
    let list;
    try { list = fs.readdirSync(path.join(root, d)); } catch { continue; }
    for (const f of list) {
      if (!f.endsWith('.json')) continue;
      try {
        const r = JSON.parse(fs.readFileSync(path.join(root, d, f), 'utf8'));
        if (r.llmPullQuoteRejectReason === 'too-long' && !r.llmPullQuote) { n++; files.push(`${d}/${f}`); }
      } catch { /* unreadable file: not counted */ }
    }
  }
  return { n, files };
}

if (require.main === module) {
  const maxArg = process.argv.find((a) => a.startsWith('--max='));
  const max = maxArg ? Number(maxArg.slice(6)) : 5;
  if (!Number.isFinite(max)) { console.error('--max must be a number'); process.exit(3); }
  const root = path.join(__dirname, '..', 'data', 'review-texts');
  if (!fs.existsSync(root)) { console.error('data/review-texts is not available here (private repo): cannot verify.'); process.exit(3); }
  const { n, files } = countTooLongWithoutQuote(root);
  console.log(`${n} review file(s) with llmPullQuoteRejectReason=too-long and no llmPullQuote (max ${max})`);
  if (n > max) { for (const f of files.slice(0, 30)) console.log('  ' + f); process.exit(1); }
  process.exit(0);
}
module.exports = { countTooLongWithoutQuote };
