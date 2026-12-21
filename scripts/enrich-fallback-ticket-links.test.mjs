import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Requiring the script must NOT trigger a live sweep (require.main guard).
const { probeUrl, isVenueSiteHost } = require('./enrich-fallback-ticket-links.js');

function stub(map) {
  return async (url) => map[url] || { status: 404 };
}

test('probeUrl: 2xx on allowlisted platform host passes', async () => {
  const ok = await probeUrl('https://www.todaytix.com/nyc/shows/1-foo', 1000, stub({
    'https://www.todaytix.com/nyc/shows/1-foo': { status: 200 },
  }));
  assert.equal(ok, true);
});

test('probeUrl: 2xx on non-allowlisted host fails (redirect landed off-allowlist)', async () => {
  const ok = await probeUrl('https://www.todaytix.com/x', 1000, stub({
    'https://www.todaytix.com/x': { status: 302, location: 'https://random-landing.com/promo' },
    'https://random-landing.com/promo': { status: 200 },
  }));
  assert.equal(ok, false);
});

test('probeUrl: follows redirect chain to allowlisted 2xx', async () => {
  const ok = await probeUrl('https://todaytix.com/x', 1000, stub({
    'https://todaytix.com/x': { status: 301, location: 'https://www.todaytix.com/x' },
    'https://www.todaytix.com/x': { status: 200 },
  }));
  assert.equal(ok, true);
});

test('probeUrl: 403 passes only for first-party venue sites', async () => {
  const venue403 = await probeUrl('https://www.marylebonetheatre.com/productions/x', 1000, stub({
    'https://www.marylebonetheatre.com/productions/x': { status: 403 },
  }));
  assert.equal(venue403, true);
  const platform403 = await probeUrl('https://www.todaytix.com/x', 1000, stub({
    'https://www.todaytix.com/x': { status: 403 },
  }));
  assert.equal(platform403, false);
});

test('probeUrl: 404/410/5xx and redirect loops fail', async () => {
  assert.equal(await probeUrl('https://www.todaytix.com/gone', 1000, stub({
    'https://www.todaytix.com/gone': { status: 404 },
  })), false);
  assert.equal(await probeUrl('https://www.todaytix.com/err', 1000, stub({
    'https://www.todaytix.com/err': { status: 500 },
  })), false);
  // Infinite 301 loop exhausts the 4-hop cap
  assert.equal(await probeUrl('https://www.todaytix.com/a', 1000, stub({
    'https://www.todaytix.com/a': { status: 301, location: 'https://www.todaytix.com/b' },
    'https://www.todaytix.com/b': { status: 301, location: 'https://www.todaytix.com/a' },
  })), false);
});

test('probeUrl: malformed and non-https URLs fail without throwing', async () => {
  assert.equal(await probeUrl('not a url', 1000), false);
  assert.equal(await probeUrl('http://www.todaytix.com/x', 1000), false);
});

test('isVenueSiteHost matches venue domains and subdomains only', () => {
  assert.equal(isVenueSiteHost('https://www.bam.org/theater/2026/x'), true);
  assert.equal(isVenueSiteHost('https://tickets.marylebonetheatre.com/shop'), true);
  assert.equal(isVenueSiteHost('https://www.todaytix.com/x'), false);
  assert.equal(isVenueSiteHost('https://evil-bam.org.attacker.com/x'), false);
});

// The live-network smoke test lives in enrich-fallback-ticket-links-live.test.mjs,
// which runs in test.yml's continue-on-error network-dependent step — never in
// this blocking batch (second-opinion review: third-party flake must not gate
// every push to main).

// BRO-7368: the free venue-host crawl, driven through an injected fetchText.
const { collectVenueUrls, discoverVenuePage } = require('./enrich-fallback-ticket-links.js');
const { needsListingConfirmation } = require('./lib/ticket-link-discovery.js');

function fakeSite(pages) {
  const calls = [];
  const fetchText = async (url) => {
    calls.push(url);
    if (!(url in pages)) throw new Error('Direct fetch failed: 404');
    return pages[url];
  };
  return { fetchText, calls };
}

