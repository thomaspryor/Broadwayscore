// BRO-10230: a source app says "Cats" for the show we list as "CATS: The Jellicle Ball", and the exact-title
// lookup sent it to a Skokie staging. The iPhone app has the same rule (lib/show-match.ts) and its own test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { register } from 'tsx/cjs/api';

register(); // so plain `node --test <this file>` works too
const require = createRequire(import.meta.url);
const { matchCatalogShow } = require('../../src/lib/import-match.ts');
const { mergeDiaryShows } = require('../../src/lib/diary-search-merge.ts');
const { isSameRun, withoutSubtitle } = require('../../src/lib/run-choice.ts');

const s = (id, title, venue, od, cd, category, extra = {}) => ({ id, title, venue, od, cd, category, status: cd && cd < '2026-12-01' ? 'closed' : 'open', ...extra });
const SHOWS = [
  s('cats-1982', 'Cats', 'Winter Garden Theatre', '1982-10-07', '2000-09-10'),
  s('cats-2016', 'Cats', 'Neil Simon Theatre', '2016-07-31', '2017-12-30'),
  s('cats-skokie', 'Cats', 'North Shore Center for the Performing Arts, Skokie, IL', '2026-03-08', '2026-03-29', 'regional'),
  s('cats-jellicle', 'CATS: The Jellicle Ball', 'Broadhurst Theatre', '2026-04-07', '2026-08-08'),
  s('picnic-2013', 'Picnic', 'American Airlines Theatre', '2013-01-13', '2013-02-24'),
  s('picnic-rock', 'Picnic at Hanging Rock', 'Greenwich House Theater', '2025-01-10', '2025-01-17', 'off-broadway'),
  s('drag', 'Drag: The Musical', 'New World Stages Stage 3', '2024-10-21', '2025-04-27', 'off-broadway'),
  s('chess-2025', 'Chess', 'Imperial Theatre', '2025-11-16'),
];
const none = { search: () => [] };
const pick = (name, venue, dateSeen, hints = {}) => matchCatalogShow(SHOWS, none, name, venue, { ...hints, dateSeen }).match?.id;

test('a short title is the show we list with a subtitle, by theater, date, or printed year', () => {
  assert.equal(pick('Cats', 'Broadhurst Theatre', '2026-05-02'), 'cats-jellicle');
  assert.equal(pick('Cats', undefined, '2026-05-02'), 'cats-jellicle');
  assert.equal(pick('Cats', undefined, null, { market: 'broadway', year: 2026 }), 'cats-jellicle');
  assert.equal(pick('Drag', undefined, '2024-12-01'), 'drag');
});

test('a major run of the title as written keeps its visits', () => {
  assert.equal(pick('Cats', undefined, null), 'cats-2016');
  assert.equal(pick('Cats', undefined, '1990-05-05'), 'cats-1982');
  assert.equal(pick('Cats', 'North Shore Center for the Performing Arts', '2026-03-20'), 'cats-skokie');
});

test('a longer title that only starts the same is another show, and a subtitle we leave out is not', () => {
  assert.equal(pick('Picnic', 'American Airlines Theatre', '2013-01-20'), 'picnic-2013');
  assert.equal(pick('Picnic', 'Greenwich House Theater', '2025-01-12'), 'picnic-2013'); // flagged, never Hanging Rock
  assert.equal(pick('Chess: The Musical', 'Imperial Theatre', '2025-12-01'), 'chess-2025');
});

// The class, on the real lists: title + theater + opening night must find the show, however the title is cut.
const read = f => new URL(`../../data/${f}`, import.meta.url);
const real = existsSync(read('shows.json')) && existsSync(read('diary-shows.json'));
test('every show is found by its short title, and by a longer one, at its theater', { skip: !real && 'show lists not here' }, (t) => {
  const row = r => ({ id: r.id, title: r.title, venue: r.venue, category: r.category === 'broadway' ? undefined : r.category, od: r.openingDate || undefined, cd: r.closingDate || undefined, status: r.status });
  const pages = JSON.parse(readFileSync(read('shows.json'), 'utf8')).shows.filter(r => r.title && r.venue && r.openingDate).map(row);
  const diary = JSON.parse(readFileSync(read('diary-shows.json'), 'utf8')).shows.map(r => ({ ...row(r), slug: r.id, dy: true, rc: r.audienceRatingsCount }));
  if (pages.length < 2000 || diary.length < 10000) return t.skip('stub show lists');
  const all = mergeDiaryShows(pages, diary);
  const wrong = [];
  let tried = 0;
  for (const p of pages) {
    const short = withoutSubtitle(p.title);
    if (!/[a-z0-9]/i.test(short)) continue;
    tried++;
    const m = matchCatalogShow(all, none, short === p.title ? `${p.title}: The Musical` : short, p.venue, { dateSeen: p.od });
    const same = m.match && (m.match.id === p.id || isSameRun({ venue: p.venue, openingDate: p.od, closingDate: p.cd }, { venue: m.match.venue, openingDate: m.match.od }));
    if (!same) wrong.push(`${p.id} -> ${m.match?.id}`);
  }
  t.diagnostic(`${wrong.length} of ${tried} wrong`);
  // Before the fix about 1 in 6. New rows arrive hourly, so one odd listing must not block a landing.
  assert.ok(wrong.length <= tried * 0.005, `${wrong.length} of ${tried} went to another run:\n${wrong.slice(0, 20).join('\n')}`);
});
