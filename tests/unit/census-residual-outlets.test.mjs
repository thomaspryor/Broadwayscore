// BRO-9595: class guard for the residual outlets the census could not list (Front Row Center, Talkin' Broadway,
// Cititour, Culture Sauce host move, silent zeros). Loads the real modules; nothing is copied into this file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const census = require('../../scripts/lib/outlet-census.js');
const { SOURCES } = require('../../scripts/lib/outlet-census-sources.js');

const walk = (v, f) => { f(v); if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x, f); };

test('Front Row Center reads the public WordPress API first, then the Yoast post sitemaps, never the dead sitemap', () => {
  const src = SOURCES['front-row-center'];
  assert.equal(src.kind, 'composite');
  assert.equal(src.parts[0].kind, 'wp-json');
  assert.match(src.parts[0].apiBase, /^https:\/\/thefrontrowcenter\.com\/wp-json\/wp\/v2\/posts$/);
  assert.equal(src.parts[1].kind, 'sitemap');
  assert.match(src.parts[1].url, /sitemap_index\.xml$/);
  assert.ok(src.parts[1].childFilter('https://thefrontrowcenter.com/post-sitemap3.xml'));
  assert.ok(!src.parts[1].childFilter('https://thefrontrowcenter.com/post_tag-sitemap3.xml'));
  assert.ok(src.parts.every((p) => p.sourceSaysReview === true), 'a review blog: every post counts, per part');
  assert.ok(!JSON.stringify(src, (k, v) => (typeof v === 'function' ? 'fn' : v)).includes('sitemap-index-1'), 'the 404 sitemap-index-1.xml is gone');
});

test('Front Row Center sgcaptcha is never routed around: no proxy chain on any of its routes', () => {
  walk(SOURCES['front-row-center'], (n) => {
    if (n && typeof n === 'object') {
      assert.notEqual(n.proxyRetry, true, 'proxyRetry would send a challenged request through the paid proxy chain');
      assert.ok(!n.ignoreDomainSkips, 'no tier opt-ins for Front Row Center');
    }
  });
});