test('collectVenueUrls: robots Sitemap -> index -> show shard, plus listing links, bounded reads', async () => {
  const { fetchText, calls } = fakeSite({
    'https://www.tron.co.uk/robots.txt': 'User-agent: *\nSitemap: https://www.tron.co.uk/sitemap.xml\n',
    'https://www.tron.co.uk/sitemap.xml': '<sitemapindex><sitemap><loc>https://www.tron.co.uk/post-sitemap.xml</loc></sitemap>'
      + '<sitemap><loc>https://www.tron.co.uk/shows-sitemap.xml</loc></sitemap></sitemapindex>',
    'https://www.tron.co.uk/shows-sitemap.xml': '<urlset><url><loc>https://www.tron.co.uk/shows/antigone/</loc></url></urlset>',
    'https://www.tron.co.uk/': '<a href="/shows/panto/">p</a>',
  });
  const { all, listed } = await collectVenueUrls("tron.co.uk", fetchText, 0);
  assert.deepEqual(all, ['https://www.tron.co.uk/shows/antigone/', 'https://www.tron.co.uk/shows/panto/']);
  assert.deepEqual(listed, ['https://www.tron.co.uk/shows/panto/']);
  assert.ok(!calls.includes('https://www.tron.co.uk/post-sitemap.xml'), 'editorial shard skipped');
  assert.ok(calls.length <= 8);
});

test('discoverVenuePage: picks the show page and crawls a shared venue host once', async () => {
  const { fetchText, calls } = fakeSite({
    'https://www.tron.co.uk/sitemap.xml': '<urlset><url><loc>https://www.tron.co.uk/shows/antigone/</loc></url></urlset>',
  });
  const cache = new Map();
  const antigone = { id: 'antigone-tron-regional-2026', title: 'Antigone', venue: 'Tron Theatre, Glasgow', category: 'regional', openingDate: '2026-09-22' };
  const pick = await discoverVenuePage(antigone, { cache, fetchText, gapMs: 0 });
  assert.deepEqual(pick, { url: 'https://www.tron.co.uk/shows/antigone/', platform: 'Venue Box Office' });
  const before = calls.length;
  assert.equal(await discoverVenuePage({ ...antigone, title: "Medea" }, { cache, fetchText, gapMs: 0 }), null);
  assert.equal(calls.length, before, 'second show at the same host reuses the crawl');
  assert.equal(await discoverVenuePage({ title: 'X', venue: 'Unknown Hall' }, { cache, fetchText }), null);
});

test('collectVenueUrls: waits gapMs between consecutive reads of one host', async () => {
  const stamps = [];
  const fetchText = async () => { stamps.push(Date.now()); throw new Error('404'); };
  await collectVenueUrls('tron.co.uk', fetchText, 40);
  assert.ok(stamps.length >= 3);
  for (let i = 1; i < stamps.length; i++) assert.ok(stamps[i] - stamps[i - 1] >= 35, `gap ${i} was ${stamps[i] - stamps[i - 1]}ms`);
});

test('collectVenueUrls: falls back to the bare host when www. answers nothing', async () => {
  const { fetchText } = fakeSite({
    'https://citz.co.uk/sitemap.xml': '<urlset><url><loc>https://citz.co.uk/whats-on/1984/</loc></url></urlset>',
  });
  const { all } = await collectVenueUrls('citz.co.uk', fetchText, 0);
  assert.deepEqual(all, ['https://citz.co.uk/whats-on/1984/']);
});

// Undated archive page of an earlier run (same title, same venue) must not be
// picked for a revival unless the venue's listing pages still show it.
const rscHamlet = { id: 'hamlet-rsc-regional-2026', title: 'Hamlet', venue: 'Royal Shakespeare Theatre, Stratford-upon-Avon', category: 'regional', openingDate: '2026-10-01' };
const rscHamletOld = { ...rscHamlet, id: 'hamlet-rsc-regional-2022', openingDate: '2022-04-01', status: 'closed' };

test('needsListingConfirmation: true only for another same-title run at the same venue host', () => {
  assert.equal(needsListingConfirmation([rscHamlet, rscHamletOld], rscHamlet), true);
  assert.equal(needsListingConfirmation([rscHamlet], rscHamlet), false);
  assert.equal(needsListingConfirmation([rscHamlet, { ...rscHamletOld, venue: 'Leeds Playhouse, Leeds' }], rscHamlet), false);
  assert.equal(needsListingConfirmation([rscHamlet, { ...rscHamletOld, title: 'Macbeth' }], rscHamlet), false);
});

