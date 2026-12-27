'use strict';
// Renders the national-tour surfaces (tours list, tour show pages, city pages,
// sitemap) from the CURRENT src/ and answers fetches for them, so
// tests/unit/tour-audit-real-pages.test.ts can run the daily tour audit
// against this change's pages before they deploy (BRO-7118).
//
// Needs a TypeScript loader: run under `npx tsx`. One data set per process
// (src/ modules read data/*.json once, at import).
//
// venue-write-guard-ok: the venues here are made-up fixture rows held in
// memory; nothing is written to shows.json.

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const DATA = path.join(__dirname, '..', '..', 'data') + path.sep;
const ORIGIN = 'https://broadwayscorecard.com';

// ---- fixture: every shape a past false alarm turned on -------------------

const SYNOPSIS = 'A fixture synopsis long enough that the audit does not call it missing.';
const art = (id) => ({ hero: null, thumbnail: `/images/shows/${id}/thumbnail.webp`, poster: `/images/shows/${id}/poster.webp` });
const base = (id, over) => ({
  id, slug: id, type: 'musical', isRevival: false, tags: [], synopsis: SYNOPSIS, images: art(id), creativeTeam: [], runtime: '2h 30m', intermissions: 1, closingDate: null, ...over,
});

function tourFixture(hubs, today) {
  const day = n => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
  const shows = [];
  const reviews = [];
  const schedules = {};
  const tickets = {};
  const review = (showId, outletId, outlet, score) => reviews.push({
    showId, outletId, outlet, assignedScore: score, bucket: 'Positive', thumb: 'Up', criticName: `Critic ${outletId}`, url: `https://example.com/${outletId}/${showId}`,
    publishDate: day(-30), originalRating: null, pullQuote: 'A fine evening.', contentTier: 'complete', verdict: 'positive',
  });
  const scored = (id, n = 5) => [['nytimes', 'The New York Times'], ['variety', 'Variety'], ['vulture', 'Vulture'], ['theatermania', 'TheaterMania'], ['washpost', 'The Washington Post']]
    .slice(0, n).forEach(([o, name], i) => review(id, o, name, 70 + i * 4));

  // Every hub's own city and one suburb, plus ordinary cities.
  const hubCities = Object.values(hubs).flatMap(h => {
    const suburb = ((h.tic && h.tic.venueCities) || []).map(([c, st]) => `${c}, ${st}`).find(c => c !== h.home);
    return [h.home, ...(suburb ? [suburb] : [])];
  });
  const everywhere = [...hubCities, 'St. Louis, MO', 'Montréal, QC', 'Providence, RI'];
  // Tours 0-6 scored, 7-8 unscored (one review), 9 closed, 10 upcoming.
  for (let i = 0; i <= 10; i++) {
    const id = `fixture-${String.fromCharCode(97 + i)}-tour-2026`;
    const title = `Fixture ${String.fromCharCode(65 + i)}`;
    const parentCategory = i === 1 ? 'off-broadway' : i === 2 ? 'west-end' : 'broadway';
    const parentId = `fixture-${String.fromCharCode(97 + i)}-2022`;
    shows.push(base(parentId, { title, category: parentCategory, venue: 'Fixture Theatre', openingDate: '2022-04-01', closingDate: '2024-01-07', status: 'closed' }));
    scored(parentId);

    let cities = everywhere.map((_, k) => everywhere[(k + i * 3) % everywhere.length]);
    // Invented cities, so no future hub can claim them. Three scored tours: a page, noindex. The two unscored ones must not lift it to five.
    if (i < 3 || i === 7 || i === 8) cities = [...cities, 'Threetour, KS'];
    if (i < 2 || i === 7 || i === 8) cities = [...cities, 'Twotour, IA']; // two scored + two unscored: no page (BRO-4979)
    const start = i === 9 ? -7 * cities.length - 30 : i === 10 ? 20 : -45 - i;
    const stops = cities.map((city, k) => ({ city, venue: `${city.split(',')[0]} Playhouse ${i % 3 + 1}`, start: day(start + 7 * k), end: day(start + 7 * k + (k % 4 === 3 ? 0 : 5)) }));
    // A stop announced before its house is named, past the days the test plays through (BRO-7118).
    if (i === 4) stops.push({ city: 'St. Louis, MO', venue: '', start: day(60), end: day(65) });
    const closing = i === 9 ? stops[stops.length - 1].end : null;
    shows.push(base(id, { title, category: 'tour', market: 'tour', venue: 'North American Tour', tourOf: parentId, openingDate: stops[0].start, closingDate: closing, status: i === 9 ? 'closed' : i === 10 ? 'upcoming' : 'open', images: art(i % 2 ? id : parentId) }));
    if (i === 7 || i === 8) scored(id, 1); else if (i !== 10) scored(id);
    schedules[id] = { source: `https://tourstoyou.org/shows/fixture-${String.fromCharCode(97 + i)}/`, updatedAt: day(-1), stops };
    const ahead = stops.filter(s => s.start > today);
    const past = stops.filter(s => s.end < today);
    tickets[id] = [...ahead.slice(0, 2), ...past.slice(-1)].map((s, n) => ({ city: s.city, start: s.start, url: `https://www.todaytix.com/x/shows/${i}${n}-fixture`, onSale: i !== 9 && n !== 1, todaytixId: i * 10 + n, locationId: 1 }));
  }
  // Each hub's own productions: playing, coming, recently closed, closed before the hub's start.
  for (const [slug, h] of Object.entries(hubs)) {
    const since = h.since || day(-200);
    const local = (k, over) => {
      const id = `fixture-${slug}-${k}-regional-2026`;
      shows.push(base(id, { title: `Local ${h.short} ${k}`, category: 'regional', market: 'regional', type: 'play', city: slug, venue: `Fixture Stage, ${h.home}`, discoverySource: h.discoverySource, tags: ['regional'], ...over }));
      scored(id);
    };
    local('now', { openingDate: day(-10), closingDate: day(20), status: 'open' });
    local('previews', { openingDate: day(5), closingDate: day(40), status: 'previews' });
    local('soon', { openingDate: day(30), closingDate: day(60), status: 'upcoming' });
    local('closed', { openingDate: since > day(-60) ? since : day(-60), closingDate: day(-2), status: 'closed' });
    if (h.since) local('old', { openingDate: new Date(Date.parse(since) - 40 * 86400000).toISOString().slice(0, 10), closingDate: new Date(Date.parse(since) - 9 * 86400000).toISOString().slice(0, 10), status: 'closed' });
  }
  return { shows, reviews, schedules, tickets, hubs };
}

