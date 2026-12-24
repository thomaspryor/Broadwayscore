// BRO-9524: London listing readers must keep every row a listing carries.
// OLT was cut at 100 of ~150 rows (A to Z, so every title from about "R"
// on was dropped) and LondonTheatre.co.uk was read one page of three, so
// shows those listings carried before opening night reached the site only
// from their reviews, days after opening.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const d = require('../../scripts/discover-new-shows.js');

// Real London houses, cycled; none is a receiving house or non-theatre venue.
const VENUES = ['Almeida Theatre', 'Donmar Warehouse', 'Hampstead Theatre', 'Bush Theatre', 'Underbelly Boulevard', 'Soho Theatre'];
const WORDS = ['Harbour', 'Lantern', 'Orchard', 'Meridian', 'Quarry', 'Willow', 'Ember', 'Granite', 'Saffron', 'Tundra'];
function title(i) { return `The ${WORDS[i % 10]} ${WORDS[Math.floor(i / 10) % 10]} Play ${i}`; }

function oltHtml(n) {
  const blocks = [];
  for (let i = 0; i < n; i++) {
    const v = VENUES[i % VENUES.length];
    blocks.push(`<script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org', '@type': 'TheaterEvent', name: title(i),
      startDate: '2026-12-01T19:30:00+00:00', endDate: '2027-01-30T19:30:00+00:00',
      location: { '@type': 'Place', name: `https://officiallondontheatre.com/venue/${v.toLowerCase().replace(/ /g, '-')}/`, title: v },
    })}</script>`);
  }
  return `<html><body>${blocks.join('\n')}</body></html>`;
}

function ltHtml(from, to) {
  const blocks = [];
  for (let i = from; i < to; i++) {
    blocks.push(`<script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org', '@type': 'TheaterEvent', name: title(i),
      startDate: '2026-12-01', endDate: '2027-01-30', location: { '@type': 'Place', name: VENUES[i % VENUES.length] },
    })}</script>`);
  }
  return `<html><head></head><body>${blocks.join('\n')}</body></html>`;
}

test('OLT keeps all 150 listed shows, including the end of the alphabet', () => {
  const { shows } = d.oltShowsFromHtml(oltHtml(150));
  assert.equal(shows.length, 150);
  assert.ok(shows.some(s => s.title === title(149)));
});

test("OLT keeps Sophie's Surprise Christmas Party when it is row 120", () => {
  const html = oltHtml(119).replace('</body>', `<script type="application/ld+json">${JSON.stringify({
    '@type': 'TheaterEvent', name: "Sophie's Surprise Christmas Party", startDate: '2026-11-13T19:30:00+00:00', endDate: '2027-01-03T19:30:00+00:00',
    location: { name: 'https://officiallondontheatre.com/venue/underbelly-boulevard/', title: 'Underbelly Boulevard' },
  })}</script></body>`);
  const { shows } = d.oltShowsFromHtml(html);
  assert.ok(shows.some(s => /Sophie/.test(s.title)), 'row 120 must survive');
});

test('LT pages: a later page adds its new rows, a repeat of page 1 adds none', () => {
  const seen = new Set();
  const p1 = d.ltShowsFromHtml(ltHtml(0, 54), seen).shows;
  const p2 = d.ltShowsFromHtml(ltHtml(54, 108), seen).shows;
  const p3 = d.ltShowsFromHtml(ltHtml(108, 131), seen).shows;
  const again = d.ltShowsFromHtml(ltHtml(0, 54), seen).shows;
  assert.equal(p1.length + p2.length + p3.length, 131);
  assert.equal(again.length, 0, 'the repeat page is how the reader knows to stop');
  assert.ok(d.LT_MAX_PAGES >= 5, 'LT has ~3 pages; leave room to grow');
});

test('no London listing reader truncates its rows (source check)', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../../scripts/discover-new-shows.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /shows\.length\s*=\s*\d+/, 'shows.length = N silently drops listed shows (BRO-9524)');
});

test('LT relative redirect resolves and keeps the page number (crashed discovery 2026-12-17)', () => {
  assert.equal(
    d.ltRedirectTarget('https://www.londontheatre.co.uk/whats-on/off-west-end?page=2', '/whats-on/off-west-end?viewport=desktop'),
    'https://www.londontheatre.co.uk/whats-on/off-west-end?viewport=desktop&page=2');
  assert.equal(
    d.ltRedirectTarget('https://www.londontheatre.co.uk/whats-on/off-west-end', 'https://www.londontheatre.co.uk/x'),
    'https://www.londontheatre.co.uk/x');
  assert.throws(() => d.ltRedirectTarget('https://www.londontheatre.co.uk/a', 'http://www.londontheatre.co.uk/b'), /non-https/);
});

test('an untyped listing row matches the existing ENO opera row (OLT "Trial By Jury & The Zoo")', () => {
  const { checkForDuplicate } = require('../../scripts/lib/deduplication.js');
  const existing = [{ id: 'trial-by-jury-and-the-zoo-english-national-opera-west-end-2026', slug: 'trial-by-jury-and-the-zoo-english-national-opera-west-end-2026', title: 'Trial By Jury & The Zoo - English National Opera', category: 'west-end', type: 'opera', venue: 'London Coliseum', openingDate: '2027-03-04' }];
  const r = checkForDuplicate({ title: 'Trial By Jury & The Zoo', venue: 'London Coliseum', category: 'west-end', previewsStartDate: '2027-03-04' }, existing);
  assert.equal(r.isDuplicate, true);
  const typed = checkForDuplicate({ title: 'Otello', type: 'play', venue: 'X', category: 'west-end' }, [{ ...existing[0], title: 'Otello', slug: 'otello', id: 'otello-west-end-2027' }]);
  assert.equal(typed.isDuplicate, false, 'a typed play still never matches an opera');
  const elsewhere = checkForDuplicate({ title: 'Otello', venue: 'Donmar Warehouse', category: 'west-end' }, [{ ...existing[0], title: 'Otello', slug: 'otello', id: 'otello-west-end-2027' }]);
  assert.equal(elsewhere.isDuplicate, false, 'an untyped row at another venue never matches an opera');
});

test('LT rows TodayTix files as concerts/exhibitions/days out are dropped; theatre and unknown rows kept', () => {
  const verdicts = new Map([
    ['48839', { accepted: false, category: 'Events' }],          // Disney On Ice - Glasgow
    ['48786', { accepted: false, category: 'Concerts' }],        // The Delicate Sound of Pink Floyd
    ['48459', { accepted: true, category: 'Plays' }],            // Roleplay
    ['50000', { accepted: false, category: 'Plays' }],           // rejected by TT subcategory rules only
    ['48881', { accepted: false, category: 'Plays', outsideLondon: true }], // The Mousetrap - Northampton (BRO-9840)
  ]);
  const rows = [
    { title: 'Disney On Ice - Glasgow', ltTodayTixId: '48839' },
    { title: 'The Delicate Sound of Pink Floyd', ltTodayTixId: '48786' },
    { title: 'Roleplay', ltTodayTixId: '48459' },
    { title: 'A Fringe Play', ltTodayTixId: '50000' },
    { title: 'The Mousetrap - Northampton', ltTodayTixId: '48881' },
    { title: 'Not On TodayTix', ltTodayTixId: null },
  ];
  assert.deepEqual(d.dropTodayTixNonTheatreLtRows(rows, verdicts).map(r => r.title), ['Roleplay', 'A Fringe Play', 'Not On TodayTix']);
  assert.equal(d.ltTodayTixIdFromUrl('https://www.londontheatre.co.uk/show/48459-roleplay'), '48459');
});

test('a company-prefixed listing of the same run is the same show ("Ballet de Santiago Swan Lake" / OLT "Swan Lake")', () => {
  const { checkForDuplicate } = require('../../scripts/lib/deduplication.js');
  const existing = [{ id: 'ballet-de-santiago-swan-lake-off-west-end-2027', slug: 'ballet-de-santiago-swan-lake-off-west-end-2027', title: 'Ballet de Santiago Swan Lake', category: 'west-end', type: 'play', venue: 'London Coliseum', previewsStartDate: null, unconfirmedStartDate: '2027-09-21', closingDate: '2027-09-25' }];
  const r = checkForDuplicate({ title: 'Swan Lake', venue: 'London Coliseum', category: 'west-end', previewsStartDate: '2027-09-21T15:33:38+00:00', closingDate: '2027-09-25T15:33:38+00:00' }, existing);
  assert.equal(r.isDuplicate, true);
  const otherRun = checkForDuplicate({ title: 'Swan Lake', venue: 'London Coliseum', category: 'west-end', previewsStartDate: '2028-01-10', closingDate: '2028-01-20' }, existing);
  assert.equal(otherRun.isDuplicate, false, 'a later Swan Lake at the same house is a new production');
  const { isSameRunTrailingTitle } = require('../../scripts/lib/show-duplicate-detection.js');
  const run = { venue: 'Donmar Warehouse', previewsStartDate: '2027-01-01', closingDate: '2027-02-01' };
  assert.equal(isSameRunTrailingTitle({ ...run, title: 'Hamlet' }, { ...run, title: 'Young Hamlet' }), false, 'one short word is too little');
});

test('the TodayTix London reader leaves out a tour stop, and so does its LondonTheatre.co.uk copy (BRO-9840)', async () => {
  const row = (id, name, venue) => ({ id, name, displayName: name, venue, category: { name: 'Plays' }, subcategories: [{ name: 'Off West End' }], startDate: '2027-01-07', endDate: '2027-01-16' });
  const rows = [row(1, 'The Mousetrap - Northampton', 'Royal & Derngate Northampton'), row(2, 'Private Jones', 'Southwark Playhouse Elephant')];
  const address = { 1: { city: 'Northampton', zip: 'NN1 1DP' }, 2: { city: 'London', zip: 'SE11 4RX' } };
  const verdicts = new Map();
  const got = await d.fetchShowsFromTodayTixLondon({
    readPage: async () => ({ data: rows, pagination: { total: rows.length } }),
    readShow: async (id) => ({ theater: { address: address[id] } }),
    verdicts,
  });
  assert.deepEqual(got.map(s => s.title), ['Private Jones']);
  const lt = [{ title: 'The Mousetrap', ltTodayTixId: '1' }, { title: 'Private Jones', ltTodayTixId: '2' }];
  assert.deepEqual(d.dropTodayTixNonTheatreLtRows(lt, verdicts).map(s => s.title), ['Private Jones']);
});
