// LIVE-DATA-LANE: reads data/shows.json, data/grosses.json and the gold lists (untracked core data) through src/lib and renders the real pages. Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
'use strict';
/**
 * App Collections + Gold Lists feeds (BRO-9116 Phase 2) on real data. Each
 * check renders the REAL web page (server component + BrowseListClient, as
 * static markup) and compares its /show/ links, in order, with the feed rows
 * scripts/generate-mobile-collections.js writes. That pins
 * src/lib/browse-display-order.ts (the feed's copy of BrowseListClient's first
 * render) to the component itself. Pages draw the first 100 rows on first
 * load, so a longer list is compared on that prefix.
 * Also: every file carries v + generatedAt, no slug collides, and index + the
 * largest list fits the 30 KB gzip budget.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { buildBrowseFeed, buildGoldFeed, sizes } = require('../../scripts/generate-mobile-collections.js');
const { BUDGET_GZIP_BYTES } = require('../../scripts/check-mobile-json-budget.js');
const { getShowById } = require('../../src/lib/data-core.ts');
const { getSeasonsForList } = require('../../src/lib/data-gold-list-badges.ts');
const { goldSeasonKey } = require('../../src/lib/mobile-gold-lists.ts');

const ROOT = path.join(__dirname, '..', '..');
// react / next resolve from the checkout (the worktree's node_modules may be a link).
const fromRoot = (m) => require(path.join(ROOT, 'node_modules', m));
const React = fromRoot('react');
const { renderToStaticMarkup } = fromRoot('react-dom/server');
const { AppRouterContext } = fromRoot('next/dist/shared/lib/app-router-context.shared-runtime');
const BrowseListClient = require('../../src/components/BrowseListClient.tsx').default;
const page = (rel) => require(path.join(ROOT, 'src/app', rel)).default;

const GENERATED_AT = '2026-01-01T00:00:00.000Z';
const browse = buildBrowseFeed({ generatedAt: GENERATED_AT });
const gold = buildGoldFeed({ generatedAt: GENERATED_AT });

const ROUTER = { push() {}, replace() {}, refresh() {}, prefetch() {}, back() {}, forward() {} };
function showLinks(element) {
  const html = renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: ROUTER }, element));
  const out = [];
  for (const m of html.matchAll(/href="\/show\/([^"?#]+)"/g)) if (out[out.length - 1] !== m[1]) out.push(m[1]);
  return out;
}

/** The BrowseListClient element inside a page's returned tree (the list, without the page chrome). */
function findListElement(node) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = findListElement(n);
      if (hit) return hit;
    }
    return null;
  }
  if (node.type === BrowseListClient) return node;
  return node.props ? findListElement(node.props.children) : null;
}

const rowSlugs = (rows) => rows.map((r) => getShowById(r[0])?.slug ?? `<unknown id ${r[0]}>`);

async function assertListParity(feedSlug, pagePath, params) {
  const file = browse.files.get(feedSlug);
  assert.ok(file, `no feed file for ${feedSlug}`);
  const tree = await page(pagePath)({ params: Promise.resolve(params) });
  const list = findListElement(tree);
  assert.ok(list, `${pagePath} no longer renders BrowseListClient`);
  // beforeControls is a shelf of other shows above the list (tours hub), not list rows.
  const web = showLinks(React.cloneElement(list, { beforeControls: undefined }));
  assert.ok(web.length >= Math.min(file.rows.length, 20), `${feedSlug}: page drew ${web.length} links for ${file.rows.length} rows`);
  assert.deepEqual(rowSlugs(file.rows).slice(0, web.length), web, `${feedSlug} row order differs from the web page`);
  return { web: web.length, rows: file.rows.length };
}

test('browse NYC list (closing sort + section headings) matches /browse/broadway-shows-closing-soon', async () => {
  await assertListParity('broadway-shows-closing-soon', 'browse/[slug]/page.tsx', { slug: 'broadway-shows-closing-soon' });
});

test('browse custom-sort list matches /browse/broadway-ticket-prices', async () => {
  await assertListParity('broadway-ticket-prices', 'browse/[slug]/page.tsx', { slug: 'broadway-ticket-prices' });
});

