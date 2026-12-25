// Tests the conservative genre classifier + the non-theatrical policy list.
// Also parity-guards NON_THEATRICAL_GENRES against the TS source src/lib/genre.ts
// (parsed as text, since this runs under plain node --test in the lib glob).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const { classifyGenre, isNonTheatricalGenre, NON_THEATRICAL_GENRES } =
  require('./genre-classification.js');

test('dance houses classify as dance', () => {
  assert.equal(classifyGenre({ title: 'The Car Man', venue: "Sadler's Wells" }), 'dance');
  assert.equal(classifyGenre({ title: 'Some Show', venue: 'Peacock Theatre' }), 'dance');
});

test('high-confidence title signals classify', () => {
  assert.equal(classifyGenre({ title: 'Now You See Me Live', venue: 'London Coliseum' }), 'magic');
  assert.equal(classifyGenre({ title: 'This Is Rambert', venue: 'Some Venue' }), 'dance');
  assert.equal(classifyGenre({ title: 'Derren Brown: Only Human', venue: 'TBA' }), 'magic');
  assert.equal(classifyGenre({ title: 'Liberace & Liza: A Tribute', venue: 'TBA' }), 'cabaret');
});

test('manual genre is authoritative', () => {
  assert.equal(classifyGenre({ title: 'A Life in Four Seasons', venue: "Regent's Park", genre: 'dance' }), 'dance');
});

test('conservative: plays/musicals do NOT misclassify', () => {
  assert.equal(classifyGenre({ title: 'The Dancer Upstairs', venue: 'Apollo Theatre' }), null);
  assert.equal(classifyGenre({ title: 'Death of a Salesman', venue: "Regent's Park Open Air Theatre" }), null);
  // "comedy" the bare word must not trip (many plays are comedies)
  assert.equal(classifyGenre({ title: 'The Comedy of Errors', venue: 'Globe' }), null);
  assert.equal(classifyGenre({ title: 'Noises Off', venue: 'Garrick', description: 'A backstage comedy farce' }), null);
});

test('known false positives stay null (bare-keyword + venue traps)', () => {
  // "Cabaret" the Kander & Ebb musical — bare "cabaret" must not classify.
  assert.equal(classifyGenre({ title: 'Cabaret at the Kit Kat Club', venue: 'Playhouse Theatre' }), null);
  // "Magic Mike Live" is a dance show, not a magic act — bare "magic" must not classify.
  assert.equal(classifyGenre({ title: 'Magic Mike Live', venue: 'London Hippodrome' }), null);
  // A jukebox musical at a dance house — venue-dance suppressed by "musical".
  assert.equal(classifyGenre({ title: "I'm Every Woman, The Chaka Khan Musical", venue: 'Peacock Theatre' }), null);
  // "An evening with" is a talk/Q&A, not stand-up.
  assert.equal(classifyGenre({ title: 'Raising Hare: An Evening with Chloe Dalton', venue: 'Kiln Theatre' }), null);
});

test('venue-dance still fires for non-musical dance-house shows', () => {
  assert.equal(classifyGenre({ title: 'Tango After Dark', venue: 'Peacock Theatre' }), 'dance');
  assert.equal(classifyGenre({ title: 'The Snowman', venue: 'Peacock Theatre' }), 'dance');
});

test('isNonTheatricalGenre', () => {
  for (const g of NON_THEATRICAL_GENRES) assert.equal(isNonTheatricalGenre(g), true, g);
  assert.equal(isNonTheatricalGenre('musical'), false);
  assert.equal(isNonTheatricalGenre('play'), false);
  assert.equal(isNonTheatricalGenre(undefined), false);
  assert.equal(isNonTheatricalGenre(null), false);
});

// Owner, 2026-12-21 (BRO-9727): the venue decides the market. The old "genre overrides venue" rule
// labelled Bill Bailey at the Theatre Royal Haymarket Off West End. No writer may bring it back.
test('no script overrides a London category from the genre', () => {
  for (const f of ['../backfill-genre.js', '../discover-new-shows.js', '../validate-data.js', './london-category.js', './genre-classification.js']) {
    assert.doesNotMatch(readFileSync(join(here, f), 'utf8'), /applyGenreCategoryOverride/, f);
  }
});

