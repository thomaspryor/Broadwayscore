// Art and re-matching for critics'-list entries with no show page (BRO-9357).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { rematchEntries, isProductionPageFor, titleNamesShow, findEntryArt, pageTitle, ogImage } = require('./collection-entry-art.js');
const { matchShowId, artDue, ambiguousTitle } = require('../discover-collection-lists.js');
const { tallyCollection } = require('./collection-tally.js');

const SHOWS = [
  { id: 'the-family-dog-off-broadway-2026', title: 'The Family Dog', category: 'off-broadway', openingDate: '2026-10-01' },
  { id: 'othello-a', title: 'Othello', category: 'off-broadway', openingDate: '2026-05-03' },
  { id: 'othello-b', title: 'Othello', category: 'off-broadway', openingDate: '2026-11-07' },
];

test('a show added after its list links on the next run, and drops saved art', () => {
  const lists = [{ entries: [
    { title: 'The Family Dog', showId: null, image: '/images/collections/x/the-family-dog.jpg', imageSource: 'u' },
    { title: 'Othello', showId: null },
    { title: 'Derangements', showId: null },
  ] }];
  assert.equal(rematchEntries(lists, matchShowId, SHOWS, 2026), 1);
  assert.equal(lists[0].entries[0].showId, 'the-family-dog-off-broadway-2026');
  assert.equal(lists[0].entries[0].image, undefined);
  assert.equal(lists[0].entries[1].showId, null, 'two Othellos stay unmatched');
  assert.equal(rematchEntries(lists, matchShowId, SHOWS, 2026), 0, 'nothing more to link');
});

test('Playbill production page check reads the page title, name and year', () => {
  assert.ok(isProductionPageFor('Derangements (Off-Broadway, Wild Project, 2026) | Playbill', 'Derangements', 2026));
  assert.ok(isProductionPageFor('Fallen Angels (Broadway, Todd Haimes Theatre, 2026) - Playbill', 'Fallen Angels', 2026));
  assert.ok(isProductionPageFor('The Family Dog (Off-Broadway, 2026)', 'Family Dog', 2026));
  assert.ok(!isProductionPageFor('Derangements (Off-Broadway, Wild Project, 2019) | Playbill', 'Derangements', 2026), 'wrong year');
  assert.ok(!isProductionPageFor('Hildegard (Los Angeles, LA Opera, 2026)', 'Hildegard', 2026), 'not New York');
  assert.ok(!isProductionPageFor('Derangements and Other Plays (Off-Broadway, 2026)', 'Derangements', 2026), 'other title');
  assert.ok(!isProductionPageFor('Lineup Revealed for Summerworks Festival', 'Derangements', 2026), 'article, not a production');
});

test('a page title must name the show as a phrase', () => {
  assert.ok(titleNamesShow('GUAC | Ars Nova', 'Guac'));
  assert.ok(titleNamesShow('Derangements - TDF', 'Derangements'));
  assert.ok(titleNamesShow('Tickets for Time Passes (for Ellen Brody)', 'Time Passes'));
  assert.ok(!titleNamesShow('Guacamole Night | Venue', 'Guac'));
  assert.ok(!titleNamesShow('Season 2026: Edward, Guac and more', 'Guac'), 'one-word title must lead the page title');
  assert.ok(!titleNamesShow('', 'Guac'));
});

test('art is due once per title, never for matched or already-art rows, and a miss waits a week', () => {
  const lists = [
    { entries: [{ title: 'Guac' }, { title: 'Derangements', image: '/images/collections/s/d.jpg' }, { title: 'X', showId: 'x' }] },
    { entries: [{ title: 'guac' }, { title: 'Edward' }, { title: 'Hildegard' }] },
  ];
  const tried = { edward: '2026-12-12', hildegard: '2026-12-01' };
  assert.deepEqual(artDue(lists, tried, '2026-12-15', 7).map(e => e.title), ['Guac', 'Hildegard']);
});

