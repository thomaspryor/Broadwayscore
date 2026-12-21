/**
 * BRO-9611: upcoming lists carry the opening date where a scored list carries
 * the score, and drop the controls that only make sense with scores.
 *
 * Owner, 2026-12-19: "these are upcoming shows, so they'll never have a critics
 * score or an audience grade ... that makes the whole right-hand column on these
 * cards useless. So maybe there we should put a date box ... a big number for
 * the date of the month". Calls the real rule (src/lib/upcoming-date-tile.js).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { dateTileParts, listDate, hasStarted, upcomingListHeading, compareUpcoming, showsDateTile, isUpcomingListSlug, FAR_DAYS } = require('../../src/lib/upcoming-date-tile.js');
const { headingKeysContiguous, dayHeadingShown } = require('../../src/lib/upcoming-day-headings.js');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

test('the tile shows the opening date: month, big day number, weekday', () => {
  assert.deepEqual(dateTileParts({ openingDate: '2027-02-07', previewsStartDate: '2027-01-12' }), {
    label: 'Opens', month: 'Feb', day: '7', weekday: 'Sun', foot: 'Sun', iso: '2027-02-07', spoken: 'Opens Sunday, February 7, 2027',
  });
});

test('with no opening night the first performance is shown, and says "Starts"', () => {
  const d = dateTileParts({ openingDate: null, previewsStartDate: '2027-03-30' }, '2026-12-19');
  assert.equal(d.label, 'Starts');
  assert.equal(`${d.month} ${d.day} ${d.weekday}`, 'Mar 30 Tue');
  assert.equal(d.spoken, 'Starts Tuesday, March 30, 2027');
});

test('a day that has gone reads in the past tense; today still "Opens"', () => {
  assert.equal(dateTileParts({ previewsStartDate: '2026-12-17' }, '2026-12-19').label, 'Started');
  assert.equal(dateTileParts({ openingDate: '2026-12-18' }, '2026-12-19').label, 'Opened');
  assert.equal(dateTileParts({ openingDate: '2026-12-19' }, '2026-12-19').label, 'Opens');
  assert.equal(dateTileParts({ previewsStartDate: '2026-12-19' }, '2026-12-19').label, 'Starts');
  // Without the reader's day nothing is called past.
  assert.equal(dateTileParts({ previewsStartDate: '2020-01-01' }).label, 'Starts');
});

const TODAY = '2026-12-19';
const LIST = [
  { id: 'undated', status: 'announced' },
  { id: 'opens-mar', status: 'upcoming', openingDate: '2027-03-01', previewsStartDate: '2027-02-01' },
  { id: 'starts-dec22', status: 'upcoming', previewsStartDate: '2026-12-22' },
  { id: 'running-dec17', status: 'previews', previewsStartDate: '2026-12-17' },
  { id: 'opens-today', status: 'previews', openingDate: '2026-12-19', previewsStartDate: '2026-12-01' },
  { id: 'running-dec10', status: 'previews', previewsStartDate: '2026-12-10' },
  { id: 'starts-jan20', status: 'upcoming', previewsStartDate: '2027-01-20' },
  { id: 'opens-jan13', status: 'upcoming', openingDate: '2027-01-13' },
];

test('the list goes by the date on the tile: running shows, then soonest first, undated last', () => {
  assert.deepEqual(listDate({ openingDate: '2027-03-01', previewsStartDate: '2027-02-01' }), { iso: '2027-03-01', kind: 'opening' });
  assert.deepEqual(listDate({ previewsStartDate: '2027-02-01' }), { iso: '2027-02-01', kind: 'start' });
  assert.deepEqual(listDate({}), { iso: null, kind: null });
  const soonest = [...LIST].sort((a, b) => compareUpcoming(a, b, TODAY, 'asc')).map((s) => s.id);
  assert.deepEqual(soonest, ['running-dec10', 'running-dec17', 'opens-today', 'starts-dec22', 'opens-jan13', 'starts-jan20', 'opens-mar', 'undated']);
  const latest = [...LIST].sort((a, b) => compareUpcoming(a, b, TODAY, 'desc')).map((s) => s.id);
  assert.deepEqual(latest, ['opens-mar', 'starts-jan20', 'opens-jan13', 'starts-dec22', 'opens-today', 'running-dec17', 'running-dec10', 'undated']);
});

test('a show with only a start date is never filed under "opening date to be announced"', () => {
  assert.deepEqual(upcomingListHeading(LIST[2], TODAY), { key: '2026-12-22', label: 'Tuesday, Dec 22', near: true });
  assert.deepEqual(upcomingListHeading(LIST[6], TODAY), { key: '2027-01', label: 'January 2027', near: false });
  assert.deepEqual(upcomingListHeading(LIST[3], TODAY), { key: 'started', label: 'Now playing', near: false });
  assert.equal(upcomingListHeading(LIST[0], TODAY).label, 'Opening date to be announced');
  // An opening night in the past is a late status flip, not a running show: it keeps its day.
  assert.equal(upcomingListHeading({ openingDate: '2026-12-18' }, TODAY).key, '2026-12-18');
  assert.equal(hasStarted({ openingDate: '2026-12-18' }, TODAY), false);
});

test('headings stay one run each in both orders, so they are always drawn', () => {
  for (const dir of ['asc', 'desc']) {
    const keys = [...LIST].sort((a, b) => compareUpcoming(a, b, TODAY, dir)).map((s) => upcomingListHeading(s, TODAY).key);
    assert.equal(headingKeysContiguous(keys), true, `${dir}: ${keys.join(',')}`);
  }
});

test('"Now playing" is not repeated under a section heading that already says so', () => {
  const started = { key: 'started', label: 'Now playing', near: false };
  assert.equal(dayHeadingShown(started, undefined, true), false);
  assert.equal(dayHeadingShown(started, undefined, false), true);
  assert.equal(dayHeadingShown(started, started, false), false);
});

test('no date at all reads TBA, never a made-up day', () => {
  for (const show of [{}, { openingDate: null }, { openingDate: '' }, { openingDate: 'TBA' }, { openingDate: '2027-02-31' }, { openingDate: '2027-13-01' }, { openingDate: '2027-00-15' }, null, undefined]) {
    const d = dateTileParts(show);
    assert.equal(d.day, null, JSON.stringify(show));
    assert.equal(d.month, null);
    assert.equal(d.weekday, null);
    assert.equal(d.spoken, 'Opening date to be announced');
  }
});

test('a date more than 300 days away shows its year under the tile, so it is not read as this coming one', () => {
  const today = '2026-12-19';
  assert.equal(dateTileParts({ openingDate: '2027-01-13' }, today).foot, 'Wed');
  assert.equal(dateTileParts({ openingDate: '2027-10-15' }, today).foot, 'Fri');
  assert.equal(dateTileParts({ openingDate: '2027-10-16' }, today).foot, '2027');
  assert.equal(dateTileParts({ openingDate: '2028-01-05' }, today).foot, '2028');
  // A run that started nearly a year ago (real case: an Off-West End experience since January).
  assert.deepEqual(
    (({ label, month, day, foot }) => ({ label, month, day, foot }))(dateTileParts({ previewsStartDate: '2026-01-05' }, today)),
    { label: 'Started', month: 'Jan', day: '5', foot: '2026' });
  assert.equal(FAR_DAYS, 300);
});

test('a time part is ignored and the day never depends on the machine time zone', () => {
  assert.equal(dateTileParts({ openingDate: '2027-02-07T00:00:00.000Z' }).day, '7');
  const before = process.env.TZ;
  try {
    for (const tz of ['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'America/New_York']) {
      process.env.TZ = tz;
      const d = dateTileParts({ openingDate: '2027-01-01' });
      assert.equal(`${d.month} ${d.day} ${d.weekday}`, 'Jan 1 Fri', tz);
    }
  } finally {
    if (before === undefined) delete process.env.TZ; else process.env.TZ = before;
  }
});

test('only shows that cannot have a score yet get a date tile', () => {
  for (const status of ['upcoming', 'previews', 'announced']) assert.equal(showsDateTile({ status }), true, status);
  for (const status of ['open', 'closed', 'cancelled', undefined]) assert.equal(showsDateTile({ status }), false, String(status));
  assert.equal(showsDateTile(null), false);
});

test('every upcoming list is recognised, and nothing else is', () => {
  const slugs = [...read('src/config/browse-pages.ts').matchAll(/slug: '([^']+)'/g)].map((m) => m[1]);
  const upcoming = slugs.filter(isUpcomingListSlug).sort();
  assert.deepEqual(upcoming, ['upcoming-broadway-shows', 'upcoming-off-broadway-shows', 'upcoming-off-west-end-shows', 'upcoming-west-end-shows']);
  assert.equal(isUpcomingListSlug('new-broadway-shows-2026'), false);
  assert.equal(isUpcomingListSlug(undefined), false);
});

test('upcoming pages offer no score sort and no Critics/Audience switch', () => {
  const page = read('src/app/browse/[slug]/page.tsx');
  assert.match(page, /if \(!isUpcomingListSlug\(config\.slug\)\) sorts\.push\('score'\)/);
  assert.match(page, /const showScoreToggle = !isUpcomingListSlug\(config\.slug\)/);
  // The slug rule lives in one place.
  assert.doesNotMatch(page, /startsWith\('upcoming-'\)/);
});

test('the server orders the list by the same rule as the screen (HTML and ItemList schema)', () => {
  const page = read('src/app/browse/[slug]/page.tsx');
  assert.match(page, /\[\.\.\.browseList\.shows\]\.sort\(\(a, b\) => compareUpcoming\(a, b, upcomingToday, 'asc'\)\)/);
  // Every upcoming page starts in date order, so compareUpcoming is the order on screen.
  const cfg = read('src/config/browse-pages.ts');
  for (const slug of ['upcoming-broadway-shows', 'upcoming-off-broadway-shows', 'upcoming-off-west-end-shows', 'upcoming-west-end-shows']) {
    const from = cfg.indexOf(`slug: '${slug}'`);
    const block = cfg.slice(from, cfg.indexOf("\n  },", from));
    assert.match(block, /sort: 'opening-date-asc'/, slug);
    assert.doesNotMatch(block, /customSort/, slug);
  }
  assert.match(read('src/lib/serialize-show.ts'), /previewsStartDate: show\.previewsStartDate/);
});

test('the list hands the card a date tile in place of the score column', () => {
  const list = read('src/components/BrowseListClient.tsx');
  assert.match(list, /const dateTile = !!upcomingContext && showsDateTile\(show\)/);
  assert.match(list, /scoreSlot=\{dateTile \? <DateTile show=\{show\} today=\{today\} \/> : undefined\}/);
  // Order and headings go by the same date as the tile.
  assert.match(list, /if \(upcomingContext\) return compareUpcoming\(a, b, today, 'asc'\)/);
  assert.match(list, /if \(upcomingContext\) return compareUpcoming\(a, b, today, 'desc'\)/);
  assert.match(list, /upcomingListHeading\(s, today\)/);
  // The date is in the tile, so the card's own date line is left empty.
  assert.match(list, /openingDayInHeading=\{!!dayHead\?\.near \|\| dateTile\}/);
});

test('the tile keeps the score column width so lists line up, and is announced as one phrase', () => {
  const tile = read('src/components/show-cards/DateTile.tsx');
  assert.match(tile, /w-20 sm:w-24/);
  assert.match(tile, /<span className="sr-only">\{d\.spoken\}<\/span>/);
  // Weekday (or year) rides on the label line: no row under the box, so the
  // column stays no taller than the poster beside it.
  assert.match(tile, /\{d\.foot \? `\$\{d\.label\} \$\{d\.foot\}` : d\.label\}/);
  assert.doesNotMatch(tile, /\{d\.foot && </);
  // The few shows in previews with an early audience grade keep it under the tile.
  assert.match(tile, /show\.audienceGrade && <AudienceChip grade=\{show\.audienceGrade\} \/>/);
  assert.match(tile, /dateTileParts\(show, today\)/);
  assert.match(read('src/components/show-cards/index.ts'), /export \{ DateTile \} from '\.\/DateTile'/);
});
