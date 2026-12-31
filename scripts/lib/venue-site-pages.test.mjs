import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  venueInfoSite, guessedVenueSites, venueSitesForShow, pageNames, isSiteRoot, serpTurnOrder, searchedVenueSites, listingOnlyShows, rotateByDay,
} = require('./venue-site-pages.js');
const { discoverVenueWebsitePage, linksNamingShow } = require('../enrich-fallback-ticket-links.js');

const venueInfo = { venues: {
  'london/london-palladium': { name: 'London Palladium', fields: { website: 'https://lwtheatres.co.uk/theatres/the-london-palladium/' } },
  'london/gillian-lynne-theatre': { name: 'Gillian Lynne Theatre', fields: { website: 'https://lwtheatres.co.uk/theatres/gillian-lynne/' } },
  'london/london-coliseum': { name: 'London Coliseum', fields: { website: 'https://londoncoliseum.org/' } },
  'london/unicorn-theatre': { name: 'Unicorn Theatre', fields: { website: 'https://unicorntheatre.com/' } },
} };
const cinderella = { id: 'cinderella-west-end-2026', title: 'Cinderella', venue: 'The London Palladium', category: 'west-end', openingDate: '2026-12-17' };
const nutcracker = { id: 'nutcracker-west-end-2026', title: 'Nutcracker', venue: 'London Coliseum', category: 'west-end', openingDate: '2026-12-10' };
const cult = { id: 'cult-of-love-regional-2026', title: 'Cult of Love', venue: 'Round House Theatre, Bethesda, MD', category: 'regional', openingDate: '2026-11-25' };

const site = (pages) => ({
  fetchText: async (u) => pages[u] || null,
  fetchStatusFn: async (u) => ({ status: pages[u] ? 200 : 404 }),
  log: () => {},
});

test('BRO-7976: a researched venue website is used, scoped to the show\'s market', () => {
  assert.equal(venueInfoSite(nutcracker, venueInfo).host, 'londoncoliseum.org');
  assert.equal(venueInfoSite(nutcracker, venueInfo).shared, false);
  assert.equal(venueInfoSite(cinderella, venueInfo).shared, true);
  // Stockbridge's Unicorn Theatre is not London's.
  assert.equal(venueInfoSite({ title: 'Summer, 1976', venue: 'Unicorn Theatre, Stockbridge, MA', category: 'regional' }, venueInfo), null);
});

test('BRO-7976: spelled hosts need a full name and a city; "Lyric" or "Signature" alone never guess', () => {
  assert.deepEqual(guessedVenueSites(cult).map((s) => [s.host, s.mustNameCity]),
    [['roundhousetheatre.org', 'Bethesda'], ['roundhousetheatre.com', 'Bethesda']]);
  assert.deepEqual(guessedVenueSites({ venue: 'Lyric, Chicago, IL', category: 'regional' }), []);
  assert.deepEqual(guessedVenueSites({ venue: 'Round House Theatre', category: 'regional' }), []);
});

test('BRO-7976: only a front-page officialUrl is worth upgrading', () => {
  assert.equal(isSiteRoot('https://x.org/'), true);
  assert.equal(isSiteRoot('https://x.org/show/a'), false);
  assert.equal(isSiteRoot('https://x.org/?event=3'), false);
  assert.deepEqual(venueSitesForShow({ ...cult, officialUrl: 'https://roundhousetheatre.org/on-stage/cult' }, venueInfo), []);
});

test('BRO-7976: pageNames reads visible text only, whole words', () => {
  assert.equal(pageNames('<p>4545 East-West Hwy, Bethesda, MD</p>', 'Bethesda'), true);
  assert.equal(pageNames('<script>var c="Bethesda"</script><p>x</p>', 'Bethesda'), false);
});

test('BRO-7976: the show page currently linked on the venue site is found', async () => {
  const hit = await discoverVenueWebsitePage(nutcracker, venueSitesForShow(nutcracker, venueInfo), site({
    'https://londoncoliseum.org/': '<a href="/events/nutcracker-2026/">Book</a>',
    'https://londoncoliseum.org/events/nutcracker-2026/': 'ok',
  }));
  assert.deepEqual(hit, { url: 'https://londoncoliseum.org/events/nutcracker-2026/', host: 'londoncoliseum.org' });
});

