// BRO-9172: Show Score bills four closed Broadway shows under names the generic
// page checks refuse (Tina's containing-title sibling, Paramour's dropped
// "Cirque du Soleil", Shuffle Along's head, Wolf Hall's numerals), so the
// scraper deleted their curated URLs. A reviewed per-show alias fixes exactly
// those pages and nothing else. Requires the real module (CLAUDE.md rule 15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { checkShowScorePage, showScoreValidationTitle, pageAliasFor, jsonLdShowName, PAGE_ALIASES } = require('../../scripts/lib/show-score-page-check.js');
const { validatePageMatchesShow } = require('../../scripts/lib/page-validator.js');

const SS = 'https://www.show-score.com';
const TINA = { id: 'tina-2019', title: 'Tina', category: 'broadway', openingDate: '2019-11-07', closingDate: '2022-08-14' };
const TINA_WE = { id: 'tina-the-tina-turner-musical-west-end-2018', title: 'Tina: The Tina Turner Musical', category: 'west-end', openingDate: '2018-04-17' };
const PARAMOUR = { id: 'cirque-du-soleil-paramour-2016', title: 'Cirque du Soleil Paramour', category: 'broadway', openingDate: '2016-05-25', closingDate: '2017-04-16' };
const SHUFFLE = { id: 'shuffle-along-or-the-making-of-the-musical-sensation-of-1921-and-all-that-followed-2016', title: 'Shuffle Along, Or The Making of the Musical Sensation of 1921 and All That Followed', category: 'broadway', openingDate: '2016-04-28', closingDate: '2016-07-24' };
const WOLF = { id: 'wolf-hall-parts-one-and-two-2015', title: 'Wolf Hall Parts One & Two', category: 'broadway', openingDate: '2015-04-09', closingDate: '2015-07-05' };
const ALL = [TINA, TINA_WE, PARAMOUR, SHUFFLE, WOLF];

// Same shape as the live pages (title, h1, JSON-LD name), fetched 2026-12-14.
function page(name, { dates = [] } = {}) {
  const ld = JSON.stringify({ '@type': 'TheaterEvent', name, aggregateRating: { ratingValue: 4.1, reviewCount: 55 } });
  return `<html><head><title>Show Score | ${name.replace(/ \(Broadway\)$/, '')} NYC Reviews and Tickets</title>`
    + `<script type="application/ld+json">${ld}</script></head><body><h1>${name.replace(/ \(Broadway\)$/, '')}</h1>`
    + `<h2>At a glance</h2>${dates.map(d => `<span>${d}</span>`).join('')}</body></html>`;
}
// The containing-title guard reads data/shows.json by default; pin it to the fixture rows.
const validate = (html, title, o) => validatePageMatchesShow(html, title, { ...o, shows: ALL });

const CASES = [
  [TINA, '/broadway-shows/tina-the-tina-turner-musical', 'Tina — The Tina Turner Musical (Broadway)'],
  [PARAMOUR, '/broadway-shows/paramour', 'Paramour'],
  [SHUFFLE, '/broadway-shows/shuffle-along', 'Shuffle Along'],
  [WOLF, '/broadway-shows/wolf-hall-parts-1-and-2', 'Wolf Hall Parts 1 and 2'],
];

for (const [show, pathName, name] of CASES) {
  test(`${show.id}: its reviewed Show Score page is accepted`, async () => {
    const url = SS + pathName;
    assert.equal(showScoreValidationTitle(show, url, name), name);
    const r = await checkShowScorePage(page(name), show, { jsonLdName: name, url, allShows: ALL, validate });
    assert.equal(r.valid, true, r.reason);
  });
}

test('the generic checks alone refuse Tina and Paramour (why the alias exists)', async () => {
  const tina = await validate(page('Tina — The Tina Turner Musical (Broadway)'), TINA.title, { openingYear: 2019, skipLlm: true });
  assert.equal(tina.valid, false);
  assert.match(tina.reason, /containing-title sibling/);
  const par = await validate(page('Paramour'), PARAMOUR.title, { openingYear: 2016, skipLlm: true });
  assert.equal(par.valid, false);
  assert.match(par.reason, /short-title partial match/);
});

test('wrong URL path, host or show id gets no alias', () => {
  const name = 'Tina — The Tina Turner Musical (Broadway)';
  assert.equal(showScoreValidationTitle(TINA, `${SS}/broadway-shows/tina-the-tina-turner-musical-2`, name), 'Tina');
  assert.equal(showScoreValidationTitle(TINA, `${SS}/uk/london/west-end-shows/tina-the-tina-turner-musical`, name), 'Tina');
  assert.equal(showScoreValidationTitle(TINA, 'https://evil.example/broadway-shows/tina-the-tina-turner-musical', name), 'Tina');
  assert.equal(showScoreValidationTitle(TINA, 'not a url', name), 'Tina');
  assert.equal(showScoreValidationTitle(TINA, null, name), 'Tina');
  assert.equal(showScoreValidationTitle(TINA_WE, `${SS}/broadway-shows/tina-the-tina-turner-musical`, name), TINA_WE.title);
  assert.equal(showScoreValidationTitle({ ...PARAMOUR, id: 'paramour-2099' }, `${SS}/broadway-shows/paramour`, 'Paramour'), PARAMOUR.title);
  assert.equal(pageAliasFor(TINA, `${SS}/broadway-shows/tina-the-tina-turner-musical/`).title, name, 'trailing slash is the same page');
  assert.equal(showScoreValidationTitle({ id: 'toString', title: 'X' }, `${SS}/broadway-shows/x`, 'X'), 'X', 'prototype keys are not aliases');
});

