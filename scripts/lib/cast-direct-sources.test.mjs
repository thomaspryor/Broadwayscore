// BRO-10240: casts read from pages we already know, without a search engine. Each case is a real page
// that gave, or nearly gave, a show the wrong cast (names shortened, no page text copied).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const d = require('./cast-direct-sources');
const { scoreSerpResult, validateCastPageContext } = require('./cast-extraction-guards');
const { processShow, castFromKnownPages } = require('../backfill-cast-web');

const recent = new Date(Date.now() - 20 * 864e5).toISOString().slice(0, 10);
const year = recent.slice(0, 4);
const show = (o) => ({ id: 'x', title: 'Mother Russia', venue: 'Hampstead Theatre', category: 'off-west-end', status: 'open', openingDate: recent, ...o });
const page = (title, body) => `<html><head><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;
const collect = async (s, pages, extra = {}) => {
  const out = []; const asked = [];
  for await (const p of d.directCastPages(s, { fetchHtml: async (u) => { asked.push(u); return pages[u] ?? null; }, ...extra })) out.push(p);
  return { out, asked };
};

test('finds the show page on the theater site and returns the cast part, with no search engine', async () => {
  const home = 'https://www.hampsteadtheatre.com/';
  const own = 'https://www.hampsteadtheatre.com/production/mother-russia/';
  const venueInfo = { venues: { h: { name: 'Hampstead Theatre', fields: { website: home } } } };
  const { out, asked } = await collect(show(), {
    [home]: page('Hampstead Theatre', '<a href="/production/mother-russia/">Mother Russia</a><a href="/production/other/">Other</a>'),
    [own]: page('Mother Russia | Hampstead Theatre', '<h2>Cast</h2><p>Ann Lee</p><p>Dmitri</p><p>Bo Cy</p><p>Evgeny</p>'),
  }, { venueInfo });
  assert.equal(out[0].url.replace(/\/$/, ''), own.replace(/\/$/, ''));
  assert.match(out[0].excerpt, /Ann Lee/);
  assert.ok(!asked.some((u) => /google|bing/.test(u)));
});

test('a TodayTix page for the same title at another theater is refused (Peter Pan, Polka vs New Wimbledon)', () => {
  const s = show({ title: 'Peter Pan', venue: 'Polka Theatre' });
  const p = { url: 'https://www.todaytix.com/london/shows/48725-peter-pan-pantomime', kind: 'todaytix', heading: 'Peter Pan tickets', text: 'Venue New Wimbledon Theatre Cast list: A B (Hook)' };
  assert.equal(d.checkDirectPage(p, s).reason, 'venue-not-named');
  assert.equal(d.checkDirectPage({ ...p, text: p.text.replace('New Wimbledon', 'Polka') }, s).ok, true);
});

test('SeatPlan is refused for a long run or a second run at the same theater (Cursed Child kept its old cast)', () => {
  const s = show({ title: 'Harry Potter and the Cursed Child', venue: 'Palace Theatre' });
  const p = { url: 'https://seatplan.com/london/harry-potter-and-the-cursed-child-tickets/', kind: 'seatplan', heading: 'Harry Potter and the Cursed Child', text: 'at the Palace Theatre. Cast' };
  assert.equal(d.checkDirectPage(p, s, [s]).ok, true);
  const earlier = { id: 'old', title: 'Harry Potter and the Cursed Child', venue: 'Palace Theatre' };
  assert.equal(d.checkDirectPage(p, s, [s, earlier]).reason, 'may-describe-earlier-run');
  assert.equal(d.checkDirectPage(p, { ...s, openingDate: '2020-01-01' }, [s]).reason, 'may-describe-earlier-run');
});

test('a page about an earlier year is refused', () => {
  const s = show({ title: 'Room on the Broom', venue: 'Lyric Theatre' });
  const p = { url: 'https://x.co.uk/room-on-the-broom', kind: 'venue', heading: 'Room on the Broom', text: 'Lyric Theatre from 22 November 2019 to 5 January 2020. Cast' };
  assert.equal(d.checkDirectPage(p, s).reason, 'earlier-year');
  assert.equal(d.checkDirectPage({ ...p, text: `Lyric Theatre from 22 November ${year}. Cast` }, s).ok, true);
});

test('an annual show: last season\'s page is refused by the year in its address', () => {
  const s = show({ title: 'Cinderella', venue: 'Lyric Hammersmith Theatre', openingDate: '2026-11-21' });
  const p = (y) => ({ url: `https://lyric.co.uk/shows/cinderella-${y}/`, kind: 'venue', heading: 'Cinderella', text: 'Lyric Hammersmith. Sat 23 Nov - Sun 5 Jan. Cast: Ann Lee' });
  assert.equal(d.checkDirectPage(p(2019), s).ok, false);
  assert.equal(d.checkDirectPage(p(2026), s).ok, true);
  assert.equal(d.checkDirectPage({ ...p(2026), url: 'https://lyric.co.uk/shows/production-history/2020s/2627/cinderella/' }, s).ok, true);
});