test('BRO-7976: a spelled site that never names the show\'s city is somebody else\'s', async () => {
  const page = 'https://roundhousetheatre.org/on-stage/cult-of-love/';
  const pages = (city) => ({ 'https://roundhousetheatre.org/': `<p>Round House Theatre, ${city}</p><a href="/on-stage/cult-of-love/">Cult of Love</a>`, [page]: 'ok' });
  assert.equal(await discoverVenueWebsitePage(cult, guessedVenueSites(cult), site(pages('Boulder'))), null);
  assert.equal((await discoverVenueWebsitePage(cult, guessedVenueSites(cult), site(pages('Bethesda')))).url, page);
});

test('BRO-7976: on a site shared by several theatres the page must name this one, else the theatre\'s own page', async () => {
  const page = 'https://lwtheatres.co.uk/whats-on/cinderella/';
  const pages = (v) => ({ 'https://lwtheatres.co.uk/whats-on/': '<a href="/whats-on/cinderella/">Cinderella</a>', [page]: `<p>${v}</p>`, 'https://lwtheatres.co.uk/theatres/the-london-palladium/': 'ok' });
  const sites = venueSitesForShow(cinderella, venueInfo);
  assert.equal((await discoverVenueWebsitePage(cinderella, sites, site(pages('The London Palladium')))).url, page);
  const other = await discoverVenueWebsitePage(cinderella, sites, site(pages('Gillian Lynne Theatre')));
  assert.deepEqual([other.url, other.homepage], ['https://lwtheatres.co.uk/theatres/the-london-palladium/', true]);
});

test('BRO-7976: a spelled site that names the city but not the theatre is refused', async () => {
  const pages = { 'https://roundhousetheatre.org/': '<p>Touring to Bethesda</p><a href="/on-stage/cult-of-love/">x</a>', 'https://roundhousetheatre.org/on-stage/cult-of-love/': 'ok' };
  assert.equal(await discoverVenueWebsitePage(cult, guessedVenueSites(cult), site(pages)), null);
});

test('BRO-7976: a dead researched website is never stored as the button', async () => {
  assert.equal(await discoverVenueWebsitePage(nutcracker, venueSitesForShow(nutcracker, venueInfo), site({})), null);
});

test('BRO-7976: link text never overrules the twin or old-season guards', async () => {
  const sites = venueSitesForShow(nutcracker, venueInfo);
  const home = 'https://londoncoliseum.org/';
  const run = async (html, extra = {}) => (await discoverVenueWebsitePage(nutcracker, sites, site({ [home]: html, ...extra })))?.url;
  assert.equal(await run('<a href="/events/nutcracker/">Nutcracker</a><a href="/events/nutcracker-2/">Matinee</a>', { [`${home}events/nutcracker/`]: 'ok' }), home);
  assert.equal(await run('<a href="/2019/ballet/">Nutcracker</a>', { [`${home}2019/ballet/`]: 'ok' }), home);
  assert.equal(await run('<a href="/news/ballet/">Nutcracker</a>', { [`${home}news/ballet/`]: 'ok' }), home);
  assert.equal(await run('<a href="/event?id=42">Nutcracker</a>', { [`${home}event`]: 'ok' }), home);
  assert.equal(await run('<a href="/whats-on/">Nutcracker</a>', { [`${home}whats-on/`]: 'ok' }), home);
  assert.equal(await run('<a href="/events/ballet/">Nutcracker</a>', { [`${home}events/ballet/`]: 'ok' }), `${home}events/ballet/`);
});

test('BRO-7976: a page this phase stored is re-read and corrected; pages set elsewhere are left alone', async () => {
  const home = 'https://londoncoliseum.org/';
  const stored = { ...nutcracker, officialUrl: `${home}events/old/`, officialUrlSource: 'venue-site:londoncoliseum.org' };
  const sites = venueSitesForShow(stored, venueInfo);
  const listing = { [home]: '<a href="/events/nutcracker-2026/">Book</a>', [`${home}events/nutcracker-2026/`]: 'ok' };
  assert.equal((await discoverVenueWebsitePage(stored, sites, site(listing))).url, `${home}events/nutcracker-2026/`);
  assert.deepEqual(await discoverVenueWebsitePage(stored, sites, site({ [home]: 'x' })), { url: home, host: 'londoncoliseum.org', homepage: true });
  assert.equal(await discoverVenueWebsitePage(stored, sites, site({ [home]: 'x', [`${home}events/old/`]: 'ok' })), null);
  assert.deepEqual(venueSitesForShow({ ...stored, officialUrlSource: undefined }, venueInfo), []);
  // A show's own site is not the venue's.
  assert.deepEqual(venueSitesForShow({ title: 'Stick Man', venue: 'Bloomsbury Theatre', category: 'off-west-end', officialUrl: 'https://stickmanonstage.com/' }, venueInfo), []);
});