test('West End list matches /browse/west-end-shows (first render prefix)', async () => {
  const r = await assertListParity('west-end-shows', 'browse/[slug]/page.tsx', { slug: 'west-end-shows' });
  assert.equal(browse.files.get('west-end-shows').market, 'london');
  assert.ok(r.rows > r.web, 'expected a list longer than the first render');
});

test('tours hub keeps the first status bucket like /browse/broadway-national-tours', async () => {
  await assertListParity('broadway-national-tours', 'browse/[slug]/page.tsx', { slug: 'broadway-national-tours' });
});

test('best-of list matches /best/musicals', async () => {
  await assertListParity('best-musicals', 'best/[category]/page.tsx', { category: 'musicals' });
});

test('ranked guide matches /guides/broadway-shows-under-100', async () => {
  const file = browse.files.get('guide-broadway-shows-under-100');
  assert.ok(file, 'guide feed missing');
  const tree = await page('guides/[slug]/page.tsx')({ params: Promise.resolve({ slug: 'broadway-shows-under-100' }) });
  assert.deepEqual(rowSlugs(file.rows), showLinks(tree).slice(0, file.rows.length));
});

async function assertGoldParity(type, season) {
  const file = gold.files.get(type);
  assert.ok(file, `no gold feed for ${type}`);
  const rows = file.seasons[goldSeasonKey(season)];
  assert.ok(rows && rows.length > 0, `${type} ${season}: no rows`);
  const tree = season === 'all-time'
    ? await page('lists/[listType]/all-time/page.tsx')({ params: Promise.resolve({ listType: type }) })
    : await page('lists/[listType]/[season]/page.tsx')({ params: Promise.resolve({ listType: type, season }) });
  assert.deepEqual(rowSlugs(rows), showLinks(tree), `${type} ${season} order differs from the web page`);
  rows.forEach((r, i) => assert.ok(Number.isInteger(r[4]) && r[4] >= 1 && (i === 0 || r[4] >= rows[i - 1][4]), `${type} rank not ascending at ${i}`));
}

test('gold: critical-gold all-time matches /lists/critical-gold/all-time', async () => {
  await assertGoldParity('critical-gold', 'all-time');
});

test('gold: audience-gold-west-end newest season matches its /lists season page', async () => {
  await assertGoldParity('audience-gold-west-end', getSeasonsForList('audience-gold-west-end')[0]);
});

test('every file carries v and generatedAt; slugs unique; indexes list every file', () => {
  for (const feed of [browse, gold]) {
    assert.equal(feed.index.v, 1);
    assert.equal(feed.index.generatedAt, GENERATED_AT);
    for (const f of feed.files.values()) {
      assert.equal(f.v, 1);
      assert.equal(f.generatedAt, GENERATED_AT);
    }
  }
  const slugs = browse.index.lists.map((l) => l.slug);
  assert.equal(new Set(slugs).size, slugs.length, 'duplicate collection slug');
  assert.deepEqual(new Set(slugs), new Set(browse.files.keys()));
  for (const l of browse.index.lists) assert.equal(l.count, browse.files.get(l.slug).rows.length, `${l.slug} count`);
  assert.deepEqual(gold.index.types.map((t) => t.type), [...gold.files.keys()]);
  for (const t of gold.index.types) assert.deepEqual(t.seasons, Object.keys(gold.files.get(t.type).seasons));
  for (const k of ['browse', 'best', 'guide']) assert.ok(browse.index.lists.some((l) => l.kind === k), `no ${k} lists`);
  assert.ok(browse.index.lists.some((l) => l.market === 'london'), 'no London lists');
});

test('first load (index + largest file) fits the 30 KB gzip budget', () => {
  for (const [name, feed] of [['browse', browse], ['gold', gold]]) {
    const index = sizes(JSON.stringify(feed.index)).gzip;
    const largest = Math.max(...[...feed.files.values()].map((f) => sizes(JSON.stringify(f)).gzip));
    assert.ok(index + largest <= BUDGET_GZIP_BYTES, `${name}: ${index} + ${largest} B gzip > ${BUDGET_GZIP_BYTES}`);
  }
});