test('the right URL naming a different show gets no alias and is refused', async () => {
  const url = `${SS}/broadway-shows/paramour`;
  assert.equal(showScoreValidationTitle(PARAMOUR, url, 'Paramour Returns'), PARAMOUR.title);
  assert.equal(showScoreValidationTitle(PARAMOUR, url, null), PARAMOUR.title);
  const r = await checkShowScorePage(page('Paramour Returns'), PARAMOUR, { jsonLdName: 'Paramour Returns', url, allShows: ALL, validate });
  assert.equal(r.valid, false);
});

test('the alias never bypasses the year check', async () => {
  const url = `${SS}/broadway-shows/paramour`;
  const r = await checkShowScorePage(page('Paramour 2031'), PARAMOUR, { jsonLdName: 'Paramour', url, allShows: ALL, validate });
  assert.equal(r.valid, false);
  assert.match(r.reason, /year mismatch/);
});

test('the alias never bypasses the production window (review dates outside the run)', async () => {
  const url = `${SS}/broadway-shows/wolf-hall-parts-1-and-2`;
  const dates = ['March 3rd, 2024', 'March 9th, 2024', 'April 1st, 2024', 'April 20th, 2024'];
  const name = 'Wolf Hall Parts 1 and 2';
  const r = await checkShowScorePage(page(name, { dates }), WOLF, { jsonLdName: name, url, allShows: ALL, validate });
  assert.equal(r.valid, false);
  assert.equal(r.productionMismatch, true, 'caller must still record the production mismatch');
});

test('every alias is a frozen, exact /broadway-shows/ path with a page name', () => {
  assert.ok(Object.isFrozen(PAGE_ALIASES));
  for (const [id, a] of Object.entries(PAGE_ALIASES)) {
    assert.ok(Object.isFrozen(a), id);
    assert.match(a.path, /^\/[a-z-]+\/[a-z0-9-]+$/, id);
    assert.ok(a.title && typeof a.title === 'string', id);
  }
});

test('scraper discovery and cached-page gates both use the alias title', () => {
  const src = fs.readFileSync(new URL('../../scripts/scrape-show-score-audience.js', import.meta.url), 'utf8');
  assert.match(src, /showScoreValidationTitle\(show, url, extractJsonLdName\(html\)\)/, 'discovery computes the alias title');
  assert.match(src, /isValidShowScorePage\(html, url, validationTitle,/, 'discovery JSON-LD gate uses it');
  assert.match(src, /validatePageMatchesShow\(html, validationTitle,/, 'discovery heading gate uses it');
  assert.match(src, /showScoreValidationTitle\(show, url, jsonLdName\)/, 'cached-page gate computes it');
  assert.match(src, /!titlesMatch\(jsonLdName, validationTitle\)/, 'cached-page JSON-LD gate uses it');
  assert.match(src, /noteProductionMismatch\(show\.id, url\);[\s\S]*noteProductionMismatch\(show\.id, url\);/, 'both production-mismatch recorders remain');
});

test('gather-reviews Show Score critic gate uses the same alias (cousin)', () => {
  const src = fs.readFileSync(new URL('../../scripts/gather-reviews.js', import.meta.url), 'utf8');
  assert.match(src, /const ssTitle = showScoreValidationTitle\(show, showScoreResult\.url, jsonLdShowName\(showScoreResult\.html\)\);/);
  assert.match(src, /validatePageMatchesShow\(showScoreResult\.html, ssTitle,/);
});

test('jsonLdShowName reads the rated show name only', () => {
  assert.equal(jsonLdShowName(page('Paramour')), 'Paramour');
  assert.equal(jsonLdShowName('<script type="application/ld+json">{"name":"Org"}</script>'), null);
  assert.equal(jsonLdShowName('<script type="application/ld+json">not json</script>'), null);
  assert.equal(jsonLdShowName(null), null);
});

// Curated-URL presence is live data the scraper rewrites; scripts/check-show-score-aliases.js checks it.

test('BRO-9172: a page name with a production qualifier does not activate the alias', () => {
  const url = `${SS}/broadway-shows/paramour`;
  assert.equal(showScoreValidationTitle(PARAMOUR, url, 'Paramour'), 'Paramour');
  assert.equal(showScoreValidationTitle(PARAMOUR, url, 'Paramour (2029 Revival)'), PARAMOUR.title);
  assert.equal(showScoreValidationTitle(PARAMOUR, url, 'Paramour (London)'), PARAMOUR.title);
});

test('BRO-9172: gather-reviews curated-URL HTTP path validates against the alias title', () => {
  const src = fs.readFileSync(new URL('../../scripts/gather-reviews.js', import.meta.url), 'utf8');
  assert.match(src, /quickTitleCheck\(result\.html, showScoreValidationTitle\(show, curatedUrl, jsonLdShowName\(result\.html\)\)/);
});