test('BRO-7976: no page found never replaces an officialUrl the show already has', async () => {
  const show = { ...nutcracker, officialUrl: 'https://londoncoliseum.org/' };
  assert.equal(await discoverVenueWebsitePage(show, venueSitesForShow(show, venueInfo), site({})), null);
});

test('BRO-7976: link text that is exactly the title names the show; a longer title or another site does not', () => {
  const show = { title: 'The Death of Meyerhold' };
  const u = 'https://shotgunplayers.org/';
  assert.deepEqual(linksNamingShow('<a href="/show/meyerhold/"><b>The Death of Meyerhold</b></a>', u, show), ['https://shotgunplayers.org/show/meyerhold/']);
  assert.deepEqual(linksNamingShow('<a href="/show/x/">The Death of Meyerhold: A Reading</a>', u, show), []);
  assert.deepEqual(linksNamingShow('<a href="https://other.org/m/">The Death of Meyerhold</a>', u, show), []);
});

test('BRO-7976: paid searches go to no-button shows first and one slot in ten to tours (Dec 22: 9 of 10 went to tours)', () => {
  const mk = (n, p, extra) => Array.from({ length: n }, (_, i) => ({ id: `${p}${i}`, ...extra }));
  const targets = [...mk(39, 't', { category: 'tour' }), ...mk(22, 'n', { category: 'regional' }), ...mk(37, 'o', { category: 'regional', officialUrl: 'https://x.org/' })];
  const seen = new Set();
  for (let day = 20000; day < 20060; day++) {
    const ids = serpTurnOrder(targets, 10, day).map((s) => s.id);
    assert.equal(ids.length, 10);
    assert.equal(new Set(ids).size, 10);
    assert.equal(ids.filter((i) => i[0] === 'n').length, 7);
    assert.equal(ids.filter((i) => i[0] === 't').length, 1);
    ids.forEach((i) => seen.add(i));
  }
  assert.equal([...seen].filter((i) => i[0] === 'n').length, 22, 'every no-button show gets a turn');
  assert.equal([...seen].filter((i) => i[0] === 'o').length, 37, 'every official-page show gets a turn');
  assert.equal([...seen].filter((i) => i[0] === 't').length, 39, 'every tour gets a turn');
  assert.equal(serpTurnOrder(mk(5, 't', { category: 'tour' }), 10, 3).length, 5);
  assert.equal(serpTurnOrder(targets, 0, 3).length, 0);
});

const alice = { id: 'alice-formerly-of-wonderland-regional-2026', title: 'Alice, Formerly of Wonderland', venue: 'TheatreWorks Silicon Valley, Palo Alto, CA', category: 'regional', openingDate: '2026-12-06' };
const ALICE_URL = 'https://theatreworks.org/mainstage/alice-formerly-of-wonderland/';

test('BRO-9840: a search supplies the theatre\'s own host, never another organisation\'s', () => {
  assert.deepEqual(searchedVenueSites([{ url: ALICE_URL }, { link: ALICE_URL }], alice).map((s) => [s.host, s.known]), [['theatreworks.org', false]]);
  for (const url of ['https://theatre.org/x', 'https://theatreworksusa.org/x', 'https://theatreworks.eventbrite.com/x', 'https://theatreworks.tickets/x', null]) {
    assert.deepEqual(searchedVenueSites([{ url }], alice), [], String(url));
  }
  assert.deepEqual(searchedVenueSites([{ url: ALICE_URL }], { ...alice, venue: 'TheatreWorks' }), [], 'no city to check the site against');
});

