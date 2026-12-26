'use strict';
// LIVE-DATA-LANE: the builders it requires load data/grosses.json, data/audience-buzz.json and data/site-image-versions.json (untracked core data) at import time, so it runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-8107).
/**
 * App Collections + Gold Lists feeds (BRO-9116 Phase 2): the pure helpers
 * behind public/data/browse/ and public/data/gold/. require()s the real
 * builders (§15); its assertions use fixtures, but its imports load core data (see the LIVE-DATA-LANE line). Real-data
 * parity against the rendered web pages is
 * tests/unit/mobile-browse-collections-live.test.js.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

require('module').createRequire(__filename)('tsx/cjs');
const mc = require('../../src/lib/mobile-collections.ts');
const order = require('../../src/lib/browse-display-order.ts');
const gold = require('../../src/lib/mobile-gold-lists.ts');

const ROOT = path.join(__dirname, '..', '..');
const show = (id, status, score, extra = {}) => ({
  id, slug: id, title: id.toUpperCase(), status, category: 'broadway', type: 'musical',
  criticScore: score === null ? null : { score, reviewCount: 30, tier1Count: 5, tier2Count: 5 },
  images: { thumbnail: `/images/shows/${id}/thumbnail.webp` },
  ...extra,
});

test('slug prefixes and collision guard', () => {
  assert.equal(mc.bestCollectionSlug('musicals'), 'best-musicals');
  assert.equal(mc.guideCollectionSlug('broadway-shows-under-100'), 'guide-broadway-shows-under-100');
  assert.doesNotThrow(() => mc.assertUniqueCollectionSlugs([{ slug: 'a', kind: 'browse' }, { slug: 'best-a', kind: 'best' }]));
  assert.throws(() => mc.assertUniqueCollectionSlugs([{ slug: 'best-a', kind: 'browse' }, { slug: 'best-a', kind: 'best' }]), /slug collision/);
  assert.throws(() => mc.assertUniqueCollectionSlugs([{ slug: 'index', kind: 'browse' }]), /slug collision/);
});

test('market from page source', () => {
  assert.equal(mc.collectionMarketForSource('west-end'), 'london');
  assert.equal(mc.collectionMarketForSource('off-west-end'), 'london');
  assert.equal(mc.collectionMarketForSource('tour'), 'nyc');
  assert.equal(mc.collectionMarketForSource(undefined), 'nyc');
  assert.equal(mc.collectionMarketForSource('regional'), null);
});

test('row: thumbnail only for the first ROWS_WITH_IMAGE rows; score rounded', () => {
  const s = show('a', 'open', 81.6);
  assert.equal(mc.ROWS_WITH_IMAGE, 100);
  const first = mc.collectionRow(s, 'note', undefined, 0);
  assert.equal(first[0], 'a');
  assert.equal(first[2], '/images/shows/a/thumbnail.webp');
  assert.equal(first[3], 82);
  assert.equal(first[4], 'note');
  assert.equal(mc.collectionRow(s, '', undefined, 100)[2], null);
  assert.equal(mc.collectionRow(s, '', undefined, 100)[4], null, 'empty note becomes null');
});

test('notes: performances, opens, closing', () => {
  assert.equal(mc.performancesNote(14500), '14,500 performances');
  assert.equal(mc.performancesNote(0), null);
  assert.match(mc.opensNote(show('u', 'upcoming', null, { openingDate: '2027-01-07' })), /^Opens /);
  assert.equal(mc.opensNote(show('o', 'open', 80)), null);
  assert.match(mc.closingNote(show('c', 'open', 80, { closingDate: '2027-01-04' })), /^Closes /);
});

test('display order: critics sort puts shows without enough reviews last; tours hub keeps the first status bucket', () => {
  const thin = show('thin', 'open', 99, { criticScore: { score: 99, reviewCount: 1, tier1Count: 0, tier2Count: 0 } });
  const rows = order.browseDisplayOrder([show('lo', 'open', 60), thin, show('hi', 'open', 90)], { defaultSort: 'score' });
  assert.deepEqual(rows.map((s) => s.id), ['hi', 'lo', 'thin']);

  const tour = [show('closed1', 'closed', 90), show('soon1', 'upcoming', null), show('road1', 'open', 70, { openingDate: '2024-01-01' }), show('road2', 'open', 70, { openingDate: '2025-01-01' })];
  const hub = order.browseDisplayOrder(tour, { defaultSort: order.browsePageDefaultSort({ source: 'tour' }), statusFilter: true });
  assert.deepEqual(hub.map((s) => s.id), ['road2', 'road1']);
  assert.equal(order.browsePageDefaultSort({ customSort: () => 0, sort: 'score' }), 'custom');
  assert.equal(order.browseInitialSortState('closing-date'), 'closing');
});

test('gold: season keys, type order, row shapes per list kind', () => {
  assert.equal(gold.goldSeasonKey('2025-2026'), '2025-26');
  assert.equal(gold.goldSeasonKey('1999-2000'), '1999-00');
  assert.equal(gold.goldSeasonKey('all-time'), 'all-time');
  const types = gold.goldTypeOrder();
  assert.equal(types[0], 'critical-gold');
  assert.ok(types.includes('critical-gold-west-end'));
  assert.ok(types.indexOf('critical-gold-off-broadway') < types.indexOf('critical-gold-west-end'), 'New York before London');

  const e = { showId: 'x-2020', title: 'X', slug: 'x-2020', rank: 3, value: 87.4, displayValue: '87', season: 'all-time', thumbnail: '/t.webp', openingDate: '2020-02-01', closingDate: null, status: 'open' };
  const crit = gold.goldRow('critical-gold', e);
  assert.deepEqual(crit.slice(0, 5), ['x-2020', 'X', '/t.webp', 87, 3]);
  assert.match(crit[5], /^Opened /);
  const aud = gold.goldRow('audience-gold', { ...e, value: 95 });
  assert.equal(aud[3], null);
  assert.match(aud[5], /^Audience grade /);
  const bo = gold.goldRow('box-office-gold', { ...e, displayValue: '$1,000' });
  assert.equal(bo[3], null);
  assert.equal(bo[5], '$1,000 Gross/Perf');
  assert.equal(gold.goldRow('critical-gold', { ...e, thumbnail: null })[2], null);
  // A show in previews or not yet open reads TBD on the web season page.
  assert.equal(gold.goldRow('critical-gold', { ...e, status: 'previews' })[3], null);
  assert.equal(gold.goldRow('critical-gold', { ...e, status: 'upcoming' })[3], null);
});

test('collectionRowScore: TBD (null) for previews and upcoming shows, like the web ScoreBadge', () => {
  const base = { id: 'p', title: 'P', status: 'open', criticScore: { score: 72.4, reviewCount: 30 } };
  const open = mc.collectionRowScore(base);
  assert.equal(mc.collectionRowScore({ ...base, status: 'previews' }), null);
  assert.equal(mc.collectionRowScore({ ...base, status: 'upcoming' }), null);
  if (open !== null) assert.equal(open, 72);
});

test('gold build: all-time first, empty seasons dropped, v + generatedAt everywhere', () => {
  const e = (rank) => ({ showId: `s${rank}`, title: `S${rank}`, slug: `s${rank}`, rank, value: 90 - rank, displayValue: '', season: 'x', status: 'closed' });
  const lists = { 'all-time': [e(1), e(2)], '2025-2026': [e(1)], '2024-2025': [] };
  const b = gold.buildGoldListsMobile({
    generatedAt: '2026-12-10T00:00:00.000Z',
    types: ['critical-gold'],
    listFor: (_t, s) => lists[s] || [],
    seasonsFor: () => ['2025-2026', '2024-2025'],
  });
  assert.deepEqual(b.index, { v: 1, generatedAt: '2026-12-10T00:00:00.000Z', types: [{ type: 'critical-gold', title: b.files.get('critical-gold').title, seasons: ['all-time', '2025-26'] }] });
  const f = b.files.get('critical-gold');
  assert.equal(f.v, 1);
  assert.equal(f.generatedAt, '2026-12-10T00:00:00.000Z');
  assert.deepEqual(f.seasons['all-time'].map((r) => r[4]), [1, 2]);
});

test('build outputs are gitignored and named in the worktree cleanup registry', () => {
  const ignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8').split('\n');
  for (const p of ['public/data/browse/', 'public/data/gold/']) assert.ok(ignore.includes(p), `.gitignore lacks ${p}`);
  const { PREBUILD_OUTPUTS } = require('../../scripts/lib/worktree-ignored-inputs.js');
  for (const p of ['public/data/browse/', 'public/data/gold/']) assert.equal(PREBUILD_OUTPUTS[p], 'scripts/generate-mobile-collections.js');
});
