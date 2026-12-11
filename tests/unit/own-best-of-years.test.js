// Every year the collections page links to as "our own Best of" must have a real page,
// and the Best of cutoff follows New York's calendar day, capped at Dec 31 (BRO-9170).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { bestOfCutoffIso, selectYearBestLists } = require('../../scripts/lib/year-top-ten');

test('OWN_BEST_OF_YEARS only names years with a best-of page', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../src/app/collections/[slug]/page.tsx'), 'utf8');
  const m = src.match(/const OWN_BEST_OF_YEARS = \[([^\]]*)\]/);
  assert.ok(m, 'OWN_BEST_OF_YEARS constant not found');
  const years = m[1].split(',').map(s => s.trim()).filter(Boolean);
  assert.ok(years.length > 0);
  for (const y of years) {
    assert.ok(fs.existsSync(path.join(__dirname, `../../src/app/best-of-${y}/page.tsx`)), `no page for best-of-${y}`);
  }
});

test('cutoff is the New York date, not the UTC date', () => {
  // 9pm EST on Dec 11 is already Dec 12 in UTC.
  assert.strictEqual(bestOfCutoffIso(new Date('2026-12-12T02:00:00Z'), 2026), '2026-12-11');
  assert.strictEqual(bestOfCutoffIso(new Date('2026-12-12T05:30:00Z'), 2026), '2026-12-12');
  // Summer (EDT, UTC-4): 11pm Jul 4 NY is Jul 5 UTC.
  assert.strictEqual(bestOfCutoffIso(new Date('2026-07-05T03:00:00Z'), 2026), '2026-07-04');
});

test('cutoff stops at Dec 31 of the list year', () => {
  assert.strictEqual(bestOfCutoffIso(new Date('2026-12-31T23:00:00Z'), 2026), '2026-12-31');
  assert.strictEqual(bestOfCutoffIso(new Date('2027-01-01T06:00:00Z'), 2026), '2026-12-31');
  assert.strictEqual(bestOfCutoffIso(new Date('2027-03-15T12:00:00Z'), 2026), '2026-12-31');
});

test('BestOfYear uses the shared cutoff helper', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../src/components/best-of/BestOfYear.tsx'), 'utf8');
  assert.match(src, /AS_OF_ISO = bestOfCutoffIso\(/);
});

test('a show opening tomorrow (NY) is not listed by an evening build', () => {
  const row = { id: 'a', category: 'broadway', type: 'musical', openingDate: '2026-12-12', criticScore: 95, reviewCount: 30, audienceScore: 95, audienceCount: 500 };
  const today = bestOfCutoffIso(new Date('2026-12-12T02:00:00Z'), 2026);
  const lists = selectYearBestLists([row], 2026, { category: 'broadway', today });
  assert.ok(Object.values(lists).every(l => !Array.isArray(l) || !l.some(r => r.id === 'a')));
});