test('BRO-9840: a searched site must name theatre and city and link the show now', async () => {
  const link = `<a href="${ALICE_URL}">Alice, Formerly of Wonderland</a>`;
  const at = (home) => discoverVenueWebsitePage(alice, searchedVenueSites([{ url: ALICE_URL }], alice), site({ 'https://theatreworks.org/': home, [ALICE_URL]: '<h1>Alice</h1>' }));
  assert.deepEqual(await at(`<p>TheatreWorks Silicon Valley, Palo Alto</p>${link}`), { url: ALICE_URL, host: 'theatreworks.org' });
  assert.equal(await at(`<p>TheatreWorks, Colorado Springs</p>${link}`), null, 'another theatre');
  assert.equal(await at('<p>TheatreWorks Silicon Valley, Palo Alto</p>'), null, 'an old page the site no longer links');
});

test('BRO-9840: the ticket search asks for Google\'s opaque links to be resolved', () => {
  const src = fs.readFileSync(new URL('../enrich-fallback-ticket-links.js', import.meta.url), 'utf8');
  assert.match(src, /serpQuery\(query, \{[^}]*resolveOpaque: true, hiddenSites \}/);
  assert.match(src, /searchedVenueSites\(\[\.\.\.results, \.\.\.hiddenSites/);
  const chain = fs.readFileSync(new URL('./url-discovery.js', import.meta.url), 'utf8');
  assert.match(chain.slice(chain.indexOf('async function serpQuery(')), /resolveOpaque: options\.resolveOpaque === true/);
});

test('BRO-10359: a house name carrying its town or "Company" also spells the name its own site uses (Frozen, Marriott Theatre)', () => {
  const hosts = (venue) => guessedVenueSites({ venue, category: 'regional' }).map((s) => s.host);
  assert.ok(hosts('Marriott Lincolnshire Theatre, Lincolnshire, IL').includes('marriotttheatre.com'));
  assert.ok(hosts('Huntington Theatre Company, Boston, MA').includes('huntingtontheatre.org'));
  // The page must still name the town, and the house by the name the site uses.
  const s = guessedVenueSites({ venue: 'Marriott Lincolnshire Theatre, Lincolnshire, IL', category: 'regional' }).find((x) => x.host === 'marriotttheatre.com');
  assert.deepEqual([s.mustNameCity, s.mustNameVenue], ['Lincolnshire', 'Marriott Theatre']);
  // A town that opens or ends the name is part of it: what is left would be anybody's.
  assert.deepEqual(hosts('Olney Theatre Center, Olney, MD'), ['olneytheatrecenter.org', 'olneytheatrecenter.com', 'olneytheatre.org', 'olneytheatre.com']);
  assert.ok(!hosts('The Olney Theatre Center, Olney, MD').includes('theatrecenter.org'));
  assert.deepEqual(hosts('Berkeley Repertory Theatre, Berkeley, CA'), ['berkeleyrepertorytheatre.org', 'berkeleyrepertorytheatre.com']);
  assert.ok(!hosts('Lyric Stage Company of Boston, Boston, MA').includes('lyricstagecompanyof.org'));
});

test('BRO-10359: a show whose only button is a TodayTix listing gets the theatre\'s page before the listing stops selling', () => {
  const show = { id: 'frozen', status: 'open', ticketLinks: [] };
  const listed = { frozen: { onSale: true, url: 'https://www.todaytix.com/x' } };
  assert.deepEqual(listingOnlyShows([show], listed).map((s) => s.id), ['frozen']);
  assert.deepEqual(listingOnlyShows([{ ...show, officialUrl: 'https://a.org/frozen' }], listed), []);
  assert.deepEqual(listingOnlyShows([{ ...show, status: 'closed' }], listed), []);
  assert.deepEqual(listingOnlyShows([show], { frozen: { onSale: false } }), []); // the no-button list has it
  const src = fs.readFileSync(new URL('../enrich-fallback-ticket-links.js', import.meta.url), 'utf8');
  // Both free phases read these shows, after the no-button ones; the paid search list never gets them.
  assert.match(src, /targets\.filter\(hasPageToRead\)\s*\.concat\(listingOnly\.filter\(hasPageToRead\)\.slice\(0, 2\)\)/);
  assert.match(src, /const siteAll = targets\.concat\(listingOnly\)/);
  assert.equal((src.match(/listingOnly\b/g) || []).length, 4, 'a new use of this list needs a look: it must not reach the paid search');
  assert.match(src, /spare\.has\(show\) \? 1 : 0/);
  assert.deepEqual([rotateByDay([1, 2, 3], 4), rotateByDay([], 4)], [[2, 3, 1], []]);
});