test('resellers, Wikipedia and press links stored on a show are not theater pages', () => {
  const urls = ['https://en.wikipedia.org/wiki/Mother_Russia', 'https://www.stubhub.com/mother-russia-tickets/1', 'https://www.broadwayworld.com/shows/mother-russia'];
  assert.deepEqual(d.castSeeds(show({ ticketLinks: urls.map((url) => ({ url })) }), null).pages, []);
});

test('the daily cron in the workflow is the one its shell test matches, and it runs --direct-only with no limit', async () => {
  const { readFileSync } = await import('node:fs');
  const y = readFileSync(new URL('../../.github/workflows/backfill-cast-web.yml', import.meta.url), 'utf8');
  const m = y.match(/github\.event\.schedule \}\}" = "([^"]+)" \]; then\n([\s\S]*?)\n\s+elif/);
  assert.ok(y.includes(`- cron: '${m[1]}'`));
  assert.match(m[2], /^\s*FLAGS="--direct-only"$/);
});

test('one-word titles need a whole heading part', () => {
  assert.equal(d.namesShow('Pride | Bridge Theatre', 'Pride - Bridge Theatre'), true);
  assert.equal(d.namesShow('Pride and Prejudice | Bridge Theatre', 'Pride - Bridge Theatre'), false);
  assert.equal(d.namesShow("Matthew Bourne's Cinderella", 'Cinderella'), false);
  assert.equal(d.namesShow('Adults Only Dick Whittington', 'Adults Only'), true);
});

test('press: only cast announcements about this show count', () => {
  const row = (t) => ({ link: `https://www.whatsonstage.com/news/${encodeURIComponent(t)}/`, title: { rendered: t } });
  const body = JSON.stringify([
    'Pride musical announces full Bridge Theatre company', 'Pride review', 'London Pride cast announced for summer', 'Interview: the star of Pride',
  ].map(row));
  assert.deepEqual(d.pressArticles(body, show({ title: 'Pride - Bridge Theatre' })).map((a) => a.heading), ['Pride musical announces full Bridge Theatre company']);
  assert.deepEqual(d.pressArticles('<html>blocked</html>', show()), []);
});

test('press: the article page is read, since the site API returns only a stub', async () => {
  const s = show({ title: 'Ceilidh! The Musical', venue: 'Shoreditch Town Hall' });
  const link = 'https://www.whatsonstage.com/news/ceilidh_1/';
  const api = d.pressSearchUrl(d.PRESS_SEARCH.london[0], s);
  const { out } = await collect(s, {
    [api]: JSON.stringify([{ link, title: { rendered: 'Ceilidh musical announces casting' } }]),
    [link]: page('Ceilidh musical announces casting', `<p>October ${year}. At Shoreditch Town Hall, Ann Lee plays Euna.</p>`),
  });
  assert.equal(out.length, 1);
  assert.match(out[0].excerpt, /Ann Lee/);
});

test('names the page does not print are dropped', () => {
  assert.deepEqual(d.namesPrintedIn([{ name: 'Zoë Rainey' }, { name: 'Made Up' }], 'Cast: Zoe Rainey as Ginny').map((m) => m.name), ['Zoë Rainey']);
});

test('names and roles are tidied: capitals, understudies, long unnamed ensembles', () => {
  assert.deepEqual(d.tidyKnownCast([{ name: 'TYRONE HUNTLEY', role: 'JUDAS' }, { name: 'Kat B', role: 'Ensemble / Tilly' }, { name: 'C D', role: 'Understudy' }]),
    [{ name: 'Tyrone Huntley', role: 'Judas' }, { name: 'Kat B', role: 'Tilly' }]);
  const big = [...Array(20)].map((_, i) => (i < 5 ? { name: `N ${i}`, role: `R${i}` } : { name: `N ${i}` }));
  assert.equal(d.tidyKnownCast(big).length, 5);
});

test('a fuller list replaces a closer one only when they share most names', () => {
  const c = (...n) => ({ cast: n.map((name) => ({ name })) });
  assert.equal(d.betterCast(c('A A', 'B B'), c('A A', 'B B', 'C C', 'D D')).cast.length, 4);
  assert.equal(d.betterCast(c('A A', 'B B'), c('X X', 'Y Y', 'C C', 'D D')).cast.length, 2);
});

test("a show's own stored site is trusted without the theater's name; a look-alike or shared title is not", () => {
  const s = show({ title: 'One Day The Musical', venue: 'Garrick Theatre', category: 'west-end', officialUrl: 'https://onedaymusical.com/' });
  const own = (row) => ({ ownSite: d.isStoredOwnSite('https://www.onedaymusical.com/cast', row) });
  assert.equal(validateCastPageContext('Cast: Ann Lee', s, [s], own(s)).ok, true);
  assert.equal(validateCastPageContext('Cast: Ann Lee', s, [s]).ok, false);
  assert.equal(own({ ...s, officialUrl: null }).ownSite, false);
  assert.equal(validateCastPageContext('Cast: Ann Lee', s, [s, { ...s, id: 'y', venue: 'Elsewhere' }], own(s)).ok, false);
});