test('NON_THEATRICAL_GENRES matches the TS source in src/lib/genre.ts', () => {
  const tsSrc = readFileSync(join(here, '../../src/lib/genre.ts'), 'utf8');
  const block = tsSrc.match(/NON_THEATRICAL_GENRES\s*=\s*\[([^\]]*)\]/);
  assert.ok(block, 'could not find NON_THEATRICAL_GENRES in src/lib/genre.ts');
  const tsList = [...block[1].matchAll(/'([a-z]+)'/g)].map(m => m[1]);
  assert.deepEqual(
    [...NON_THEATRICAL_GENRES].sort(),
    tsList.sort(),
    'JS and TS NON_THEATRICAL_GENRES lists must match',
  );
});

test('a repertory ballet at the Coliseum is dance; the same title elsewhere and other Coliseum shows are not (BRO-9727)', () => {
  assert.equal(classifyGenre({ title: 'Nutcracker', venue: 'London Coliseum' }), 'dance');
  assert.equal(classifyGenre({ title: 'Swan Lake', venue: 'London Coliseum' }), 'dance');
  assert.equal(classifyGenre({ title: 'The Nutcracker And The Mouse King', venue: 'Soho Theatre Walthamstow' }), null);
  assert.equal(classifyGenre({ title: 'Nutcracker: The Musical', venue: 'London Coliseum' }), null);
  assert.equal(classifyGenre({ title: 'Sleeping Beauty', venue: 'Oldham Coliseum' }), null);
  assert.equal(classifyGenre({ title: 'My Neighbour Totoro', venue: 'London Coliseum' }), null);
});

test('settledLondonGenre tags the rows intake left as plays, and leaves plays alone (BRO-9731)', () => {
  const { settledLondonGenre } = createRequire(import.meta.url)('./genre-classification.js');
  const row = (title, venue, extra = {}) => settledLondonGenre({ title, venue, category: 'off-west-end', type: 'play', ...extra });
  assert.equal(row('Nutcracker', 'London Coliseum', { category: 'west-end' }), 'dance');
  assert.equal(row("Matthew Bourne's Cinderella", "Sadler's Wells"), 'dance');
  assert.equal(row('Cirque Alice', 'Royal Festival Hall'), 'circus');
  assert.equal(row('Now You See Me Live', 'Troubadour Wembley Park Theatre', { type: 'special' }), 'magic');
  assert.equal(row('Carmen', "Sadler's Wells", { synopsis: 'choreographer Johan Inger takes audiences deep' }), 'dance');
  assert.equal(row('Mythos: Ragnarok', 'Peacock Theatre', { synopsis: 'Part play, part wrestling spectacle' }), null);
  assert.equal(row('Ballet Shoes', 'National Theatre (Olivier)'), null);
  assert.equal(classifyGenre({ title: 'Ballet Shoes', venue: "Sadler's Wells" }), null); // intake too
  assert.equal(row("Singin' in the Rain", "Sadler's Wells", { type: 'musical', synopsis: 'dancers' }), null);
  assert.equal(row('Nutcracker', 'London Coliseum', { category: 'off-broadway' }), null);
  assert.equal(row('Nutcracker', 'London Coliseum', { genre: 'comedy' }), null, 'a set genre wins');
});
test('the app feed carries the genre, so the app can keep events out of its play and musical lists (BRO-9738)', () => {
  // The app mirrors belongsInLondonEvents on type + genre; most event shows are typed 'play', so
  // without `ge` they rank as plays there. App side: BroadwayScorecard-app tests/unit/london-events.test.mjs.
  const gen = readFileSync(join(here, '..', 'generate-mobile-data.js'), 'utf8');
  assert.match(gen, /if \(show\.genre\) entry\.ge = show\.genre;/);
});
