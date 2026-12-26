// LIVE-DATA-LANE: reads data/shows.json via data-core. Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// Owner, 2026-12-21: comedy, dance and magic get their own section, and one in a
// West End theatre is labelled West End.
import '../../scripts/lib/skip-file-unless-core-data.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const previousFeatures = process.env.NEXT_PUBLIC_FEATURES;
process.env.NEXT_PUBLIC_FEATURES = [previousFeatures, 'westEnd'].filter(Boolean).join(',');
const unregister = require('tsx/cjs/api').register();
const previousReact = globalThis.React;
globalThis.React = require('react');
const core = require('../../src/lib/data-core');
const { isEventShow } = require('../../src/lib/genre');
const { settledLondonCategory } = require('../../scripts/lib/london-category');
const { SHELF_MAX_ITEMS } = require('../../src/lib/market-list-window');
const WestEndPage = require('../../src/app/west-end/page').default;
after(() => {
  unregister();
  if (previousReact === undefined) delete globalThis.React; else globalThis.React = previousReact;
  if (previousFeatures === undefined) delete process.env.NEXT_PUBLIC_FEATURES; else process.env.NEXT_PUBLIC_FEATURES = previousFeatures;
});

const events = core.getLondonEventShows();
const live = events.filter(s => s.status !== 'closed' && s.status !== 'announced');

test('the genre never moves a London event out of the market its theatre gives it', () => {
  assert.ok(events.length > 0, 'real London events exist');
  for (const s of events) {
    const byVenue = settledLondonCategory({ ...s, genre: undefined }).category;
    assert.equal(settledLondonCategory(s).category, byVenue, `${s.id} at ${s.venue}`);
  }
  assert.equal(settledLondonCategory({ category: 'off-west-end', venue: 'Apollo Theatre', genre: 'magic' }).category, 'west-end');
});

test('no comedy, dance or magic in the plays and musicals list', () => {
  for (const s of core.getWestEndShows()) assert.ok(!isEventShow(s), s.id);
});

test('/west-end gives live events their own shelf, open shows first', () => {
  let client;
  (function walk(node) {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node?.props) return;
    if (node.props.marketOpenCounts) client = node;
    walk(node.props.children);
  })(WestEndPage());
  const got = client.props.eventShows;
  assert.equal(got.length, Math.min(live.length, SHELF_MAX_ITEMS));
  const firstUpcoming = got.findIndex(s => s.status === 'upcoming');
  if (firstUpcoming >= 0) assert.ok(got.slice(firstUpcoming).every(s => s.status === 'upcoming'));
});

test('the browse page lists the same events', () => {
  const list = core.getBrowseList('london-comedy-dance-events');
  assert.deepEqual(list.shows.map(s => s.id).sort(), events.filter(s => s.status !== 'closed').map(s => s.id).sort());
});

test('every London and Off-Broadway list page wears its own market header', () => {
  const { BROWSE_PAGES } = require('../../src/config/browse-pages');
  const { getMarketFromPath } = require('../../src/hooks/useCurrentMarket');
  const want = { 'west-end': 'west-end', 'london-events': 'west-end', 'off-west-end': 'off-west-end', 'off-broadway': 'off-broadway' };
  const pages = Object.values(BROWSE_PAGES).filter(p => want[p.source]);
  assert.ok(pages.length > 10);
  for (const p of pages) assert.equal(getMarketFromPath(`/browse/${p.slug}`), want[p.source], p.slug);
});

test('a closed West End event stays findable in the West End archive', () => {
  const { belongsOnWestEndArchive } = require('../../scripts/lib/london-listing');
  for (const s of events) assert.ok(belongsOnWestEndArchive(s), s.id);
});

test('site and scripts agree on what an event is, and an EVENT pill means the events section', () => {
  const script = require('../../scripts/lib/genre-classification').isEventShow;
  for (const s of core.getAllShows()) assert.equal(script(s), isEventShow(s), s.id);
  assert.ok(isEventShow({ type: 'special' }), 'Taylor Mac: Holiday Sauce sat under theatre with an EVENT pill');
  assert.ok(!isEventShow({ type: 'opera', genre: 'dance' }));
});
