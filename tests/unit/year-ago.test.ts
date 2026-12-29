import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pickYearAgo, yearAgoLead } from '../../src/lib/stats/year-ago';

const row = (show_id: string, date_seen: string | null, rating = 4) => ({ show_id, date_seen, rating });
const ids = (r: ReturnType<typeof pickYearAgo>) => r && [r.years, r.entries.map(e => e.show_id)];

test('only the exact day in an earlier year matches', () => {
  assert.equal(pickYearAgo([row('a', '2025-12-28'), row('b', '2025-12-30'), row('c', null), row('d', '2026-12-29'), row('e', '2027-12-29')], '2026-12-29'), null);
  assert.deepEqual(ids(pickYearAgo([row('a', '2025-12-29')], '2026-12-29')), [1, ['a']]);
});

test('the nearest year wins, whatever the row order', () => {
  const rows = [row('old', '2019-12-29'), row('near', '2024-12-29'), row('older', '2010-12-29')];
  assert.deepEqual(ids(pickYearAgo(rows, '2026-12-29')), [2, ['near']]);
  assert.deepEqual(ids(pickYearAgo([...rows].reverse(), '2026-12-29')), [2, ['near']]);
});

test('two shows that day are both kept; the same show twice is one', () => {
  assert.deepEqual(ids(pickYearAgo([row('m', '2025-12-29'), row('e', '2025-12-29'), row('m', '2025-12-29')], '2026-12-29')), [1, ['m', 'e']]);
});

test('Feb 29 shows on Feb 28 in an ordinary year and on its own day in a leap year', () => {
  assert.deepEqual(ids(pickYearAgo([row('leap', '2024-02-29')], '2026-02-28')), [2, ['leap']]);
  assert.equal(pickYearAgo([row('leap', '2024-02-29')], '2028-02-28'), null);
  assert.deepEqual(ids(pickYearAgo([row('leap', '2024-02-29')], '2028-02-29')), [4, ['leap']]);
});

test('wording', () => {
  assert.equal(yearAgoLead(1), 'A year ago today');
  assert.equal(yearAgoLead(3), 'Three years ago today');
  assert.equal(yearAgoLead(27), '27 years ago today');
});

// The '@/lib/stats' index brings every Stats calculation with it. Imported by
// My Shows for one small line, it pushed the page over its size limit.
test('what My Shows loads first never imports the whole Stats library', () => {
  for (const file of ['src/app/my-shows/MyShowsClient.tsx', 'src/components/my-shows/YearAgoLine.tsx']) {
    const src = readFileSync(join(__dirname, '../..', file), 'utf8');
    assert.doesNotMatch(src, /^import (?!type).*from '@\/lib\/stats';/m, `${file}: import the one file it needs, e.g. '@/lib/stats/year-ago'`);
  }
});
