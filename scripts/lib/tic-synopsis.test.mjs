// LIVE-DATA-LANE: add-show-action reads data/retired-show-ids.json (untracked core data), same as tic-daily.test.mjs.
// BRO-9410: regional TIC pages had no About section because staging dropped the listing description.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildShowEntry, listingSynopsis } = require('./tic-stage.js');
const { backfillSynopses, pickSynopsisBackfill, applySynopsisFills } = require('./tic-daily.js');
const { applyAddShow } = require('./add-show-action.js');
const { getCity } = require('./tic-cities.js');

const DESC = 'Flying Monkeys follows two transport agents working in the so-called "troubled teen industry." Hired by a desperate mother, they arrive in the middle of the night to take her daughter to a treatment program.';
const detail = { empty: false, title: 'Flying Monkeys', venue: 'Redtwist Theatre', address: '1044 W Bryn Mawr Ave Chicago', showType: 'Play', description: DESC, closingDate: '2027-01-17' };
const page = { id: 13520, slug: 'flying-monkeys', title: 'Flying Monkeys', venue: 'Redtwist Theatre', reviews: [] };

test('a staged show keeps its listing description as the About text', () => {
  const e = buildShowEntry({ page, detail, dates: { openingDate: '2026-12-08' }, discoveredAt: '2026-12-11' });
  assert.equal(e.synopsis, DESC);
  assert.equal(e.synopsisSource, undefined, 'add-show stamps it');
});

test('listingSynopsis refuses an empty, epigraph-only or chrome description', () => {
  const show = { id: 'x-regional-2026', title: 'X', status: 'open' };
  assert.equal(listingSynopsis(show, { empty: false, description: '' }), '');
  assert.equal(listingSynopsis(show, { empty: false, description: '"One morning, upon awakening from agitated dreams, Gregor Samsa found himself, in his bed, transformed into a monstrous vermin."' }), '');
  assert.equal(listingSynopsis(show, { empty: true }), '');
});

const url = (slug, id, host = 'www.theatreinchicago.com') => [`https://${host}/${slug}/${id}/`];

test('backfill fills from the row\'s own listing, running shows first, and reports every attempt', async () => {
  const shows = [
    { id: 'old-regional-2019', title: 'Old', category: 'regional', status: 'closed', openingDate: '2019-01-01', evidenceUrls: url('old', 1) },
    { id: 'flying-monkeys-regional-2026', title: 'Flying Monkeys', category: 'regional', status: 'open', openingDate: '2026-12-08', evidenceUrls: url('flying-monkeys', 13520) },
    { id: 'has-regional-2026', title: 'Has', category: 'regional', status: 'open', synopsis: 'Already here.', evidenceUrls: url('has', 3) },
    { id: 'bway', title: 'B', category: 'broadway', status: 'open', evidenceUrls: url('b', 4) },
    { id: 'broken-regional-2025', title: 'Broken', category: 'regional', status: 'closed', openingDate: '2025-01-01', evidenceUrls: url('broken', 5) },
  ];
  assert.deepEqual(pickSynopsisBackfill(shows, {}, '2026-12-15').map((s) => s.id), ['flying-monkeys-regional-2026', 'broken-regional-2025', 'old-regional-2019']);
  const asked = [];
  const io = { detail: async (p) => {
    asked.push(p);
    if (p.id === 5) throw new Error('timeout');
    return p.id === 13520 ? detail : { empty: false, title: 'Old', description: '' };
  } };
  const { fills, attempted } = await backfillSynopses({ shows, tried: {}, today: '2026-12-15', io, city: getCity('chicago') });
  assert.deepEqual(fills.map((f) => f.id), ['flying-monkeys-regional-2026']);
  assert.deepEqual(attempted, ['flying-monkeys-regional-2026', 'broken-regional-2025', 'old-regional-2019']);
  assert.deepEqual(asked[0], { id: 13520, slug: 'flying-monkeys' });
  assert.equal(shows[1].synopsis, undefined, 'backfill itself writes nothing');
  const tried = Object.fromEntries(attempted.map((id) => [id, '2026-12-15']));
  assert.deepEqual(pickSynopsisBackfill(shows, tried, '2026-12-20').map((s) => s.id), []);
  assert.equal(pickSynopsisBackfill(shows, tried, '2027-03-01').length, 3, 'retried after 60 days');
});

test('only the newest row of a listing id is filled, and only when the listing title is that show', async () => {
  const shows = [
    { id: 'carol-regional-2024', title: 'A Christmas Carol', category: 'regional', status: 'closed', openingDate: '2024-11-20', evidenceUrls: url('a-christmas-carol', 77, 'www.theatreindc.com') },
    { id: 'carol-regional-2026', title: 'A Christmas Carol', category: 'regional', status: 'open', openingDate: '2026-11-20', evidenceUrls: url('a-christmas-carol', 77, 'www.theatreindc.com') },
    { id: 'other-regional-2026', title: 'Other Play', category: 'regional', status: 'open', openingDate: '2026-11-01', evidenceUrls: url('other', 78, 'www.theatreindc.com') },
  ];
  const dc = getCity('dc');
  assert.deepEqual(pickSynopsisBackfill(shows, {}, '2026-12-15', dc).map((s) => s.id), ['carol-regional-2026', 'other-regional-2026']);
  const io = { detail: async (p) => ({ empty: false, title: p.id === 77 ? 'A Christmas Carol' : 'Something Else', description: DESC }) };
  const { fills } = await backfillSynopses({ shows, tried: {}, today: '2026-12-15', io, city: dc });
  assert.deepEqual(fills.map((f) => f.id), ['carol-regional-2026']);
});

test('applySynopsisFills leaves a row another writer filled meanwhile', () => {
  const shows = [{ id: 'a', synopsis: '' }, { id: 'b', synopsis: 'Written by someone else.' }];
  assert.deepEqual(applySynopsisFills(shows, [{ id: 'a', text: DESC }, { id: 'b', text: DESC }, { id: 'gone', text: DESC }]), ['a']);
  assert.equal(shows[0].synopsisSource, 'listing');
  assert.equal(shows[1].synopsis, 'Written by someone else.');
});

test('add-show stamps a calling script\'s source, refuses a plan-supplied one, and defaults to manual', () => {
  const base = { title: 'T', slug: 'x', venue: 'Redtwist Theatre, Chicago, IL', status: 'open', type: 'play', category: 'regional', market: 'regional', openingDate: '2026-12-08' };
  const shows = [];
  const r1 = applyAddShow(shows, { type: 'add-show', show: { ...base, id: 't-regional-2026', slug: 't-regional-2026', synopsis: DESC } }, { synopsisSource: 'listing' });
  assert.ok(r1.ok, r1.reason || r1.error);
  assert.equal(shows.find((s) => s.id === 't-regional-2026').synopsisSource, 'listing');
  const r2 = applyAddShow(shows, { type: 'add-show', show: { ...base, title: 'U', id: 'u-regional-2026', slug: 'u-regional-2026', synopsis: DESC } }, { synopsisSource: 'made-up' });
  assert.ok(r2.ok, r2.reason || r2.error);
  assert.equal(shows.find((s) => s.id === 'u-regional-2026').synopsisSource, 'manual');
  const r3 = applyAddShow(shows, { type: 'add-show', show: { ...base, title: 'V', id: 'v-regional-2026', slug: 'v-regional-2026', synopsis: DESC, synopsisSource: 'listing' } });
  assert.equal(r3.ok, false);
});