test('Culture Sauce is read on its live host (culturesauce.net answers 429 and redirects away)', () => {
  assert.match(SOURCES.culturesauce.apiBase, /^https:\/\/culturesauce\.com\//);
});

test('partFailed: a route that listed nothing and stopped short failed; an empty complete walk did not', () => {
  assert.equal(census.partFailed({ items: [], notes: ['page 1: fetch failed (boom)'] }), true);
  assert.equal(census.partFailed({ items: [], notes: ['page 1: HTTP 403'] }), true);
  assert.equal(census.partFailed({ items: [], notes: [] }), false);
  assert.equal(census.partFailed({ items: [{ url: 'https://x.test/a' }], notes: ['page 2: HTTP 503'] }), false);
});

const rep = (status, enumerated, extra = {}) => ({ source: { status, enumerated, ...extra } });

test('a complete report is kept when the main route failed, even if an extra route listed items', () => {
  assert.equal(census.shouldKeepPreviousReport(rep('complete', 300), rep('incomplete', 40, { primaryFailed: true })), true);
});

test('a complete report is still replaced by a partial run whose main route read', () => {
  assert.equal(census.shouldKeepPreviousReport(rep('complete', 300), rep('incomplete', 250)), false);
});

test('a previously unreadable outlet takes a partial report (cititour-style: never had a complete one)', () => {
  assert.equal(census.shouldKeepPreviousReport(rep('unreadable', 0), rep('incomplete', 12, { primaryFailed: true })), false);
});

test('the existing keep rules still hold (unreadable and empty-incomplete runs)', () => {
  assert.equal(census.shouldKeepPreviousReport(rep('complete', 300), rep('unreadable', 0)), true);
  assert.equal(census.shouldKeepPreviousReport(rep('complete', 300), rep('incomplete', 0)), true);
  assert.equal(census.shouldKeepPreviousReport(rep('complete', 300), rep('complete', 301)), false);
});

test('knownUnreachable names Talkin\' Broadway and Cititour with their corpus counts, small outlets included', () => {
  const reports = [
    { outletId: 'talkinbroadway', source: { kind: 'unreadable', status: 'unreadable' }, corpusSide: { rowsInWindow: 828 } },
    { outletId: 'cititour', source: { kind: 'unreadable', status: 'unreadable' }, corpusSide: { rowsInWindow: 12 } }, // under blindOutlets' 100-row bar
    { outletId: 'amny', source: { kind: 'wp-json', status: 'complete', enumerated: 469 }, corpusSide: { rowsInWindow: 500 } },
  ];
  const list = census.knownUnreachable(reports, SOURCES);
  const ids = list.map((b) => b.outletId);
  assert.ok(ids.includes('talkinbroadway') && ids.includes('cititour'));
  assert.ok(!ids.includes('amny'));
  assert.equal(list.find((b) => b.outletId === 'cititour').rows, 12);
  assert.equal(list[0].outletId, 'talkinbroadway', 'biggest corpus first');
  assert.match(list.find((b) => b.outletId === 'talkinbroadway').why, /Cloudflare/);
});

test('every unreadable source in the config is listed even with no report on disk (a silent zero cannot recur)', () => {
  const configured = Object.entries(SOURCES).filter(([, c]) => c.kind === 'unreadable').map(([id]) => id);
  assert.ok(configured.length >= 2);
  const listed = census.knownUnreachable([], SOURCES).map((b) => b.outletId);
  for (const id of configured) assert.ok(listed.includes(id), `${id} is configured unreadable but missing from the known-unreachable list`);
  for (const b of census.knownUnreachable([], SOURCES)) assert.equal(b.rows, null);
});

test('a readable source whose last run listed nothing is known-unreachable too', () => {
  const reports = [{ outletId: 'amny', source: { kind: 'wp-json', status: 'incomplete', enumerated: 0, notes: ['page 1: HTTP 403'] }, corpusSide: { rowsInWindow: 5 } }];
  assert.deepEqual(census.knownUnreachable(reports, {}).map((b) => b.outletId), ['amny']);
});

test('the Talkin\' Broadway and Cititour reasons carry the dated Cloudflare probe, not the old guess', () => {
  for (const id of ['talkinbroadway', 'cititour']) {
    assert.equal(SOURCES[id].kind, 'unreadable');
    assert.match(SOURCES[id].reason, /2026-12-19/);
    assert.match(SOURCES[id].reason, /Cloudflare/);
  }
});

// ── composite merge (the real function the census runs) ──────────────────────
const wpPart = { kind: 'wp-json', sourceSaysReview: true };
const smPart = { kind: 'sitemap', sourceSaysReview: true, headlineFromSlug: true, fullCoverage: true };
const it = (u, h) => ({ url: u, headline: h });

test('mergeCompositeParts: a thrown API route still lets the sitemap route count; the sitemap replaces, not freezes, the old report', () => {
  const m = census.mergeCompositeParts([
    { part: wpPart, got: undefined, threw: new Error('HTTP 403') },
    { part: smPart, got: { items: [it('https://x.test/2026/12/a-show/')], notes: [] }, threw: null },
  ]);
  assert.equal(m.items.length, 1);
  assert.equal(m.primaryFailed, false, 'a full-coverage route read, so this is an ordinary partial run');
  assert.ok(m.notes.some((n) => /^wp-json: page 1: fetch failed \(HTTP 403\)/.test(n)));
  assert.ok(census.isIncompleteEnumeration(m.notes), 'still reported incomplete');
});

test('mergeCompositeParts: sitemap items get a slug headline from their own route; API headlines are kept', () => {
  const m = census.mergeCompositeParts([
    { part: wpPart, got: { items: [it('https://x.test/2026/12/a-show/', 'A Show: Real Title')], notes: [] }, threw: null },
    { part: smPart, got: { items: [it('https://x.test/2026/12/a-show/'), it('https://x.test/2026/11/other-show/')], notes: [] }, threw: null },
  ]);
  assert.equal(m.items.length, 2, 'first route wins a duplicate URL');
  assert.equal(m.items[0].headline, 'A Show: Real Title');
  assert.ok(m.items[1].headline && /other show/i.test(m.items[1].headline));
  assert.ok(m.items.every((i) => i.partSaysReview === true));
  assert.equal(m.primaryFailed, false);
});

test('mergeCompositeParts: without a full-coverage route a failed main route is primaryFailed (sitemap + partial extra)', () => {
  const m = census.mergeCompositeParts([
    { part: { kind: 'sitemap' }, got: { items: [], notes: ['child sitemap-1.xml: HTTP 503'] }, threw: null },
    { part: { kind: 'cdx' }, got: { items: [it('https://x.test/old')], notes: [] }, threw: null },
  ]);
  assert.equal(m.primaryFailed, true);
});

test('mergeCompositeParts: every route throwing fails the outlet; a healthy main route is not primaryFailed', () => {
  assert.throws(() => census.mergeCompositeParts([{ part: wpPart, threw: new Error('a') }, { part: smPart, threw: new Error('b') }]), /b/);
  const ok = census.mergeCompositeParts([{ part: wpPart, got: { items: [it('https://x.test/a')], notes: [] }, threw: null }, { part: smPart, got: { items: [], notes: [] }, threw: null }]);
  assert.equal(ok.primaryFailed, false);
});

test('Front Row Center marks its sitemap route fullCoverage (so a blocked API cannot freeze its report)', () => {
  assert.equal(SOURCES['front-row-center'].parts[1].fullCoverage, true);
  assert.equal(SOURCES['front-row-center'].parts[1].headlineFromSlug, true);
});