/** data/city-hubs.json with staged hubs launched too: a hub is checked before the day it goes live. */
function allHubsLaunched() {
  const { hubs } = JSON.parse(fs.readFileSync(`${DATA}city-hubs.json`, 'utf8'));
  return Object.fromEntries(Object.entries(hubs).map(([slug, h]) => [slug, { ...h, launched: true }]));
}

/**
 * Serves `fx` to every data/*.json import. The private core-data files the
 * pages also read are empty, so neither the corpus nor a missing checkout can
 * move the result; tracked config tables (outlet registry, venue lists) stay real.
 */
function serveFixture(fx, today) {
  const stubs = {
    'shows.json': { _meta: { lastUpdated: today }, shows: fx.shows },
    'reviews.json': { _meta: { lastUpdated: today }, reviews: fx.reviews },
    'tour-schedules.json': { tours: fx.schedules },
    'tour-tickets.json': { tours: fx.tickets, regional: {} },
    'city-hubs.json': { hubs: fx.hubs },
    'grosses.json': { shows: {} },
    'grosses-history.json': { weeks: {} },
    'audience-buzz.json': { shows: {} },
    'commercial.json': { shows: {} },
    'critic-consensus.json': { shows: {} },
    'cast-manifest.json': { entries: [] },
    'audit/seo-thin-cohort.json': {},
  };
  const relOf = file => (typeof file === 'string' && file.startsWith(DATA) ? file.slice(DATA.length).split(path.sep).join('/') : null);
  // Read by path rather than imported; each reader already handles a missing file.
  const readFileSync = fs.readFileSync;
  fs.readFileSync = function (file, ...rest) {
    const rel = relOf(file);
    if (rel && (rel.startsWith('audit/') || rel === 'show-takes.json' || rel === 'site-image-versions.json')) {
      throw Object.assign(new Error(`ENOENT: ${rel} is not part of the fixture`), { code: 'ENOENT' });
    }
    return readFileSync.call(this, file, ...rest);
  };
  // A stubbed file resolves whether or not the private core data is checked out.
  const resolveFilename = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, ...rest) {
    if (/^(@|\.\.?)\/.*\.json$/.test(request) && parent && parent.filename) {
      const file = request.startsWith('@/') ? path.join(DATA, '..', 'src', request.slice(2)) : path.resolve(path.dirname(parent.filename), request);
      const rel = relOf(file);
      if (rel && rel in stubs) return file;
    }
    return resolveFilename.call(this, request, parent, ...rest);
  };
  const loadJson = Module._extensions['.json'];
  Module._extensions['.json'] = function (m, file) {
    const rel = relOf(file);
    if (rel && rel in stubs) { m.exports = stubs[rel]; return; }
    loadJson(m, file);
  };
}