test('discoverVenuePage: requireListed rejects a sitemap-only (archived) hit, accepts a listed one', async () => {
  const sitemapOnly = fakeSite({
    'https://www.rsc.org.uk/sitemap.xml': '<urlset><url><loc>https://www.rsc.org.uk/whats-on/hamlet/</loc></url></urlset>',
  });
  assert.equal(await discoverVenuePage(rscHamlet, { fetchText: sitemapOnly.fetchText, gapMs: 0, requireListed: true }), null);
  assert.equal((await discoverVenuePage(rscHamlet, { fetchText: sitemapOnly.fetchText, gapMs: 0 })).url, 'https://www.rsc.org.uk/whats-on/hamlet/');
  const listed = fakeSite({
    'https://www.rsc.org.uk/sitemap.xml': '<urlset><url><loc>https://www.rsc.org.uk/whats-on/hamlet/</loc></url></urlset>',
    'https://www.rsc.org.uk/whats-on/': '<a href="/whats-on/hamlet/">Hamlet</a>',
  });
  assert.equal((await discoverVenuePage(rscHamlet, { fetchText: listed.fetchText, gapMs: 0, requireListed: true })).url, 'https://www.rsc.org.uk/whats-on/hamlet/');
});

// BRO-7668: the theatre's own page becomes officialUrl for open shows with no
// buy button. Drives the real functions with injected fetchers.
const { needsOfficialPage, hubDetailUrl, probeFirstPartyUrl, discoverOfficialPage } = require('./enrich-fallback-ticket-links.js');

test('needsOfficialPage: open, no ticket link, no official link', () => {
  assert.equal(needsOfficialPage({ status: 'open', ticketLinks: [] }), true);
  assert.equal(needsOfficialPage({ status: 'previews' }), true);
  assert.equal(needsOfficialPage({ status: 'open', officialUrl: 'https://x.org' }), false);
  assert.equal(needsOfficialPage({ status: 'open', ticketLinks: [{ url: 'https://x' }] }), false);
  assert.equal(needsOfficialPage({ status: 'closed' }), false);
});

test('probeFirstPartyUrl: upgrades http, keeps the given URL across a box-office redirect', async () => {
  const got = await probeFirstPartyUrl('http://www.arenastage.org', 'Arena Stage, Washington, DC', 1000, stub({
    'https://www.arenastage.org': { status: 302, location: 'https://tickets.arenastage.org/session?x=1' },
    'https://tickets.arenastage.org/session?x=1': { status: 200 },
  }));
  assert.equal(got, 'https://www.arenastage.org');
});

test('probeFirstPartyUrl: a redirect off the theatre site, or a dead page, fails', async () => {
  assert.equal(await probeFirstPartyUrl('https://www.citylit.org', 'City Lit Theater', 1000, stub({
    'https://www.citylit.org': { status: 301, location: 'https://parked-domains.example/x' },
    'https://parked-domains.example/x': { status: 200 },
  })), null);
  assert.equal(await probeFirstPartyUrl('https://www.citylit.org', 'City Lit Theater', 1000, stub({})), null);
  assert.equal(await probeFirstPartyUrl('https://www.bostonglobe.com/x', 'Lyric Stage Company of Boston', 1000, stub({
    'https://www.bostonglobe.com/x': { status: 200 },
  })), null);
});

