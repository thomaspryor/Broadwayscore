// RULE21 BRO-8717: reject a season reader's invented year before minting an id,
// including listings with no production link for the later detail-page check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const S = require('../../scripts/lib/city-season.js');
const title = 'Life & Times of Michael K';
const candidate = { title, start: '2027-01-31', end: '2027-02-09', url: null };
const read = (pageText, row = candidate) => S.fromPageRows([row], {
  theatre: { name: 'ArtsEmerson', city: 'Boston' },
  pageText, pageUrl: 'https://artsemerson.org/whats-on/', today: '2026-12-03',
});

test('explicit past season cannot mint a future id without a detail link (Michael K)', () => {
  // The venue page and BRO-8259 fix plan record this 2025 run; the reader gave it 2027.
  for (const dates of ['Jan 31-Feb 09, 2025', 'Jan 31, 2025 - Feb 09, 2025']) {
    assert.deepEqual(read(`${title} Past Event ${dates}`), []);
  }
});

test('a printed run crossing New Year cannot be advanced to the next season', () => {
  assert.deepEqual(read(`${title} Dec 20, 2025 - Jan 10, 2026`, {
    ...candidate, start: '2026-12-20', end: '2027-01-10',
  }), []);
});

test('explicit matching years and dates with no printed year still mint correctly', () => {
  for (const dates of ['Jan 31-Feb 09, 2027', 'Jan 31-Feb 09']) {
    const [row] = read(`${title} ${dates}`);
    assert.ok(row);
    assert.equal(S.showId(row, new Set()), 'life-and-times-of-michael-k-regional-2027');
  }
});

test('an annual production with both past and current runs keeps the current run', () => {
  const rows = read(`${title} Last season: Jan 31-Feb 09, 2025. This season: Jan 31-Feb 09, 2027.`);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].start, candidate.start);
});

test('unrelated old dates and footer years do not reject a current production', () => {
  for (const suffix of [
    'Founded 2025. Copyright 2026.',
    'Another Show Mar 2-Apr 4, 2025.',
    `${' '.repeat(450)}Another Show Jan 31-Feb 09, 2025.`,
  ]) {
    assert.equal(read(`${title} Jan 31-Feb 09. ${suffix}`).length, 1, suffix);
  }
});

test('a date elsewhere on the page cannot corroborate a title with no nearby dates', () => {
  assert.deepEqual(read(`${title}${' '.repeat(450)}Another Show Jan 31-Feb 09, 2027`), []);
});

test('a neighboring production cannot supply or overrule the target year', () => {
  assert.deepEqual(read(`${title} Past Event Jan 31-Feb 09, 2025. Another Show Jan 31-Feb 09, 2027.`), []);
  assert.deepEqual(read(`Jan 31-Feb 09, 2025 ${title}. Another Show Jan 20-Feb 10, 2027.`), []);
  assert.equal(read(`${title} Jan 31-Feb 09. Another Show Jan 31-Feb 09, 2025.`).length, 1);
});

test('an explicitly dated run retains its opening-night evidence', () => {
  assert.deepEqual(read(`${title} Jan 24-Feb 09, 2025. Opening night Jan 31.`), []);
});

test('the preceding production cannot supply or overrule the target year', () => {
  assert.equal(read(`Another Show Jan 31-Feb 09, 2025. ${title} Jan 31-Feb 09.`).length, 1);
  assert.deepEqual(read(`Another Show Jan 20-Feb 10, 2027. ${title} Past Event Jan 31-Feb 09, 2025.`), []);
});