/** The real corpus, for a by-hand run of the same comparison. */
function realData() {
  const read = f => JSON.parse(fs.readFileSync(DATA + f, 'utf8'));
  return { shows: read('shows.json').shows, reviews: read('reviews.json').reviews, schedules: read('tour-schedules.json').tours, tickets: read('tour-tickets.json').tours, hubs: read('city-hubs.json').hubs };
}

/** fetchText(url) -> { status, text } as the live site would answer with the current source deployed. */
function siteFromSource(fx) {
  // The loader compiles the pages' JSX with the classic runtime, which needs React in scope.
  globalThis.React = React;
  const { AppRouterContext } = require('next/dist/shared/lib/app-router-context.shared-runtime');
  const { PathnameContext, SearchParamsContext } = require('next/dist/shared/lib/hooks-client-context.shared-runtime');
  const { computeSlimCriticScore } = require('./slim-critic-score.js');
  const { outlets } = require('../../data/outlet-registry.json');
  const showPage = require('../../src/app/show/[slug]/page.tsx');
  const cityPage = require('../../src/app/tours/[city]/page.tsx');
  const browsePage = require('../../src/app/browse/[slug]/page.tsx');
  const sitemap = require('../../src/app/sitemap.ts');
  const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };

  async function render(mod, pathname, params) {
    const props = { params: Promise.resolve(params), searchParams: Promise.resolve({}) };
    let meta, el;
    try {
      meta = await mod.generateMetadata(props);
      el = await mod.default(props);
    } catch (e) {
      if (/HTTP_ERROR_FALLBACK;404/.test(String((e && e.digest) || e))) return { status: 404, text: '' };
      throw e;
    }
    const h = React.createElement;
    const body = renderToStaticMarkup(h(AppRouterContext.Provider, { value: router },
      h(PathnameContext.Provider, { value: pathname }, h(SearchParamsContext.Provider, { value: new URLSearchParams() }, el))));
    const robots = meta.robots && (meta.robots.index === false || /noindex/.test(meta.robots)) ? '<meta name="robots" content="noindex">' : '';
    const canonical = meta.alternates && meta.alternates.canonical ? `<link rel="canonical" href="${meta.alternates.canonical}">` : '';
    return { status: 200, text: `<html><head>${robots}${canonical}</head><body><main>${body}</main></body></html>` };
  }

  return async function fetchText(url) {
    const p = url.slice(ORIGIN.length);
    let m;
    if (p === '/robots.txt') return { status: 200, text: `Sitemap: ${ORIGIN}/sitemap.xml` };
    if (p === '/sitemap.xml') {
      const parts = await Promise.all(sitemap.generateSitemaps().map(({ id }) => sitemap.default({ id: Promise.resolve(String(id)) })));
      return { status: 200, text: parts.flat().map(u => `<loc>${u.url}</loc>`).join('') };
    }
    if ((m = p.match(/^\/data\/shows\/(.+)\.json$/))) {
      const show = fx.shows.find(s => s.id === m[1]);
      const { showReviews, cs } = computeSlimCriticScore(show, fx.reviews.filter(r => r.showId === m[1]), outlets);
      return { status: 200, text: JSON.stringify({ ...(cs == null ? {} : { cs }), rv: showReviews }) };
    }
    if ((m = p.match(/^\/browse\/(.+)$/))) return render(browsePage, p, { slug: m[1] });
    if ((m = p.match(/^\/show\/(.+)$/))) return render(showPage, p, { slug: m[1] });
    // dynamicParams = false: only generated city params exist.
    if ((m = p.match(/^\/tours\/([^/]+)$/))) return cityPage.generateStaticParams().some(x => x.city === m[1]) ? render(cityPage, p, { city: m[1] }) : { status: 404, text: '' };
    throw new Error(`tour-pages-from-source: unexpected fetch ${url}`);
  };
}

module.exports = { ORIGIN, tourFixture, allHubsLaunched, serveFixture, realData, siteFromSource };