test('discoverOfficialPage: reads the theatreinX listing website when no evidenceUrl is first-party', async () => {
  const show = {
    id: 'king-hedley-ii-regional-2026', venue: 'City Lit Theater, Chicago, IL',
    evidenceUrls: ['https://www.theatreinchicago.com/king-hedley-ii/13356/'],
  };
  assert.equal(hubDetailUrl(show), 'https://www.theatreinchicago.com/king-hedley-ii/13356/');
  const html = '<div class="post-title"><h2 class="section-title">King Hedley II</h2></div>'
    + "<span class='bodyDetailLink'><a href='http://www.citylit.org' target='_blank'>www.citylit.org</a></span>";
  const fetchText = async (u) => (u === show.evidenceUrls[0] ? html : null);
  const got = await discoverOfficialPage(show, { fetchText, fetchStatusFn: stub({ 'https://www.citylit.org': { status: 200 } }) });
  assert.equal(got, 'https://www.citylit.org');
  // A listing that prints a press or producer link stays unfilled.
  const other = html.replace(/citylit\.org/g, 'chicagoreader.com');
  assert.equal(await discoverOfficialPage(show, { fetchText: async () => other, fetchStatusFn: stub({ 'https://www.chicagoreader.com': { status: 200 } }) }), null);
});

test('discoverOfficialPage: a first-party evidenceUrl needs no listing read', async () => {
  const show = { venue: 'North Coast Repertory Theatre, Solana Beach, CA', evidenceUrls: ['https://northcoastrep.org/production/the-cottage/'] };
  let reads = 0;
  const got = await discoverOfficialPage(show, { fetchText: async () => { reads++; return ''; }, fetchStatusFn: stub({ 'https://northcoastrep.org/production/the-cottage/': { status: 200 } }) });
  assert.equal(got, 'https://northcoastrep.org/production/the-cottage/');
  assert.equal(reads, 0);
});

// BRO-7368: a rental-house show (producer's site does not spell the venue)
// takes the listing's own "Buy Tickets" link when its path spells the title.
const { parseHubTicketsUrl, hubTicketsUrlMatchesTitle, probeSameSiteUrl } = require('./enrich-fallback-ticket-links.js');

test('hubTicketsUrlMatchesTitle: the path must spell the title', () => {
  assert.equal(hubTicketsUrlMatchesTitle('https://lasttoleavetheater.com/assassins/', 'Assassins'), true);
  assert.equal(hubTicketsUrlMatchesTitle('https://www.centertheatregroup.org/shows-tickets/taper/202627/destiny-of-desire/', 'Destiny of Desire'), true);
  assert.equal(hubTicketsUrlMatchesTitle('https://bostoncourtpasadena.org/events/body-of-water/', 'At the Very Bottom of a Body of Water'), true);
  assert.equal(hubTicketsUrlMatchesTitle('https://www.jackalopetheatre.org/engines-and-instruments-of-flight', 'Engines and Instruments of Flight: A Fantasia in Three Acts by Calamity West'), true);
  assert.equal(hubTicketsUrlMatchesTitle('https://playwrightsarena.org/theater/rosa/', 'Rosa'), true);
  // Homepage, query-only box office, affiliate wrapper, listing/reseller hosts, filler-word runs: no.
  assert.equal(hubTicketsUrlMatchesTitle('https://kentwoodplayers.org/', 'She Loves Me'), false);
  assert.equal(hubTicketsUrlMatchesTitle('https://app.arts-people.com/index.php?show=364403', 'Nacho Ate Spiderman'), false);
  assert.equal(hubTicketsUrlMatchesTitle('https://ticketmaster.evyy.net/c/255291/264167/4272?u=x', 'Vape: The Grease Parody'), false);
  assert.equal(hubTicketsUrlMatchesTitle('https://www.ticketmaster.com/assassins-tickets/artist/1', 'Assassins'), false);
  assert.equal(hubTicketsUrlMatchesTitle('https://www.theatreinla.com/assassins/11432/', 'Assassins'), false);
  assert.equal(hubTicketsUrlMatchesTitle('https://example.xyz/assassins/', 'Assassins'), false);
  assert.equal(hubTicketsUrlMatchesTitle('https://x.org/of-the-a/', 'Tale of the a Town'), false);
  // A malformed %-escape must not throw out of the daily run.
  assert.equal(hubTicketsUrlMatchesTitle('https://x.org/rosa%E0%A4%A/', 'Rosa'), true);
});

