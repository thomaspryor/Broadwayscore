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
const { dateTileParts, showsDateTile, isUpcomingListSlug } = require('../../src/lib/upcoming-date-tile.js');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

test('the tile shows the opening date: month, big day number, weekday', () => {
  assert.deepEqual(dateTileParts({ openingDate: '2027-02-07', previewsStartDate: '2027-01-12' }), {
    label: 'Opens', month: 'Feb', day: '7', weekday: 'Sun', iso: '2027-02-07', spoken: 'Opens Sunday, February 7, 2027',
  });
});

test('with no opening date the first preview is shown, and labelled as previews', () => {
  const d = dateTileParts({ openingDate: null, previewsStartDate: '2027-03-30' });
  assert.equal(d.label, 'Previews');
  assert.equal(`${d.month} ${d.day} ${d.weekday}`, 'Mar 30 Tue');
  assert.equal(d.spoken, 'Previews Tuesday, March 30, 2027');
});

test('no date at all reads TBA, never a made-up day', () => {
  for (const show of [{}, { openingDate: null }, { openingDate: '' }, { openingDate: 'TBA' }, { openingDate: '2027-02-31' }, null, undefined]) {
    const d = dateTileParts(show);
    assert.equal(d.day, null, JSON.stringify(show));
    assert.equal(d.month, null);
    assert.equal(d.weekday, null);
    assert.equal(d.spoken, 'Opening date to be announced');
  }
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

test('the list hands the card a date tile in place of the score column', () => {
  const list = read('src/components/BrowseListClient.tsx');
  assert.match(list, /const dateTile = !!upcomingContext && showsDateTile\(show\)/);
  assert.match(list, /scoreSlot=\{dateTile \? <DateTile show=\{show\} \/> : undefined\}/);
  // The date is in the tile, so the card's own date line gives way to the venue.
  assert.match(list, /openingDayInHeading=\{!!dayHead\?\.near \|\| dateTile\}/);
});

test('the tile keeps the score column width so lists line up, and is announced as one phrase', () => {
  const tile = read('src/components/show-cards/DateTile.tsx');
  assert.match(tile, /w-20 sm:w-24/);
  assert.match(tile, /aria-label=\{d\.spoken\}/);
  assert.match(tile, /dateTileParts\(show\)/);
  assert.match(read('src/components/show-cards/index.ts'), /export \{ DateTile \} from '\.\/DateTile'/);
});
