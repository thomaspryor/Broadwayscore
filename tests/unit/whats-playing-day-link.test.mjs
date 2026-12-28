// BRO-9597: open the pick-a-date page on a day from a link, search phrases, day landing pages.
// Calls the real functions in src/lib/whats-playing.js; source checks guard the wiring.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';

const require = createRequire(import.meta.url);
const W = require('../../src/lib/whats-playing.js');
const TODAY = '2026-12-19'; // a Saturday

test('phrases resolve to a day: tonight, today, tomorrow, weekdays, dates', () => {
  assert.deepEqual(W.parseDay('tonight', TODAY), { day: '2026-12-19', kind: 'tonight' });
  assert.equal(W.parseDay('Today', TODAY).day, '2026-12-19');
  assert.equal(W.parseDay('tomorrow', TODAY).day, '2026-12-20');
  assert.equal(W.parseDay('Saturday', TODAY).day, '2026-12-19', 'today counts when it is that weekday');
  assert.equal(W.parseDay('sat', TODAY).day, '2026-12-19');
  assert.equal(W.parseDay('monday', TODAY).day, '2026-12-21');
  assert.equal(W.parseDay('Dec 26', TODAY).day, '2026-12-26');
  assert.equal(W.parseDay('12/26', TODAY).day, '2026-12-26');
  assert.equal(W.parseDay('december 26th', TODAY).day, '2026-12-26');
  assert.equal(W.parseDay('  DEC   26 ', TODAY).day, '2026-12-26');
});

test('a month and day already passed roll to next year, if within the pick horizon', () => {
  assert.equal(W.parseDay('jan 2', TODAY).day, '2027-01-02');
  assert.equal(W.parseDay('dec 18', TODAY).day, '2027-12-18', 'next year is within the two-year pick horizon (BRO-9793)');
  assert.equal(W.parseDay(W.addDays(TODAY, W.PICK_HORIZON_DAYS + 1), TODAY, { allowIso: true }), null, 'past the pick horizon');
});

test('leap day: feb 29 rolls to the next leap year when it is within the horizon', () => {
  assert.equal(W.parseDay('feb 29', '2027-11-01').day, '2028-02-29');
  assert.equal(W.parseDay('2/29', '2027-11-01').day, '2028-02-29');
  assert.equal(W.parseDay('feb 29', TODAY), null);
});

test('not a day: show titles and junk stay null so real show matches are never hidden', () => {
  for (const q of ['Saturday Night Fever', 'Tomorrow the Musical', 'hamilton', 'feb 30', '13/40', 'dec', 'xyz 5', '', '   ', 'dec 26 2027', 'a'.repeat(60)]) {
    assert.equal(W.parseDay(q, TODAY), null, q);
  }
  assert.equal(W.parseDay(undefined, TODAY), null);
  assert.equal(W.parseDay('tonight', 'garbage'), null);
});

test('?day= accepts ISO dates only through allowIso, and only in range', () => {
  assert.equal(W.parseDay('2026-12-26', TODAY), null, 'search does not take ISO');
  assert.equal(W.parseDay('2026-12-26', TODAY, { allowIso: true }).day, '2026-12-26');
  assert.equal(W.parseDay('2026-12-18', TODAY, { allowIso: true }), null, 'past');
  assert.equal(W.parseDay('2030-01-01', TODAY, { allowIso: true }), null, 'out of range');
  assert.equal(W.parseDay('2026-02-30', TODAY, { allowIso: true }), null, 'impossible date');
  assert.equal(W.parseDay("2026-12-26'><script>", TODAY, { allowIso: true }), null);
});

test('nextWeekday, labels and links', () => {
  assert.equal(W.nextWeekday(TODAY, 0), '2026-12-21');
  assert.equal(W.nextWeekday(TODAY, 5), '2026-12-19');
  assert.equal(W.dayLabel(W.parseDay('tonight', TODAY)), 'tonight');
  assert.equal(W.dayLabel(W.parseDay('dec 26', TODAY)), 'Saturday, December 26');
  assert.equal(W.dayHref('2026-12-26'), '/browse/whats-playing?day=2026-12-26');
});

test('URL sync: plain page drops ?day= for today; a landing page keeps an explicit day', () => {
  const a = (o) => W.urlDayAction({ today: TODAY, presetDay: null, hasParam: false, ...o });
  assert.equal(a({ day: TODAY }), 'none');
  assert.equal(a({ day: TODAY, hasParam: true }), 'delete');
  assert.equal(a({ day: '2026-12-26' }), 'set');
  const L = (o) => W.urlDayAction({ today: TODAY, presetDay: '2026-12-21', hasParam: false, ...o });
  assert.equal(L({ day: '2026-12-21' }), 'none', 'landing page on its own day keeps a clean address');
  assert.equal(L({ day: TODAY }), 'set', 'picking today on /monday must write ?day=today, or the shared link opens on Monday');
  assert.equal(L({ day: '2026-12-26' }), 'set');
  assert.equal(L({ day: '2026-12-21', hasParam: true }), 'delete');
});

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

test('wiring: client reads ?day=, updates the URL; landing pages, sitemap and llms.txt list every day', () => {
  const client = read('src/components/WhatsPlayingClient.tsx');
  assert.match(client, /parseDay\(fromLink, t, \{ allowIso: true \}\)/);
  assert.match(client, /urlDayAction\(/);
  assert.ok(existsSync(new URL('../../src/app/browse/whats-playing/[day]/page.tsx', import.meta.url)));
  const page = read('src/app/browse/whats-playing/[day]/page.tsx');
  assert.match(page, /generateStaticParams/);
  assert.match(page, /canonical: url/);
  assert.match(read('src/app/sitemap.ts'), /browse\/whats-playing\/\$\{slug\}/);
  assert.match(read('src/app/llms.txt/route.ts'), /whats-playing\/tonight/);
});

test('every day page gets its own title', () => {
  // The titles are built in the page from the slug; assert the template varies by day.
  const page = read('src/app/browse/whats-playing/[day]/page.tsx');
  assert.match(page, /Broadway Shows on \$\{name\}/);
  assert.match(page, /Broadway Shows Tonight/);
  assert.equal(W.WEEKDAYS.length, 7);
});
