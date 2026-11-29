// BRO-8259: settleRunDates must hold a season row whose own production page prints the same run in a
// different year (a past production the season-page LLM re-dated), and keep its old behaviour otherwise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const S = require('./city-season.js');

const row = (start, end) => ({ title: 'Life & Times of Michael K', theatre: 'ArtsEmerson', start, end, source: 'theatre-season-page' });

test('page prints the same run two years earlier: held (Michael K, ArtsEmerson "Past Event")', () => {
  const text = 'Past Event Jan 31—Feb 09, 2025 Life & Times of Michael K Get Tickets ... Dates Jan 31, 2025 - Feb 09, 2025';
  const r = row('2027-01-31', '2027-02-09');
  const range = S.runRangeFromShowPage(text, { year: 2027 });
  assert.equal(range.first, '2025-01-31');
  assert.equal(range.end, '2025-02-09');
  const out = S.settleRunDates(r, range, 'https://artsemerson.org/events/life-times-of-michael-k/');
  assert.match(out.held, /in 2025/);
  assert.equal(out.row.start, '2027-01-31');
});

test('page prints this run in the same year: page dates win, nothing held', () => {
  const text = 'GRIM Extended! Oct 27 – Dec 13, 2026';
  const r = { ...row('2026-11-27', '2026-12-13'), title: 'GRIM' };
  const range = S.runRangeFromShowPage(text, { year: 2026 });
  const out = S.settleRunDates(r, range, 'https://lajollaplayhouse.org/show/grim/');
  assert.equal(out.held, null);
  assert.equal(out.row.end, '2026-12-13');
  assert.equal(out.row.source, 'theatre-show-page');
});

test('sidebar for another show (different days, same year): range dropped, row kept as is', () => {
  const r = { ...row('2027-01-06', '2027-01-31'), title: 'Vineland Place' };
  const range = { first: '2027-12-16', end: '2027-12-27', opening: '2027-12-16', snippet: 'Dec 16 - 27' };
  const out = S.settleRunDates(r, range, 'https://northcoastrep.org/production/vineland-place/');
  assert.equal(out.held, null);
  assert.equal(out.row.start, '2027-01-06');
  assert.equal(out.row.source, 'theatre-season-page');
});

test('a different run of the same title in another year (different days) is not held', () => {
  const r = row('2027-03-04', '2027-03-28');
  const range = { first: '2025-01-31', end: '2025-02-09', opening: '2025-01-31', snippet: 'Jan 31 - Feb 9, 2025' };
  const out = S.settleRunDates(r, range, 'https://example.org/x');
  assert.equal(out.held, null);
});

test('annual show: page lists last year first AND this year: not held, this year is kept', () => {
  const text = 'A Christmas Carol. Last season: Dec 1 – Dec 24, 2025. This season: Dec 2 – Dec 24, 2026';
  const r = { ...row('2026-12-02', '2026-12-24'), title: 'A Christmas Carol' };
  const range = S.runRangeFromShowPage(text, { year: 2026 });
  assert.equal(range.first, '2025-12-01');
  assert.deepEqual(range.runs.map((x) => x.first), ['2025-12-01', '2026-12-02']);
  const out = S.settleRunDates(r, range, 'https://example.org/carol');
  assert.equal(out.held, null);
  assert.equal(out.row.start, '2026-12-02');
});

test('run wrapping the new year, printed a year earlier: held', () => {
  const r = row('2026-12-20', '2027-01-10');
  const range = S.runRangeFromShowPage('Past Event Dec 20, 2025 – Jan 10, 2026', { year: 2026 });
  assert.equal(range.end, '2026-01-10');
  assert.match(S.settleRunDates(r, range, 'https://example.org/x').held, /in 2026/);
});

// BRO-8486 (BRO-8455 item 3): a holiday show with no real image, or a theatre-wide banner shared by several productions,
// is added without art. It is never dropped (the Grinch, Scrooge, Fargo, A Christmas Story were lost that way).
test('planArt keeps every candidate: no image and shared banner are added without art, never dropped', () => {
  const cands = [
    { row: { title: 'Dr. Seuss How the Grinch Stole Christmas' }, art: null, hash: null },
    { row: { title: 'Scrooge' }, art: Buffer.from('banner'), hash: 'h1' },
    { row: { title: 'A Christmas Story' }, art: Buffer.from('banner'), hash: 'h1' },
    { row: { title: 'Fargo North of Normal' }, art: Buffer.from('own'), hash: 'h2' },
  ];
  const plan = S.planArt(cands);
  assert.equal(plan.length, cands.length);
  assert.ok(plan.every((p) => p.keep === true));
  assert.deepEqual(plan.map((p) => p.withArt), [false, false, false, true]);
  assert.match(plan[0].note, /no real image/);
  assert.match(plan[1].note, /shared/);
  assert.equal(plan[3].note, null);
});

test('city-season-sync.js routes every candidate through planArt and has no art-based drop', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../city-season-sync.js', import.meta.url), 'utf8');
  assert.match(src, /S\.planArt\(cands\)/);
  assert.doesNotMatch(src, /!\s*(c\.)?art\b[^;]{0,200}\bcontinue\b/, 'no art-based drop of a production');
});

// BRO-8493: the month corroboration is local to the title, not page-wide.
const pageRow = (title, start, end) => [{ title, start, end, type: 'play' }];
const pageOpts = (pageText) => ({ theatre: { name: 'Test Rep', city: 'Boston' }, pageText, pageUrl: 'https://x.org/s', today: '2026-11-29' });

test('month only in a footer, far from the title: row dropped (hallucinated date)', () => {
  const text = 'Our Season. Hamlet is coming soon to the main stage. ' + 'Subscribe for updates and news. '.repeat(40) + 'Box office closed Dec 25.';
  assert.deepEqual(S.fromPageRows(pageRow('Hamlet', '2026-12-05', '2027-01-10'), pageOpts(text)), []);
});

test('month printed beside the title (before or after): row kept', () => {
  assert.equal(S.fromPageRows(pageRow('Hamlet', '2026-12-05', '2027-01-10'), pageOpts('Now playing: Hamlet Dec 5 - Jan 10 at Test Rep. ' + 'x '.repeat(300))).length, 1);
  assert.equal(S.fromPageRows(pageRow('Hamlet', '2026-12-05', '2027-01-10'), pageOpts('x '.repeat(100) + 'Dec 5 to Jan 10. Hamlet by Shakespeare.')).length, 1);
});

test('the title appears twice and only the second occurrence has the month: kept', () => {
  const text = 'Hamlet. ' + 'filler '.repeat(150) + 'Hamlet Dec 5 - Jan 10.';
  assert.equal(S.fromPageRows(pageRow('Hamlet', '2026-12-05', '2027-01-10'), pageOpts(text)).length, 1);
});

test('a short title does not borrow a date from a longer word that contains it', () => {
  const text = 'We advocate for the arts. Cats and dogs welcome. ' + 'filler '.repeat(20) + 'Wicked Dec 5 - Jan 10.';
  assert.deepEqual(S.fromPageRows(pageRow('Cat', '2026-12-05', '2027-01-10'), pageOpts(text)), []);
});
