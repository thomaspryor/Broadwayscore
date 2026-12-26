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

// A review the site already excludes (wrong production, wrong show, roundup, invalid tier) ships no quote at all,
// so it is not a fallback-line problem and the extractor never touches it (BRO-8678: 7 such files kept the count at 7).
// `excludedBy(record, showId, filePath)` returns a truthy reason when the file is out of the live site.
function countTooLongWithoutQuote(root, { excludedBy = null } = {}) {
  let n = 0;
  const files = [];
  for (const d of fs.readdirSync(root)) {
    let list;
    try { list = fs.readdirSync(path.join(root, d)); } catch { continue; }
    for (const f of list) {
      if (!f.endsWith('.json')) continue;
      try {
        const r = JSON.parse(fs.readFileSync(path.join(root, d, f), 'utf8'));
        if (r.llmPullQuoteRejectReason === 'too-long' && !r.llmPullQuote) {
          if (excludedBy && excludedBy(r, d, `${d}/${f}`)) continue;
          n++; files.push(`${d}/${f}`);
        }
      } catch { /* unreadable file: not counted */ }
    }
  }
  return { n, files };
}

/** Wires review-guards.explainExclusion against core shows.json; null when either is unavailable (then nothing is skipped). */
function liveSiteExclusion(shows = null) {
  try {
    const raw = shows || JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'shows.json'), 'utf8'));
    const byId = Object.fromEntries((Array.isArray(raw) ? raw : (raw.shows || [])).map((x) => [x.id, x]));
    const { explainExclusion, explainShowLevelExclusion } = require('./lib/review-guards');
    return (r, showId, filePath) => explainShowLevelExclusion(byId[showId] || null) || explainExclusion(r, byId[showId] || null, filePath);
  } catch (e) {
    console.error(`WARN: live-site exclusion unavailable (${e.message}); counting excluded files too.`);
    return null;
  }
}

if (require.main === module) {
  const maxArg = process.argv.find((a) => a.startsWith('--max='));
  const max = maxArg ? Number(maxArg.slice(6)) : 5;
  if (!Number.isFinite(max)) { console.error('--max must be a number'); process.exit(3); }
  const root = path.join(__dirname, '..', 'data', 'review-texts');
  if (!fs.existsSync(root)) { console.error('data/review-texts is not available here (private repo): cannot verify.'); process.exit(3); }
  const { n, files } = countTooLongWithoutQuote(root, { excludedBy: liveSiteExclusion() });
  console.log(`${n} live review file(s) with llmPullQuoteRejectReason=too-long and no llmPullQuote (max ${max})`);
  if (n > max) { for (const f of files.slice(0, 30)) console.log('  ' + f); process.exit(1); }
  process.exit(0);
}
module.exports = { countTooLongWithoutQuote, liveSiteExclusion };