test('probeSameSiteUrl: stays on the starting site', async () => {
  assert.equal(await probeSameSiteUrl('http://lasttoleavetheater.com/assassins/', 1000, stub({
    'https://lasttoleavetheater.com/assassins/': { status: 301, location: 'https://www.lasttoleavetheater.com/assassins/' },
    'https://www.lasttoleavetheater.com/assassins/': { status: 200 },
  })), 'https://lasttoleavetheater.com/assassins/');
  assert.equal(await probeSameSiteUrl('https://lasttoleavetheater.com/assassins/', 1000, stub({
    'https://lasttoleavetheater.com/assassins/': { status: 302, location: 'https://parked.example/x' },
    'https://parked.example/x': { status: 200 },
  })), null);
});

test('discoverOfficialPage: a rental-house show takes the listing Buy Tickets link', async () => {
  const show = {
    id: 'assassins-regional-2026', title: 'Assassins', venue: 'The Actors Company, West Hollywood, CA',
    evidenceUrls: ['https://www.theatreinla.com/assassins/11432/'],
  };
  const html = '<div class="post-title"><h2 class="section-title">Assassins</h2></div>'
    + "<span class='bodyDetailLink'><a href='http://lasttoleavetheater.com/assassins/'>lasttoleavetheater.com/assassins/</a></span>"
    + "<span class='bodyDetailLink'><a href='https://lasttoleavetheater.com/assassins/'>Buy Tickets</a></span>";
  assert.equal(parseHubTicketsUrl(html), 'https://lasttoleavetheater.com/assassins/');
  const ok = stub({ 'https://lasttoleavetheater.com/assassins/': { status: 200 } });
  assert.equal(await discoverOfficialPage(show, { fetchText: async () => html, fetchStatusFn: ok }), 'https://lasttoleavetheater.com/assassins/');
  // A Buy Tickets link to the producer homepage spells no title: stays unfilled.
  const home = html.replace(/lasttoleavetheater\.com\/assassins\//g, 'lasttoleavetheater.com/');
  assert.equal(await discoverOfficialPage(show, { fetchText: async () => home, fetchStatusFn: stub({ 'https://lasttoleavetheater.com/': { status: 200 } }) }), null);
});

test('BRO-7368 review: ticketing platforms and site builders never qualify as officialUrl', () => {
  for (const u of ['https://www.etix.com/ticket/p/123/assassins', 'https://ovationtix.com/trs/pe/assassins', 'https://x.wixsite.com/assassins/tickets', 'https://www.showclix.com/event/assassins'])
    assert.equal(hubTicketsUrlMatchesTitle(u, 'Assassins'), false, u);
});

test('BRO-7368 review: redirect to another TLD or a malformed Location is refused, not thrown', async () => {
  const to = (loc) => async () => ({ status: 301, location: loc });
  assert.equal(await probeSameSiteUrl('https://foo.com/assassins', 1, to('https://foo.xyz/assassins')), null);
  assert.equal(await probeSameSiteUrl('https://foo.com/assassins', 1, to('http://[bad')), null);
});

test('BRO-7368 ship-check: more ticketing/builder hosts on any TLD never qualify; same-host redirects only', async () => {
  for (const u of ['https://my.thundertix.com/events/assassins', 'https://www.eventbrite.ca/e/assassins', 'https://x.simpletix.com/assassins', 'https://site.wix.com/assassins'])
    assert.equal(hubTicketsUrlMatchesTitle(u, 'Assassins'), false, u);
  const to = (loc) => async () => ({ status: 301, location: loc });
  assert.equal(await probeSameSiteUrl('https://foo-bar.com/assassins', 1, to('https://foobar.com/assassins')), null);
});

// BRO-7976: finder / BWW-review rows at an allowlisted company carry only
// BroadwayWorld evidence, or the company's page on an acronym domain the
// venue-name speller cannot match (sdmt.org, mrt.org). The company's live
// season page (city-finder-config SEASON_SOURCES) is their first-party source.
const {
  companySitePages, companySiteHosts, companySiteLinks, pickCompanySitePage, probeCompanyPage,
  discoverCompanySitePage, officialUrlHolder,
} = require('./enrich-fallback-ticket-links.js');

const SDMT = {
  id: 'a-christmas-story-regional-2026', title: 'A Christmas Story', status: 'open',
  venue: 'San Diego Musical Theatre, San Diego, CA', openingDate: '2026-11-27',
  evidenceUrls: ['https://www.sdmt.org/shows/a-christmas-story-2026/'],
};
const quiet = () => {};

test('BRO-7976: an evidence URL the live season page links becomes officialUrl, with provenance host', async () => {
  assert.deepEqual(companySitePages(SDMT), ['https://sdmt.org/']);
  const html = '<a href="https://www.sdmt.org/shows/a-christmas-story-2026/">now</a><a href="/about/">a</a>';
  const got = await discoverCompanySitePage(SDMT, {
    fetchText: async (u) => (u === 'https://sdmt.org/' ? html : null), log: quiet,
    fetchStatusFn: stub({ 'https://www.sdmt.org/shows/a-christmas-story-2026/': { status: 200 } }),
  });
  assert.deepEqual(got, { url: 'https://www.sdmt.org/shows/a-christmas-story-2026/', host: 'sdmt.org' });
});

test('BRO-7976: an evidence URL alone, not on the live season page, is not accepted', async () => {
  let probes = 0;
  const got = await discoverCompanySitePage(SDMT, {
    fetchText: async () => '<a href="/shows/elf/">elf</a>', log: quiet,
    fetchStatusFn: async () => { probes++; return { status: 200 }; },
  });
  assert.equal(got, null);
  assert.equal(probes, 0);
});

test('BRO-7976: a failed season read is logged, not silently empty', async () => {
  const lines = [];
  const got = await discoverCompanySitePage(SDMT, {
    fetchText: async () => { throw new Error('HTTP 503'); }, log: (l) => lines.push(l),
    fetchStatusFn: stub({}),
  });
  assert.equal(got, null);
  assert.match(lines.join('\n'), /season page read failed: https:\/\/sdmt\.org\/ \(HTTP 503\)/);
});

test('BRO-7976: only configured hosts (www ignored) and explicit siteHosts aliases count', () => {
  const cygnet = { venue: 'Cygnet Theatre, San Diego, CA' };
  const { companyForVenue, SEASON_SOURCES } = require('./lib/city-finder-config.js');
  const hosts = companySiteHosts(SEASON_SOURCES[companyForVenue(cygnet.venue).name]);
  assert.deepEqual([...hosts].sort(), ['cygnettheatre.com', 'cygnettheatre.org']);
  const html = '<a href="https://cygnettheatre.org/show/season26-27/x/">a</a>'
    + '<a href="https://tickets.cygnettheatre.com/x">box office</a>'
    + '<a href="https://cygnettheatre.net/x">squatter TLD</a>'
    + '<a href="/shows/y?z=1#f">rel</a><a href="https://www.facebook.com/cygnet">fb</a>';
  assert.deepEqual(companySiteLinks(html, 'https://www.cygnettheatre.com/shows/', hosts).sort(),
    ['https://cygnettheatre.org/show/season26-27/x/', 'https://www.cygnettheatre.com/shows/y']);
});

test('BRO-7976: the season page itself, a title miss or two listed runs pick nothing; listed evidence breaks a tie', () => {
  const show = { title: 'Frozen', venue: 'The Company Theatre, Norwell, MA', openingDate: '2026-11-27' };
  const pages = ['https://www.companytheatre.com/shows'];
  assert.equal(pickCompanySitePage(['https://www.companytheatre.com/shows/frozen'], show, pages), 'https://www.companytheatre.com/shows/frozen');
  assert.equal(pickCompanySitePage(['https://companytheatre.com/shows/'], show, pages), null);
  assert.equal(pickCompanySitePage(['https://www.companytheatre.com/shows/mamma-mia'], show, pages), null);
  const two = ['https://www.companytheatre.com/shows/frozen', 'https://www.companytheatre.com/events/frozen'];
  assert.equal(pickCompanySitePage(two, show, pages), null);
  assert.equal(pickCompanySitePage(two, { ...show, evidenceUrls: ['http://companytheatre.com/events/frozen/'] }, pages), 'https://www.companytheatre.com/events/frozen');
  // www and bare host of one page are one candidate, not a tie.
  assert.equal(pickCompanySitePage(['https://www.companytheatre.com/shows/frozen', 'https://companytheatre.com/shows/frozen/'], show, pages), 'https://www.companytheatre.com/shows/frozen');
  assert.deepEqual(companySitePages({ venue: 'Ruskin Group Theatre, Santa Monica, CA' }), []);
});

test('BRO-7976: probeCompanyPage refuses a redirect to another page or the homepage', async () => {
  const u = 'https://mrt.org/show/x/';
  assert.equal(await probeCompanyPage(u, 1, stub({ [u]: { status: 200 } })), u);
  assert.equal(await probeCompanyPage(u, 1, stub({ [u]: { status: 403 } })), u);
  assert.equal(await probeCompanyPage(u, 1, stub({ [u]: { status: 301, location: 'https://www.mrt.org/show/x' }, 'https://www.mrt.org/show/x': { status: 200 } })), u);
  assert.equal(await probeCompanyPage(u, 1, stub({ [u]: { status: 302, location: '/' }, 'https://mrt.org/': { status: 200 } })), null);
  assert.equal(await probeCompanyPage(u, 1, stub({ [u]: { status: 301, location: 'https://mrt.org/show/y/' }, 'https://mrt.org/show/y/': { status: 200 } })), null);
  assert.equal(await probeCompanyPage(u, 1, stub({})), null);
});

test('BRO-7976: the old hub/first-party path no longer reads company season pages', async () => {
  let reads = 0;
  assert.equal(await discoverOfficialPage(SDMT, { fetchText: async () => { reads++; return ''; }, fetchStatusFn: stub({}) }), null);
  assert.equal(reads, 0);
});

test('BRO-7976: an officialUrl another row already holds is not this row\'s page', () => {
  const a = { id: 'a-2025', officialUrl: 'https://www.cygnettheatre.org/show/x/' };
  const b = { id: 'a-2026' };
  assert.equal(officialUrlHolder([a, b], b, 'https://cygnettheatre.org/show/x'), a);
  assert.equal(officialUrlHolder([a, b], b, 'https://cygnettheatre.org/show/y'), null);
});

test('BRO-7976 ship-check: a "-2" twin on the listing makes the plain slug ambiguous (last season vs this one)', () => {
  const show = { title: 'A Christmas Carol', venue: 'Cygnet Theatre, San Diego, CA', previewsStartDate: '2026-11-24' };
  const pages = ['https://www.cygnettheatre.com/shows/'];
  const listed = ['https://cygnettheatre.org/show/season25-26/a-christmas-carol/', 'https://cygnettheatre.org/show/season26-27/a-christmas-carol-2/'];
  assert.equal(pickCompanySitePage(listed, show, pages), null);
  assert.equal(pickCompanySitePage([listed[0]], show, pages), 'https://cygnettheatre.org/show/season25-26/a-christmas-carol/');
});

test('BRO-7976 final review: a stale evidence slug cannot bypass the "-2" twin guard', () => {
  const pages = ['https://www.cygnettheatre.com/shows/'];
  const listed = ['https://cygnettheatre.org/show/season25-26/a-christmas-carol/', 'https://cygnettheatre.org/show/season26-27/a-christmas-carol-2/'];
  const show = { title: 'A Christmas Carol', venue: 'Cygnet Theatre, San Diego, CA', previewsStartDate: '2026-11-24', evidenceUrls: [listed[0]] };
  assert.equal(pickCompanySitePage(listed, show, pages), null);
});

// BRO-7976 (Dec 18): the season page itself, when its links/headings name the show.
const {
  pageText, seasonPageNamingShow, OFFICIAL_PHASE_SERP_RESERVE_MS, officialItemWorstMs,
} = require('./enrich-fallback-ticket-links.js');

const CAROL = { id: 'a-christmas-carol-regional-2026', title: 'A Christmas Carol', venue: 'Cygnet Theatre, San Diego, CA', status: 'open' };

test('BRO-7976 season page: a link or heading that is exactly the title names the show', () => {
  const html = '<h3>Arcadia</h3><a href="/x">A Christmas Carol</a><script>"A Christmas Carol"</script>';
  assert.equal(seasonPageNamingShow([{ page: 'https://www.cygnettheatre.com/shows/', text: pageText(html) }], CAROL),
    'https://www.cygnettheatre.com/shows/');
});

test('BRO-7976 season page: a longer title containing it ("Madam Scrooge: A Christmas Carol") is not this show', () => {
  const html = '<h2>Madam Scrooge: A Christmas Carol</h2><a href="/y">Charles Dickens\' A Christmas Carol</a><p>A Christmas Carol</p>';
  assert.equal(seasonPageNamingShow([{ page: 'https://x.org/shows/', text: pageText(html) }], CAROL), null);
});

test('BRO-7976 season page: body copy and scripts never count, only links, headings and <title>', () => {
  const html = '<p>Last season we staged Frozen.</p><script>var t="Frozen"</script>';
  const FROZEN = { title: 'Frozen', venue: 'The Company Theatre, Norwell, MA' };
  assert.equal(seasonPageNamingShow([{ page: 'https://www.companytheatre.com/shows', text: pageText(html) }], FROZEN), null);
  assert.equal(seasonPageNamingShow([{ page: 'https://www.companytheatre.com/shows', text: pageText('<h2><span>Frozen</span></h2>') }], FROZEN),
    'https://www.companytheatre.com/shows');
});

test('BRO-7976 season page: titles under 4 letters never match on a page alone', () => {
  assert.equal(seasonPageNamingShow([{ page: 'https://x.org/', text: pageText('<a>Elf</a>') }], { title: 'Elf' }), null);
});

test('BRO-7976 season page: discoverCompanySitePage returns the listing page with seasonPage, no probe', async () => {
  let probes = 0;
  const got = await discoverCompanySitePage(CAROL, {
    fetchText: async () => '<a href="https://www.cygnettheatre.com/calendar/">A Christmas Carol</a>', log: quiet,
    fetchStatusFn: async () => { probes++; return { status: 406 }; },
  });
  assert.deepEqual(got, { url: 'https://www.cygnettheatre.com/shows/', host: 'cygnettheatre.com', seasonPage: true });
  assert.equal(probes, 0);
});

test('BRO-7976 budget: a show with hub + company sources fits the 8-min run after the venue phase', () => {
  // The bug: 240s SERP reserve + 205s item > 430s left after a ~50s venue phase, every day.
  // Mexodus's real row: a first-party evidence URL (hub item) and an allowlisted company (company item).
  const both = { venue: 'American Repertory Theater, Cambridge, MA', evidenceUrls: ['https://americanrepertorytheater.org/shows-events/mexodus/'] };
  const worst = officialItemWorstMs(both);
  assert.equal(worst, 205_000);
  assert.ok(OFFICIAL_PHASE_SERP_RESERVE_MS + worst <= 480_000 - 50_000,
    `reserve ${OFFICIAL_PHASE_SERP_RESERVE_MS} + item ${worst} must fit 430s`);
  // And the reserve must still let the SERP loop start one item (its 90s gate).
  assert.ok(OFFICIAL_PHASE_SERP_RESERVE_MS >= 90_000);
});

test('BRO-7976 season page: "Title | Company" titles, entities and comments', () => {
  const FROZEN = { title: 'Frozen', venue: 'The Company Theatre, Norwell, MA' };
  const page = 'https://www.companytheatre.com/shows';
  assert.equal(seasonPageNamingShow([{ page, text: pageText('<title>Frozen | The Company Theatre</title>') }], FROZEN), page);
  assert.equal(seasonPageNamingShow([{ page, text: pageText('<!-- <a>Frozen</a> -->') }], FROZEN), null);
  assert.equal(seasonPageNamingShow([{ page, text: pageText('<a>Caf&eacute; Society</a>') }], { title: 'Café Society' }), page);
  assert.equal(seasonPageNamingShow([{ page, text: pageText('<a>Ebenezer&#8217;s Night</a>') }], { title: "Ebenezer's Night" }), page);
});

test('BRO-7976 season page: a heading inside a card link counts; a bad entity never throws', () => {
  const page = 'https://x.org/shows/';
  assert.equal(seasonPageNamingShow([{ page, text: pageText('<a href="/f"><h3>Frozen</h3><p>Nov 27 to Dec 20</p></a>') }], { title: 'Frozen' }), page);
  assert.doesNotThrow(() => pageText('<a>&#99999999; Frozen &#x110000;</a>'));
});
