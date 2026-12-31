import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { reconcileFeedItems } = require('./outlet-feed-reconcile.js');
const london = { id: 'london', title: 'A Christmas Carol', category: 'west-end', market: 'west-end', venue: 'The Old Vic', openingDate: '2026-11-24', status: 'open' };
const us = { id: 'us', title: 'A Christmas Carol', category: 'regional', market: 'regional', venue: 'Goodman Theatre', openingDate: '2026-11-24', status: 'open' };
const choir = { id: 'choir', title: 'The Choir of Man', category: 'off-west-end', market: 'west-end', venue: 'Arts Theatre', openingDate: '2026-11-24', status: 'open' };
const sharedHouses = [
  { venue: 'Lyceum Theatre', title: 'Oh, Mary!', londonTitle: 'The Lion King' },
  { venue: 'Lyric Theatre', title: 'Harry Potter and the Cursed Child', londonTitle: 'Hadestown' },
].flatMap(({ venue, title, londonTitle }, index) => [
  { ...us, id: `broadway-${index}`, category: 'broadway', venue, title },
  { ...london, id: `london-${index}`, venue, title: londonTitle },
]);
const shows = [london, us, choir, ...sharedHouses];
process.on('exit', require('./shows-json-fixture.js').useShowsFixture(shows));
require('./show-names').setPressNameShows(shows);
const run = (item) => reconcileFeedItems({ activeShows: shows, targetShows: shows, items: [item], nowMs: Date.parse('2026-12-01'), windowDays: 60 }).gaps;
test('a named London house does not create a US gap', () => {
  const gaps = run({ url: 'https://example.org/carol', headline: 'A Christmas Carol, Old Vic review - a Christmas show', publishDate: '2026-11-25' });
  assert.ok(gaps.some(g => g.showId === 'london'));
  assert.ok(!gaps.some(g => g.showId === 'us'));
});
test('a post-show Q&A announcement is not a review gap', () => {
  const gaps = run({ url: 'https://example.org/choir', headline: 'The Choir of Man announces post-show Q&A', publishDate: '2026-11-25' });
  assert.equal(gaps.length, 0);
});
test('a legitimate review and an unnamed production remain eligible', () => {
  assert.ok(run({ url: 'https://example.org/choir-review', headline: 'Review: The Choir of Man', publishDate: '2026-11-25' }).some(g => g.showId === 'choir'));
  assert.ok(run({ url: 'https://example.org/carol-review', headline: 'A Christmas Carol review', publishDate: '2026-11-25' }).some(g => g.showId === 'us'));
});

for (const broadway of sharedHouses.filter(s => s.category === 'broadway')) {
  for (const headline of [
    `${broadway.title} review at the ${broadway.venue}`,
    `${broadway.title}, ${broadway.venue} review`,
  ]) {
    for (const articleOn of ['broadway', 'west-end']) {
      test(`shared house keeps ${headline} (leading "The" on ${articleOn})`, () => {
        const pool = shows.map(s => s.venue === broadway.venue && s.category === articleOn
          ? { ...s, venue: `The ${s.venue}` } : s);
        const result = reconcileFeedItems({
          activeShows: pool, targetShows: pool,
          items: [{ url: 'https://example.org/shared-house', headline, publishDate: '2026-11-25' }],
          nowMs: Date.parse('2026-12-01'), windowDays: 60,
        });
        assert.deepEqual(result.gaps.map(g => g.showId), [broadway.id]);
      });
    }
  }
}

test('a UK outlet review counts against a US show only when it names that production', () => {
  const { reconcileFeedItems, ukOnlyOutletIds } = createRequire(import.meta.url)('./outlet-feed-reconcile.js');
  const nowMs = Date.parse('2026-12-20');
  const show = { id: 'carol-goodman', title: 'A Christmas Carol', category: 'regional', city: 'chicago-il', venue: 'Goodman Theatre, Chicago, IL', status: 'open', openingDate: '2026-12-15' };
  const ukShow = { ...show, id: 'carol-uk', city: undefined, venue: 'Lowry' };
  const registry = { outlets: { hub: { region: 'london' }, dual: { region: 'london', isDualMarket: true }, trib: { region: 'chicago' } } };
  const ukOnlyOutlets = ukOnlyOutletIds(registry);
  assert.deepEqual([...ukOnlyOutlets], ['hub']);
  assert.deepEqual([...ukOnlyOutletIds({ a: { domain: 'x.co.uk' }, b: { domain: 'x.com' }, c: { domain: 'y.co.uk', region: 'chicago' } })], ['a']);
  const run = (outletId, headline, target = show) => reconcileFeedItems({ activeShows: [target], targetShows: [target], nowMs, ukOnlyOutlets,
    items: [{ outletId, url: `https://example.com/${headline.replace(/\W+/g, '-').toLowerCase()}`, headline, publishDate: '2026-12-18' }] }).gaps.length;
  assert.equal(run('hub', 'A Christmas Carol, The Lowry review'), 0);
  assert.equal(run('hub', 'A Christmas Carol at the Goodman review'), 1);
  assert.equal(run('hub', 'A Christmas Carol review, Chicago'), 1);
  assert.equal(run('trib', 'A Christmas Carol review'), 1);
  assert.equal(run('dual', 'A Christmas Carol review'), 1);
  assert.equal(run('hub', 'A Christmas Carol, The Lowry review', ukShow), 1);
  // Neutral URL, so only the bracketed headline can name the house.
  assert.equal(reconcileFeedItems({ activeShows: [show], targetShows: [show], nowMs, ukOnlyOutlets, items: [{ outletId: 'hub', url: 'https://example.com/carol', headline: 'A Christmas Carol (Goodman) review', publishDate: '2026-12-18' }] }).gaps.length, 1);
  const booth = { ...show, id: 'b', category: 'broadway', city: undefined, venue: 'Bernard B. Jacobs Theatre' };
  assert.equal(run('hub', 'A Christmas Carol review at the Jacobs', booth), 1);
  assert.equal(run('hub', 'A Christmas Carol review', booth), 0);
  assert.equal(reconcileFeedItems({ activeShows: [booth], targetShows: [booth], nowMs, ukOnlyOutlets, items: [{ outletId: 'hub', url: 'https://example.com/carol', headline: 'A Christmas Carol review', description: 'A stunning night on Broadway', publishDate: '2026-12-18' }] }).gaps.length, 1);
  const paperMill = { ...show, id: 'p', city: undefined, venue: 'Paper Mill Playhouse, Millburn, NJ' };
  assert.equal(run('hub', 'A Christmas Carol, The Lowry review', paperMill), 0);
  assert.equal(run('hub', 'A Christmas Carol review in Millburn', paperMill), 1);
});