test('social sites never take a search slot', () => {
  for (const h of ['www.facebook.com', 'reddit.com', 'www.instagram.com', 'x.com']) {
    assert.equal(scoreSerpResult({ url: `https://${h}/mother-russia-cast`, title: 'Mother Russia cast' }, show()).score, -Infinity);
  }
  assert.ok(scoreSerpResult({ url: 'https://phoenix.com/mother-russia-cast', title: 'Mother Russia cast' }, show()).score > -Infinity);
});

test('known pages are tried before any search; direct-only finds nothing without stamping the show empty', async () => {
  const searchCast = () => { throw new Error('searched'); };
  const known = { fetchFailed: false, cast: [{ name: 'A B' }], sourceUrl: 'u', direct: true };
  assert.equal(await processShow(show(), [], { searchCast, castFromKnownPages: async () => known }), known);
  const none = await processShow(show(), [], { searchCast, castFromKnownPages: async () => null, directOnly: true });
  assert.deepEqual([none.fetchFailed, none.cast], [true, []]); // fetchFailed is what keeps a show from being stamped
});

test('end to end: a model answer with an invented name saves only the printed ones', async () => {
  const url = 'https://www.todaytix.com/london/shows/1-mother-russia';
  const got = await castFromKnownPages(show({ todaytixUrl: url }), [], {
    venueInfo: null,
    fetchHtml: async (u) => (u === url ? page('Mother Russia tickets', '<p>Cast list: Ann Lee (Katya), Bo Cyrus (Dmitri), Cy Dunn (Evgeny)</p><p>Venue Hampstead Theatre</p>') : null),
    askForCast: async () => [{ name: 'Ann Lee', role: 'Katya' }, { name: 'Bo Cyrus', role: 'Dmitri' }, { name: 'Cy Dunn', role: 'Evgeny' }, { name: 'Judi Dench', role: 'Mother Russia' }],
  });
  assert.deepEqual(got.cast.map((m) => m.name), ['Ann Lee', 'Bo Cyrus', 'Cy Dunn']);
});

test('a closed show never reads known pages: they describe the production on now', async () => {
  let read = 0;
  await processShow(show({ status: 'closed' }), [], { castFromKnownPages: async () => { read++; return null; }, searchCast: async () => [], sleep: async () => {} });
  assert.equal(read, 0);
});

test('press search stops a month after opening, so next year\'s cast of an annual show is not used', () => {
  const now = Date.parse('2027-10-20');
  const url = d.pressSearchUrl(d.PRESS_SEARCH.london[0], show({ title: 'Cinderella', openingDate: '2027-09-20' }), now);
  assert.match(url, /&before=2027-10-20/);
  assert.doesNotMatch(d.pressSearchUrl(d.PRESS_SEARCH.london[0], show({ openingDate: '2024-01-01' }), now), /&before=/);
});

test('a cast page outside the show page, or from an old season, is not followed', async () => {
  const s = show({ title: 'Pride', venue: 'Hampstead Theatre', ticketLinks: [{ url: 'https://www.hampsteadtheatre.com/shows/pride/' }] });
  const { asked } = await collect(s, { 'https://www.hampsteadtheatre.com/shows/pride/': page('Pride | Hampstead Theatre', '<a href="/shows/pride-2019/cast/">Cast</a><a href="/shows/pride/cast/">Cast</a>') });
  assert.ok(asked.some((u) => u.includes('/shows/pride/cast')));
  assert.ok(!asked.some((u) => u.includes('pride-2019')));
});

test('alternates in one part: the first is kept; guest stars taking turns and group roles all stay', () => {
  const two = [{ name: 'Ann Lee', role: 'Cinderella' }, { name: 'Bo Cy', role: 'Cinderella' }, { name: 'C D', role: 'Puppeteer' }, { name: 'E F', role: 'Puppeteer' }];
  assert.deepEqual(d.tidyKnownCast(two).map((m) => m.name), ['Ann Lee', 'C D', 'E F']);
  assert.equal(d.tidyKnownCast(two, 'Different actors will share the role of').length, 4);
});

test("a show's own site that covers its tour needs the theater's name", () => {
  const s = show({ title: 'Stick Man', venue: 'Bloomsbury Theatre' });
  const p = { url: 'https://stickmanonstage.com/', kind: 'own', heading: 'Stick Man', text: 'Stick Man UK tour. Cast: Ann Lee' };
  assert.equal(d.checkDirectPage(p, s).reason, 'site-covers-a-tour');
  assert.equal(d.checkDirectPage({ ...p, text: `${p.text} Bloomsbury Theatre` }, s).ok, true);
});
