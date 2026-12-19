/**
 * BRO-7470: londontheatre.co.uk's sitemap stamps every review with the regeneration day, so
 * the daily poller's census read 3218 "this week" items and filed 2000-2018 reviews under 2026
 * shows with publishDate 2026-12-01. Nine Night's 2018 Trafalgar Studios review went live on
 * the 2026 Kiln run (score 93); Pinocchio's 2025 Globe review on the 2026 Globe run.
 *  1. bulk-touched lastmod is detected and dropped (census + poller sitemap strategy);
 *  2. an undated title match must have its page's own date inside the show's run.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const helpers = require('./lib/outlet-listing-helpers');
const census = require('./lib/outlet-listing-census');
const poller = require('./outlet-listing-poller.js');

const fixture = (n) => fs.readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8');

// Shape of www.londontheatre.co.uk-sitemap.xml on 2026-12-05: every /reviews/ entry, old or new, on one lastmod day.
function ltSitemap(n, lastmod = '2026-12-01') {
  const old = ['review-nine-night-at-trafalgar-studios', 'pinocchio-review-shakespeares-globe', 'les-miserables-2000', 'assassins-menier-chocolate-factory-2014', 'constellations-duke-of-yorks-theatre-2012'];
  const slugs = [...old, ...Array.from({ length: n - old.length }, (_, i) => `old-show-${i}-review-some-theatre`)];
  return `<?xml version="1.0"?><urlset>${slugs.map((s) => `<url><loc>https://www.londontheatre.co.uk/reviews/${s}</loc><priority>0.5</priority><lastmod>${lastmod}</lastmod></url>`).join('')}</urlset>`;
}

test('bulkTouchedLastmod: a whole archive on one day is bulk, a real week is not', () => {
  const cutoff = new Date('2026-11-25T00:00:00Z');
  const items = helpers.parseSitemapXml(ltSitemap(1373), cutoff, /londontheatre\.co\.uk\/reviews\/[^/]+$/);
  assert.equal(items.length, 1373);
  const b = helpers.bulkTouchedLastmod(items);
  assert.equal(b.bulk, true); assert.equal(b.day, '2026-12-01'); assert.equal(b.count, 1373);
  const week = ['2026-11-28', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'].map((d, i) => ({ url: `u${i}`, publishDate: d }));
  assert.equal(helpers.bulkTouchedLastmod(week).bulk, false);
  assert.equal(helpers.bulkTouchedLastmod([]).bulk, false);
  assert.equal(helpers.bulkTouchedLastmod(helpers.undateItems(items)).bulk, false, 'undated items carry no date');
});

async function censusRead(xml, sourceOverrides) {
  return census.enumerateCensusItemsDetailed('london-theatre', new Date('2026-11-25T00:00:00Z'), {
    fetchText: async () => xml, fetchViaSitemap: async () => [], log: () => {}, sourceOverrides,
  });
}

test('london-theatre and nytg census sources are flagged ignoreLastmod', () => {
  assert.equal(census.censusSourceFor('london-theatre').ignoreLastmod, true);
  assert.equal(census.censusSourceFor('nytg').ignoreLastmod, true);
});

test('census read of a bulk-touched sitemap leaves items undated even without the flag', async () => {
  const { LONDON_SOURCES } = require('./lib/outlet-census-sources');
  const unflagged = { ...LONDON_SOURCES['london-theatre'] }; delete unflagged.ignoreLastmod;
  const got = await censusRead(ltSitemap(200), { londonSources: { 'london-theatre': unflagged } });
  const nn = got.items.find((i) => /review-nine-night-at-trafalgar-studios/.test(i.url));
  assert.ok(nn, 'item still listed');
  assert.equal(nn.publishDate, null, 'the 2026-12-01 lastmod is not used as its publish date');
  assert.equal(nn.dateUntrusted, true);
  // Only the bulk day loses its dates: a real dated entry on another day keeps it.
  const mixed = ltSitemap(200).replace('</urlset>', '<url><loc>https://www.londontheatre.co.uk/reviews/new-show-review-kiln-theatre</loc><lastmod>2026-11-28</lastmod></url></urlset>');
  const got2 = await censusRead(mixed, { londonSources: { 'london-theatre': unflagged } });
  assert.equal(got2.items.find((i) => /new-show-review/.test(i.url)).publishDate, '2026-11-28');
});

const nineNight2026 = {
  id: 'nine-night-off-west-end-2026', title: 'Nine Night', category: 'off-west-end', status: 'open',
  previewsStartDate: '2026-11-12', openingDate: '2026-11-20', closingDate: '2027-01-09', venue: 'Kiln Theatre',
  creativeTeam: [{ name: 'Natasha Gordon', role: 'Playwright' }], cast: [],
};

test('feedMatchCandidates: an undated title match needs the page date', () => {
  assert.deepEqual(helpers.feedMatchCandidates([nineNight2026], { confirmAll: true, publishDate: null }).map((c) => c.needsPageDate), [true]);
  assert.deepEqual(helpers.feedMatchCandidates([nineNight2026], { confirmAll: true, publishDate: '2026-11-21' }).map((c) => !!c.needsPageDate), [false]);
  assert.equal(helpers.feedMatchCandidates([nineNight2026], { confirmAll: false, publishDate: null }).length, 0, 'open show, no confirmAll: matched directly, not here');
});

test('poller: an item whose sitemap date was dropped is page-confirmed, never filed on the title', () => {
  const src = fs.readFileSync(new URL('./outlet-listing-poller.js', import.meta.url), 'utf8');
  assert.match(src, /const confirmAll = outletCfg\.pageConfirmAll \|\| viaCensus \|\| !!dateUntrusted;/);
  assert.match(src, /notReviewsOnly, dateUntrusted \} of articles\)/);
  assert.deepEqual(helpers.undateItems([{ url: 'a', publishDate: '2026-12-01' }]), [{ url: 'a', publishDate: null, dateUntrusted: true }]);
});

test('Nine Night: the 2018 Trafalgar review is not confirmed for the 2026 Kiln run; the 2026 review is', async () => {
  const run = async (html, publishDate = null) => poller.confirmOnPage('https://www.londontheatre.co.uk/reviews/x',
    helpers.feedMatchCandidates([nineNight2026], { confirmAll: true, publishDate }),
    { fetched: 0, confirmed: 0, unconfirmed: 0, failed: 0, overBudget: 0 },
    { fetcher: async () => html, activeShows: [nineNight2026], publishDate });
  // What 2026-12-02 did: the bulk lastmod stood in as the publish date, so the page's 2018 date was never read.
  assert.deepEqual((await run(fixture('londontheatre-nine-night-trafalgar-2018.html'), '2026-12-01')).map((s) => s.id), ['nine-night-off-west-end-2026'],
    'with a bulk lastmod as its date the 2018 review passes: that date must be dropped (census test above)');
  assert.deepEqual((await run(fixture('londontheatre-nine-night-trafalgar-2018.html'))).map((s) => s.id), [], '2018 page date is outside the 2026 run');
  assert.deepEqual((await run(fixture('londontheatre-nine-night-kiln-2026.html'))).map((s) => s.id), ['nine-night-off-west-end-2026']);
});
