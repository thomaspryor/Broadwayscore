// BRO-9111: a per-show count rendered as "{n} reviews" / "{n} ratings" must say
// "1 review" / "1 rating" when n is 1. Guards the hero, buzz card, rush/value
// pages, compare and import screens against the "1 reviews" class of bug.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('../../src/', import.meta.url).pathname;
// Site-wide totals (thousands, never 1) are exempt.
const TOTAL_VARS = /\b(totalReviews|totalShows|successCount|criticMin|audienceMinRevie)/;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.tsx')) out.push(p);
  }
  return out;
}

test('per-item review/rating counts handle the singular', () => {
  const offenders = [];
  for (const file of walk(ROOT)) {
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      // JSX text: "{expr} reviews" / "{expr} audience reviews" / "{expr} ratings"
      const m = line.match(/\{([^{}]+)\}\s+(audience )?(reviews|ratings)\b/);
      if (!m || /=== 1/.test(line) || TOTAL_VARS.test(m[1]) || /^\s*(\/\/|\*)/.test(line)) return;
      if (/admin\//.test(file)) return; // internal dashboard
      if (/\/100 from/.test(line)) return; // score sentences: a score needs 3+ reviews (MIN_REVIEWS_FOR_SCORE*)
      offenders.push(`${file.replace(ROOT, 'src/')}:${i + 1}: ${line.trim().slice(0, 100)}`);
    });
  }
  assert.deepEqual(offenders, [], `say "1 review"/"1 rating" for a count of 1:\n${offenders.join('\n')}`);
});
