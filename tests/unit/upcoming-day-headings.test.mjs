/**
 * BRO-9579: day and month headings on the upcoming lists, and the follow
 * strip's promise. Calls the real rule (src/lib/upcoming-day-headings.js).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { upcomingHeading, headingKeysContiguous, calendarDay, NEAR_DAYS } = require('../../src/lib/upcoming-day-headings.js');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

const TODAY = '2026-12-18';

test('today and tomorrow are named, the next two weeks get a day each', () => {
  assert.deepEqual(upcomingHeading('2026-12-18', TODAY), { key: '2026-12-18', label: 'Today · Friday, Dec 18', near: true });
  assert.deepEqual(upcomingHeading('2026-12-19', TODAY), { key: '2026-12-19', label: 'Tomorrow · Saturday, Dec 19', near: true });
  assert.deepEqual(upcomingHeading('2026-12-22', TODAY), { key: '2026-12-22', label: 'Tuesday, Dec 22', near: true });
  // Day 14 is still a day heading, across the year boundary.
  assert.equal(NEAR_DAYS, 14);
  assert.deepEqual(upcomingHeading('2027-01-01', TODAY), { key: '2027-01-01', label: 'Friday, Jan 1', near: true });
});

test('past two weeks the heading is the month; only the rest of the current month says "Later in"', () => {
  assert.deepEqual(upcomingHeading('2027-01-02', TODAY), { key: '2027-01', label: 'January 2027', near: false });
  assert.deepEqual(upcomingHeading('2027-01-21', TODAY), { key: '2027-01', label: 'January 2027', near: false });
  assert.deepEqual(upcomingHeading('2027-02-10', TODAY), { key: '2027-02', label: 'February 2027', near: false });
  assert.deepEqual(upcomingHeading('2026-12-30', '2026-12-01'), { key: '2026-12', label: 'Later in December', near: false });
  assert.equal(upcomingHeading('2027-01-13', '2026-12-01').label, 'January 2027');
});

test('a time part is ignored and the label never depends on the machine time zone', () => {
  assert.equal(upcomingHeading('2026-12-19T00:00:00.000Z', TODAY).label, 'Tomorrow · Saturday, Dec 19');
  const before = process.env.TZ;
  for (const tz of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
    process.env.TZ = tz;
    assert.equal(upcomingHeading('2026-12-19', TODAY).label, 'Tomorrow · Saturday, Dec 19', tz);
  }
  if (before === undefined) delete process.env.TZ; else process.env.TZ = before;
});

test('no date, a bad date and a date already past', () => {
  for (const bad of [undefined, null, '', 'TBA', '2027-02-31']) {
    assert.deepEqual(upcomingHeading(bad, TODAY), { key: 'tba', label: 'Opening date to be announced', near: false });
  }
  // A late status flip: the plain day, never "Today" or "Tomorrow".
  assert.deepEqual(upcomingHeading('2026-12-16', TODAY), { key: '2026-12-16', label: 'Wednesday, Dec 16', near: true });
});

test('the day rolls over in the market time zone, not UTC', () => {
  // 03:30 UTC on Dec 19 is still Dec 18 in New York and already Dec 19 in London.
  const at = new Date('2026-12-19T03:30:00Z');
  assert.equal(calendarDay(at, 'America/New_York'), '2026-12-18');
  assert.equal(calendarDay(at, 'Europe/London'), '2026-12-19');
});

test('headings are drawn only when each one is a single run on screen', () => {
  const keys = (dates) => dates.map((d) => upcomingHeading(d, TODAY).key);
  // Soonest first, latest first: fine.
  assert.equal(headingKeysContiguous(keys(['2026-12-19', '2026-12-19', '2026-12-22', '2027-01-13', '2027-01-21', '2027-03-02', ''])), true);
  assert.equal(headingKeysContiguous(keys(['2027-03-02', '2027-01-21', '2027-01-13', '2026-12-22', '2026-12-19', ''])), true);
  // A-Z order interleaves the months: no headings at all.
  assert.equal(headingKeysContiguous(keys(['2027-01-13', '2026-12-19', '2027-01-21'])), false);
  assert.equal(headingKeysContiguous([]), false);
});

test('the list and the card use the rule (wiring)', () => {
  const list = read('src/components/BrowseListClient.tsx');
  assert.match(list, /upcomingHeading\(s\.openingDate, today\)/);
  assert.match(list, /headingKeysContiguous\(/);
  assert.match(list, /openingDayInHeading=\{!!dayHead\?\.near\}/);
  // An undated section does not get "date to be announced" under its own heading.
  assert.match(list, /showSectionHeader\s*\? dayHead\.key !== 'tba'/);
  // The reader's own day replaces the build's day after load.
  assert.match(list, /setToday\(calendarDay\(new Date\(\), headingZone\)\)/);
  const page = read('src/app/browse/[slug]/page.tsx');
  assert.match(page, /dayHeadings=\{upcomingZone \?/);
  assert.match(read('src/components/show-cards/ShowListCard.tsx'), /openingDayInHeading\s*\n?\s*\/\/[^\n]*\n\s*\? \(show\.venue && !showVenue/);
});

test('the follow strip says when the first email comes and how often after', async () => {
  const src = read('src/config/email-list-copy.ts');
  const m = /prompt: \(showTitle: string, hasOpened = false\) => hasOpened\s*\? `([^`]+)`\s*: `([^`]+)`/.exec(src);
  assert.ok(m, 'SHOW_EMAIL_COPY.prompt has an opened and a not-yet-opened wording');
  assert.match(m[1], /One a week at most/);
  assert.match(m[2], /the week it opens/);
  // The old topic list is gone, and neither wording promises an email on the night.
  assert.doesNotMatch(src, /opening night score, closing dates, lotteries/);
  assert.doesNotMatch(m[1] + m[2], /opening night|the night|same day|instantly/i);
  assert.match(read('src/app/show/[slug]/page.tsx'), /<ShowFollowBanner[^>]*hasOpened=\{show\.status === 'open' \|\| show\.status === 'closed'\}/);
});
