#!/usr/bin/env node
'use strict';
/**
 * Count reviews with no publishDate in data/reviews.json (BRO-70 backfill progress).
 *   node scripts/audit-undated-reviews.js --max=500
 * Exit 0 when undated <= max, 1 when above, 3 when data/reviews.json is missing.
 * Uses derived reviews.json (no review-texts needed), so it runs in any session.
 */
const fs = require('fs');
const path = require('path');

function countUndated(reviewsJson) {
  const list = Array.isArray(reviewsJson) ? reviewsJson : (reviewsJson && reviewsJson.reviews) || [];
  const undated = list.filter((r) => !r || !r.publishDate);
  return { total: list.length, undated: undated.length };
}

if (require.main === module) {
  const file = path.join(__dirname, '..', 'data', 'reviews.json');
  if (!fs.existsSync(file)) { console.error('data/reviews.json missing: run ./scripts/setup-local-data.sh --link-only'); process.exit(3); }
  const maxArg = process.argv.find((a) => a.startsWith('--max='));
  const max = maxArg ? Number(maxArg.slice(6)) : 0;
  if (!Number.isFinite(max)) { console.error('--max must be a number'); process.exit(3); }
  const { total, undated } = countUndated(JSON.parse(fs.readFileSync(file, 'utf8')));
  console.log(`undated reviews: ${undated} of ${total} (max allowed ${max})`);
  process.exit(undated <= max ? 0 : 1);
}
module.exports = { countUndated };
