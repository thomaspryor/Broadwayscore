import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chooseRun as choose, inMarket, isSameRun, endedLongBefore, venueKey, latestPossibleDates, narrowByHints, openedBy } from '../../src/lib/run-choice.ts';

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

test('a popular regional staging does not outrank a major run for an undated row', () => {
  const pool = [diary('regional', 'us-regional', '2024-06-01', 80), run('broadway', '2022-04-08', '2023-01-08')];
  assert.equal(chooseRun(pool, { notAfter: '2024-09-27' }).id, 'broadway');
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

test('no date and no place in a history: real pages first, then the latest Broadway run', () => {
  const pool = [diary('d', 'west-end', '2020-01-01', 999), run('guys-1992', '1992-04-14', '1995-01-08'), ...GUYS];
  assert.equal(chooseRun(pool, {}).id, 'guys-2009');
});

test('a want-to-see row takes the run still ahead, then the one still open', () => {
  const pool = [run('old', '2009-03-01', '2009-06-14'), run('next', '2027-03-01', null)];
  assert.equal(chooseRun(pool, { planned: true }).id, 'next');
  assert.equal(chooseRun(pool, {}).id, 'old');
  assert.equal(chooseRun([run('old', '2009-03-01', '2009-06-14'), run('open', '2024-03-01', null)], { planned: true }).id, 'open');
  assert.equal(chooseRun(pool.slice(0, 1).concat(run('older', '1992-03-01', '1995-06-14')), { planned: true }).id, 'old');
});

test('a finished run with no closing date on file is not treated as still running', () => {
  const pool = [run('unknown-end', '2009-03-01', null, { closed: true }), diary('major', 'west-end', '2023-03-09', 2363)];
  assert.equal(chooseRun(pool, { dateSeen: '2024-05-01' }).id, 'major');
});

test('a printed year holds when the date falls after that run closed', () => {
  const pool = [run('2022', '2022-04-08', '2022-11-08'), run('2023', '2023-02-01', '2023-08-01')];
  assert.equal(chooseRun(pool, { dateSeen: '2023-02-10', market: 'broadway', year: 2022 }).id, '2022');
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
  assert.equal(sha, 'c10b1fb7bc55e8723a8427a386f4b8e104e22db49788f6e22f9e26a388358fe7',
    'run-choice.ts changed: copy it to the other repo (website src/lib, app lib) and update this hash in both tests');
});

test('a run with no recorded end cannot claim a visit more than a year after it opened (BRO-10189)', () => {
  const copy = { openingDate: '2024-02-01', diaryOnly: true };
  assert.ok(endedLongBefore(copy, '2025-09-20'));
  assert.ok(!endedLongBefore(copy, '2024-12-01'));
  assert.ok(!endedLongBefore({ openingDate: '2024-02-01' }, '2026-09-20'), 'an open run of ours is still running');
  assert.ok(!endedLongBefore({ ...copy, closed: false }, '2026-09-20'), 'a tour still out, listed only in the diary catalog');
  assert.ok(!endedLongBefore({ ...copy, closingDate: '2025-12-01' }, '2025-11-01'), 'a recorded end decides');
  assert.equal(venueKey('59E59 Theaters'), venueKey('59E59 Theater'));
});
