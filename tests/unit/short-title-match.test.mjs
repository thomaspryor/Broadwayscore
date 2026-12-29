// BRO-10230: a source app says "Cats" for the show we list as "CATS: The Jellicle Ball", and the exact-title
// lookup sent it to a Skokie staging. The iPhone app has the same rule (lib/show-match.ts) and its own test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { register } from 'tsx/cjs/api';

register(); // so plain `node --test <this file>` works too
const require = createRequire(import.meta.url);
const { matchCatalogShow, productionsOfTitle } = require('../../src/lib/import-match.ts');
const { withoutSubtitle } = require('../../src/lib/run-choice.ts');
const { withoutSubtitle: pageMapCut } = require('../../scripts/lib/diary-page-map.js');

const s = (id, title, venue, od, cd, category, extra = {}) => ({ id, title, venue, od, cd, category, status: cd && cd < '2026-12-01' ? 'closed' : 'open', ...extra });
const SHOWS = [
  s('cats-1982', 'Cats', 'Winter Garden Theatre', '1982-10-07', '2000-09-10'),
  s('cats-2016', 'Cats', 'Neil Simon Theatre', '2016-07-31', '2017-12-30'),
  s('cats-skokie', 'Cats', 'North Shore Center for the Performing Arts, Skokie, IL', '2026-03-08', '2026-03-29', 'regional'),
  s('cats-jellicle', 'CATS: The Jellicle Ball', 'Broadhurst Theatre', '2026-04-07', '2026-08-08'),
  s('cats-london', 'Cats', "Regent's Park Open Air Theatre", '2026-08-06', '2026-09-19', 'off-west-end'),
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
  assert.equal(pick('Cats', undefined, '2026-06-01'), 'cats-jellicle'); // 66 days before London opens
  assert.equal(pick('Cats', undefined, '2026-07-28'), 'cats-london'); // its previews
  assert.equal(pick('Cats', undefined, null, { market: 'broadway', year: 2026 }), 'cats-jellicle');
  assert.equal(pick('Drag', undefined, '2024-12-01'), 'drag');
});

test('a major run of the title as written keeps its visits', () => {
  assert.equal(pick('Cats', undefined, null), 'cats-2016');
  assert.equal(pick('Cats', undefined, '1990-05-05'), 'cats-1982');
  assert.equal(pick('Cats', 'North Shore Center for the Performing Arts', '2026-03-20'), 'cats-skokie');
});

test('an unscored show page (diary flag, closing date) is a major run too', () => {
  const rows = [
    s('sor-we', 'School of Rock', 'Gillian Lynne Theatre', '2016-11-14', '2020-03-01', 'west-end', { dy: true }),
    s('sor-bway', 'School of Rock: The Musical', 'Winter Garden Theatre', '2015-12-06', '2019-01-20'),
  ];
  assert.equal(matchCatalogShow(rows, none, 'School of Rock', undefined, { dateSeen: '2018-06-01' }).match.id, 'sor-we');
});

test('without a theater, a subtitled show needs dates that agree with the row', () => {
  const rows = [
    s('diana-we', 'Diana', 'Eventim Apollo', '2023-12-04', undefined, 'west-end', { dy: true, status: 'closed' }),
    s('diana-parody', 'Diana: The Untold and Untrue Story', 'SoHo Playhouse', '2026-12-01', undefined, 'off-broadway'),
    s('othello-park', 'Othello', 'Delacorte Theater', '1991-06-01', undefined, 'off-broadway', { dy: true, status: 'closed' }),
    s('othello-bedlam', 'Othello (Bedlam)', 'West End Theatre', undefined, '2026-11-29', 'off-broadway', { status: 'open' }),
    s('idiots', 'Idiots Assemble: Spitting Image', 'Phoenix Theatre', '2023-05-24', undefined, 'west-end', { dy: true, status: 'closed' }),
  ];
  const at = (name, hints) => matchCatalogShow(rows, none, name, undefined, hints);
  assert.equal(at('Diana', {}).match.id, 'diana-we');
  assert.equal(at('Diana', { dateSeen: '2026-12-05' }).match.id, 'diana-parody');
  assert.equal(at('Othello', { notAfter: '2020-01-01' }).match.id, 'othello-park');
  // The prefix lookup and the subtitle lookup both find it; it must still count as the only run.
  assert.equal(at('Idiots Assemble', { dateSeen: '2024-09-01' }).score, 0.85);
});

test('the full title at its theater keeps its page, though nobody recorded its closing date', () => {
  const rows = [
    s('dd-page', 'Dirty Dancing: The Classic Story on Stage', 'Capital Theatre', '2026-10-16', undefined, 'west-end', { status: 'closed' }),
    s('dd-diary', 'Dirty Dancing', 'Capital Theatre', '2026-11-06', undefined, 'west-end', { dy: true, status: 'closed' }),
  ];
  assert.equal(matchCatalogShow(rows, none, 'Dirty Dancing: The Classic Story on Stage', 'Capital Theatre', { dateSeen: '2026-10-26' }).match.id, 'dd-page');
});

test('the "Find it" list offers the subtitled production, and the diary page map cuts titles the same way', () => {
  assert.deepEqual(productionsOfTitle(SHOWS, 'Cats').map(x => x.id), ['cats-1982', 'cats-2016', 'cats-skokie', 'cats-london', 'cats-jellicle']);
  assert.equal(withoutSubtitle('2:22 - A Ghost Story'), '2:22');
  assert.equal(withoutSubtitle('The (Very Gay) Christmas Prince'), 'The (Very Gay) Christmas Prince');
  assert.equal(productionsOfTitle(SHOWS, 'Cats', '2009-03-01')[0].id, 'cats-2016');
  assert.equal(productionsOfTitle(SHOWS, 'Picnic: A Play')[0].id, 'picnic-2013');
  assert.equal(productionsOfTitle([...SHOWS, SHOWS[0]], 'Cats').length, 5);
  const tour = s('cats-tour', 'Cats', 'Fisher Theatre', '2019-01-15', undefined, undefined, { dy: true });
  assert.equal(productionsOfTitle([tour, ...SHOWS], 'Cats').at(-1).id, 'cats-tour'); // tour stops never bury a page
  for (const t of ['CATS: The Jellicle Ball', 'Cabaret at the Kit Kat Club', 'Caroline (Play, 2025)', 'Ghost – The Musical', '2:22 - A Ghost Story', 'The (Very Gay) Christmas Prince', 'Revolution(s)', 'Spider-Man']) {
    assert.equal(pageMapCut(t), withoutSubtitle(t));
  }
});

test('a longer title that only starts the same is another show, and a subtitle we leave out is not', () => {
  assert.equal(pick('Picnic', 'American Airlines Theatre', '2013-01-20'), 'picnic-2013');
  assert.equal(pick('Picnic', 'Greenwich House Theater', '2025-01-12'), 'picnic-2013'); // flagged, never Hanging Rock
  assert.equal(pick('Chess: The Musical', 'Imperial Theatre', '2025-12-01'), 'chess-2025');
});