function fakeFetch(pages) {
  return async url => { if (!(url in pages)) throw new Error('404'); return { content: pages[url] }; };
}

test('a non-Playbill page needs the New York check and the image check before its art is used', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'art-'));
  const page = '<html><head><title>Hildegard | LA Opera</title><meta property="og:image" content="https://127.0.0.1:1/x.jpg"></head><body>2026</body></html>';
  const serpQuery = async q => (/Playbill/.test(q) ? [] : [{ url: 'https://www.laopera.org/hildegard', title: 'Hildegard | LA Opera' }]);
  let imageChecked = false;
  const got = await findEntryArt({
    title: 'Hildegard', year: 2026, slug: 's', root, serpQuery,
    fetchPage: fakeFetch({ 'https://www.laopera.org/hildegard': page }),
    verify: async () => { imageChecked = true; return true; },
    checkPage: async () => false, // another city's run
  });
  assert.ok(got.reason, 'no art taken from another city');
  assert.equal(imageChecked, false, 'never downloads art for a rejected page');
  const none = await findEntryArt({ title: 'Hildegard', year: 2026, slug: 's', root, serpQuery, fetchPage: fakeFetch({}) });
  assert.match(none.error, /no page or image check/, 'no checks configured is an error, retried next run');
});

test('search down is an error (retried), not a week-long miss; a bad candidate does not stop the next', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'art-'));
  const checks = { verify: async () => true, checkPage: async () => true };
  const down = await findEntryArt({ title: 'Guac', year: 2026, slug: 's', root, serpQuery: async () => null, fetchPage: fakeFetch({}), ...checks });
  assert.ok(down.error && !down.reason);
  const pages = {
    'https://playbill.com/production/a': '<title>Guac (Off-Broadway, Ars Nova, 2026)</title><meta property="og:image" content="https://127.0.0.1:1/broken.jpg">',
  };
  const serpQuery = async q => (/Playbill/.test(q)
    ? [{ url: 'https://playbill.com/production/a' }, { url: 'https://playbill.com/production/missing' }]
    : [{ url: 'https://arsnova.org/guac', title: 'Guac | Ars Nova' }]);
  let checkedPage = false;
  const got = await findEntryArt({ title: 'Guac', year: 2026, slug: 's', root, serpQuery, fetchPage: fakeFetch(pages), verify: async () => true, checkPage: async () => { checkedPage = true; return true; } });
  assert.ok(got.reason, 'a checked miss');
  assert.equal(checkedPage, false, 'the venue page 404s; the failed Playbill image download did not throw out early');
});

test('a title two of our shows share gets no art', () => {
  assert.equal(ambiguousTitle('Othello', SHOWS, 2026), true);
  assert.equal(ambiguousTitle('Derangements', SHOWS, 2026), false);
  assert.equal(ambiguousTitle('The Family Dog', SHOWS, 2026), false);
});

test('page helpers read title and og:image', () => {
  const html = '<title>Derangements &amp; Co</title><meta content="https://a/b.jpg?x=1&amp;y=2" property="og:image">';
  assert.equal(pageTitle(html), 'Derangements & Co');
  assert.equal(ogImage(html), 'https://a/b.jpg?x=1&y=2');
});

test('the tally carries saved art only for rows with no show page', () => {
  const { rows } = tallyCollection([
    { id: 'a', outlet: 'A', ranked: false, entries: [{ title: 'Derangements', image: '/images/collections/s/derangements.jpg' }, { title: 'Hamlet', showId: 'hamlet', image: '/images/collections/s/hamlet.jpg' }] },
    { id: 'b', outlet: 'B', ranked: false, entries: [{ title: 'Guac', image: 'https://evil.example/x.jpg' }] },
  ]);
  const by = Object.fromEntries(rows.map(r => [r.title, r.image]));
  assert.equal(by.Derangements, '/images/collections/s/derangements.jpg');
  assert.equal(by.Hamlet, null, 'show page art wins');
  assert.equal(by.Guac, null, 'only our own saved files');
});
