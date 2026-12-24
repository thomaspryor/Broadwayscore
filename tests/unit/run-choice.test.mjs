import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chooseRun as choose, inMarket, isSameRun, latestPossibleDates, narrowByHints, openedBy } from '../../src/lib/run-choice.ts';

const chooseRun = (pool, hints, today = '2026-12-24') => choose(pool, hints, today);

// BRO-9879: rows from a real Show Score import that landed on the wrong production.
const run = (id, openingDate, closingDate, extra = {}) => ({ id, category: 'broadway', openingDate, closingDate, ...extra });
const diary = (id, category, openingDate, ratingsCount = 1) => ({ id, category, openingDate, closingDate: null, diaryOnly: true, ratingsCount });

const GUYS = [
  run('guys-2009', '2009-03-01', '2009-06-14'),
  run('guys-1992', '1992-04-14', '1995-01-08'),
  run('guys-savoy-2016', '2016-01-06', '2016-03-12', { category: 'west-end' }),
  diary('guys-phoenix', 'west-end', null),
  diary('guys-school', 'us-regional', '2024-05-01', 2),
  diary('guys-bridge-2023', 'west-end', '2023-03-09', 2363),
];

test('an undated row uses its place in the history, not catalog order', () => {
  assert.equal(chooseRun(GUYS, { notAfter: '2024-09-27' }).id, 'guys-bridge-2023');
});

test('a row seen before a run began never lands on that run', () => {
  const pool = [run('2026', '2026-04-09', '2026-08-09'), run('2012', '2012-03-15', '2012-06-02'), run('2022', '2022-10-09', '2023-01-15')];
  assert.equal(chooseRun(pool, { notAfter: '2024-09-27' }).id, '2022');
  assert.equal(chooseRun([run('unopened', '2099-02-19', '2099-04-03'), run('old', '2023-06-14', null)], {}, '2026-12-24').id, 'old');
});

test('a preview-period date picks the run in previews over an earlier tryout', () => {
  const chess = [diary('chess-dc-2023', 'us-regional', '2023-06-01', 80), run('chess-2025', '2025-11-16', '2026-06-21'), run('chess-1988', '1988-04-28', '1988-06-25')];
  assert.equal(chooseRun(chess, { dateSeen: '2025-10-29' }).id, 'chess-2025');
});

test('the printed market decides between runs open on the same day', () => {
  const mincemeat = [run('west-end', '2023-05-09', null, { category: 'west-end' }), run('broadway', '2025-03-20', null)];
  assert.equal(chooseRun(mincemeat, { dateSeen: '2025-03-07', market: 'broadway' }).id, 'broadway');
  assert.equal(chooseRun(mincemeat, { dateSeen: '2025-04-07', market: 'west-end' }).id, 'west-end');
});

test('a date that fits a run outranks the printed market', () => {
  const pool = [run('2022', '2022-04-08', '2023-01-08'), run('return', '2025-10-08', '2026-01-03', { category: 'tour' })];
  assert.equal(chooseRun(pool, { dateSeen: '2025-10-16', market: 'broadway' }).id, 'return');
});

test('the printed year narrows revivals', () => {
  const pool = [run('2026', '2026-04-09', null), run('2022', '2022-10-09', '2023-01-15')];
  assert.deepEqual(narrowByHints(pool, { market: 'broadway', year: 2022 }).map(c => c.id), ['2022']);
});

test('a printed year matches a run that is still open', () => {
  const pool = [diary('regional-staging', 'broadway', '2024-05-01'), run('wicked', '2003-10-30', null)];
  assert.ok(narrowByHints(pool, { year: 2024 }).some(c => c.id === 'wicked'));
});

test('no date and no place in a history keeps catalog order, real pages first', () => {
  assert.equal(chooseRun([diary('d', 'west-end', '2020-01-01', 999), ...GUYS], {}, '2026-12-24').id, 'guys-2009');
});

test('hints that match nothing are ignored', () => {
  assert.equal(narrowByHints(GUYS, { market: 'tour', year: 1950 }).length, GUYS.length);
  assert.ok(inMarket({ category: 'off-west-end' }, 'west-end') && inMarket({}, 'broadway'));
  assert.ok(openedBy({ openingDate: null }, '2024-01-01'));
});

test('latestPossibleDates carries the last date down a newest-first list only', () => {
  const rows = ['2025-05-01', null, '2025-04-01', '2025-03-01', null, null].map(date => ({ date }));
  assert.deepEqual(latestPossibleDates(rows), [null, '2025-05-01', null, null, '2025-03-01', '2025-03-01']);
  const oldestFirst = ['2025-01-01', '2025-02-01', '2025-03-01', null].map(date => ({ date }));
  assert.deepEqual(latestPossibleDates(oldestFirst), [null, null, null, null]);
});

test('isSameRun: one building under two spellings, but not an earlier staging there', () => {
  const page = { venue: 'Bridge Theatre', openingDate: '2023-03-14', closingDate: '2025-01-04' };
  assert.ok(isSameRun(page, { venue: 'The Bridge Theatre', openingDate: '2023-03-09' }));
  assert.ok(isSameRun(page, { venue: 'The Bridge Theatre' }));
  assert.ok(!isSameRun(page, { venue: 'The Bridge Theatre', openingDate: '2019-03-09' }));
  assert.ok(!isSameRun(page, { venue: 'Savoy Theatre', openingDate: '2023-03-09' }));
});

// The website and the app each keep a copy. A copy that drifts gives two answers for one import.
test('this copy matches the one in the other repo', () => {
  const sha = createHash('sha256').update(readFileSync(new URL('../../src/lib/run-choice.ts', import.meta.url))).digest('hex');
  assert.equal(sha, '3b82f70cd319b409e784fcc26e4593dcd1678c7dec299bd5b11f35d43f1b6edb',
    'run-choice.ts changed: copy it to the other repo (website src/lib, app lib) and update this hash in both tests');
});
