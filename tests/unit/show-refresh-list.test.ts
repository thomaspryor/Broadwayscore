/**
 * BRO-8056 step 1: the list-page reader (homepage today).
 *  - decideListOverlay: one kill read, one home read, only changed slices,
 *    one shared deadline, and every failure path is 'degraded' (never a
 *    partial overlay), driven by fake store reads (no network).
 *  - overlayForDecision / applyOverlay: degraded throws (ISR keeps the last
 *    good page), build => same array back, overlay swaps by id.
 *  - real data (skips without data/): a list show computed from a changed
 *    slice equals what the show page renders for the same slice.
 *
 * Run: npx tsx --test tests/unit/show-refresh-list.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import {
  decideListOverlay, READ_DEADLINE_ERROR, LIST_SLICE_CONCURRENCY,
  type RefreshDeps, type RefreshManifest, type StoreRead, type ListOverlayDecision,
} from '../../src/lib/show-refresh-core';
import { overlayForDecision, applyOverlay, ListOverlayDegraded } from '../../src/lib/show-render';

/* eslint-disable @typescript-eslint/no-require-imports */
const { sliceHash, SLICE_VERSION } = require('../../scripts/lib/show-refresh/slice');
/* eslint-enable @typescript-eslint/no-require-imports */

const ok = (value: unknown): StoreRead => ({ state: 'ok', value });
const ERR: StoreRead = { state: 'error', error: 'boom' };

function slice(id: string, slug: string, title = 'T') {
  return {
    sliceVersion: SLICE_VERSION, showId: id, row: { id, slug, title },
    reviews: [], blogReviews: [], audience: [], buzz: [], consensus: null, audienceBuzz: null,
    coverage: { cov: null, scorePublicSince: null, acked: false },
  };
}

/** n shows in the build; `changed` of them have a published slice that differs. */
function setup(n: number, changed: number, over: Partial<RefreshDeps> = {}) {
  const shows: RefreshManifest['shows'] = {};
  const home: Record<string, { hash: string }> = {};
  const slices = new Map<string, ReturnType<typeof slice>>();
  for (let i = 0; i < n; i++) {
    const id = `show-${i}`;
    const s = slice(id, `slug-${i}`);
    shows[id] = { slug: `slug-${i}`, hash: i < changed ? '0000000000000000' : sliceHash(s), held: false, imagesSig: 'x' };
    home[id] = { hash: sliceHash(s) };
    slices.set(id, s);
  }
  const manifest: RefreshManifest = { schema: 1, sliceVersion: SLICE_VERSION, manifestId: 'm1', buildInstant: Date.UTC(2026, 11, 1), shows };
  const calls: string[] = [];
  const deps: RefreshDeps = {
    enabled: true, manifest,
    readKill: async () => { calls.push('kill'); return ok({ schema: 1, killed: false, seq: 1 }); },
    readHome: async () => { calls.push('home'); return ok({ manifestId: 'm1', shows: home }); },
    readSlice: async (id) => { calls.push(`slice:${id}`); return ok(slices.get(id)); },
    sliceHash,
    ...over,
  };
  return { deps, calls, manifest, home, slices };
}

test('reads kill and home once and only the changed slices', async () => {
  const { deps, calls } = setup(40, 3);
  const d = await decideListOverlay(deps);
  assert.equal(d.kind, 'overlay');
  assert.deepEqual([...(d as Extract<ListOverlayDecision, { kind: 'overlay' }>).slices.keys()].sort(), ['show-0', 'show-1', 'show-2']);
  assert.equal(calls.filter(c => c === 'kill').length, 1);
  assert.equal(calls.filter(c => c === 'home').length, 1);
  assert.equal(calls.filter(c => c.startsWith('slice:')).length, 3);
});

test('only: shows the page cannot list are never read, so their bad slice cannot hold the page back', async () => {
  const { deps, calls, slices } = setup(40, 3, {});
  const bad = { ...deps, readSlice: async (id: string) => { calls.push(`slice:${id}`); return id === 'show-0' ? ERR : ok(slices.get(id)); } };
  const d = await decideListOverlay(bad, new Set(['show-1', 'show-2']));
  assert.equal(d.kind, 'overlay');
  assert.deepEqual(calls.filter(c => c.startsWith('slice:')).sort(), ['slice:show-1', 'slice:show-2']);
  assert.equal((await decideListOverlay(bad)).kind, 'degraded', 'without the filter the same bad slice degrades the list');
});

test('nothing changed: empty overlay, no slice reads', async () => {
  const { deps, calls } = setup(10, 0);
  const d = await decideListOverlay(deps);
  assert.equal(d.kind, 'overlay');
  assert.equal((d as Extract<ListOverlayDecision, { kind: 'overlay' }>).slices.size, 0);
  assert.deepEqual(calls, ['kill', 'home']);
});

test('build on purpose: flag off, no manifest, killed, no index, index of another build', async () => {
  const cases: Array<[string, Partial<RefreshDeps>]> = [
    ['flag off', { enabled: false }],
    ['no manifest', { manifest: null }],
    ['killed', { readKill: async () => ok({ schema: 1, killed: true, seq: 2 }) }],
    ['no index', { readHome: async () => ({ state: 'missing' }) }],
    ['other build', { readHome: async () => ok({ manifestId: 'm0', shows: {} }) }],
  ];
  for (const [name, over] of cases) {
    const d = await decideListOverlay(setup(5, 2, over).deps);
    assert.equal(d.kind, 'build', name);
  }
});

test('degraded, never partial: kill/home/slice errors, malformed entries, wrong slice', async () => {
  const s = setup(5, 2);
  const cases: Array<[string, Partial<RefreshDeps>]> = [
    ['kill error', { readKill: async () => ERR }],
    ['kill malformed', { readKill: async () => ok({ nope: 1 }) }],
    ['home error', { readHome: async () => ERR }],
    ['home malformed', { readHome: async () => ok({ manifestId: 'm1', shows: 'x' }) }],
    ['entry malformed', { readHome: async () => ok({ manifestId: 'm1', shows: { ...s.home, 'show-0': { hash: 5 } } }) }],
    ['one slice errors', { readSlice: async (id) => id === 'show-1' ? ERR : ok(s.slices.get(id)) }],
    ['one slice missing', { readSlice: async (id) => id === 'show-1' ? { state: 'missing' } : ok(s.slices.get(id)) }],
    ['slice for another show', { readSlice: async () => ok(s.slices.get('show-4')) }],
    ['slice read throws', { readSlice: async () => { throw new Error('x'); } }],
  ];
  for (const [name, over] of cases) {
    const d = await decideListOverlay({ ...s.deps, ...over });
    assert.equal(d.kind, 'degraded', name);
  }
});

test('held or unlisted shows are skipped (the show page renders the build for them too)', async () => {
  const s = setup(4, 2);
  s.manifest.shows['show-0'].held = true;
  const home = { ...s.home, 'not-built': { hash: 'abcdefabcdefabcd' } };
  const d = await decideListOverlay({ ...s.deps, readHome: async () => ok({ manifestId: 'm1', shows: home }) });
  assert.equal(d.kind, 'overlay');
  assert.deepEqual([...(d as Extract<ListOverlayDecision, { kind: 'overlay' }>).slices.keys()], ['show-1']);
});

test('one deadline for the whole list: a slow slice makes the list degraded', async () => {
  let t = 0;
  const now = () => t;
  const s = setup(30, 20, {
    now,
    deadlineMs: 100,
    readSlice: async (id) => { if (id === 'show-15') await new Promise(r => setTimeout(r, 50)); return ok(slice(id, `slug-${id.slice(5)}`)); },
  });
  // Advance the fake clock past the deadline once the slow read starts.
  const orig = s.deps.readSlice;
  s.deps.readSlice = async (id, h) => { if (id === 'show-15') t = 1000; return orig(id, h); };
  const d = await decideListOverlay(s.deps);
  assert.equal(d.kind, 'degraded');
  assert.match((d as { reason: string }).reason, new RegExp(READ_DEADLINE_ERROR));
});

test('slice reads are bounded by LIST_SLICE_CONCURRENCY', async () => {
  let inflight = 0, peak = 0;
  const s = setup(50, 50);
  s.deps.readSlice = async (id) => {
    inflight++; peak = Math.max(peak, inflight);
    await new Promise(r => setTimeout(r, 2));
    inflight--;
    return ok(s.slices.get(id));
  };
  const d = await decideListOverlay(s.deps);
  assert.equal(d.kind, 'overlay');
  assert.ok(peak <= LIST_SLICE_CONCURRENCY, `peak ${peak}`);
});

test('overlayForDecision: degraded throws, build is empty; applyOverlay swaps by id and keeps identity', () => {
  assert.throws(() => overlayForDecision({ kind: 'degraded', reason: 'x' }, 1), ListOverlayDegraded);
  assert.throws(() => overlayForDecision({ kind: 'overlay', slices: new Map() }, null), ListOverlayDegraded);
  assert.equal(overlayForDecision({ kind: 'build', reason: 'flag off' }, null).size, 0);
  const list = [{ id: 'a', v: 1 }, { id: 'b', v: 1 }, { id: 'c', v: 1 }];
  assert.equal(applyOverlay(list, new Map()), list, 'empty overlay: same array');
  assert.equal(applyOverlay(list, new Map([['z', { id: 'z', v: 2 }]])), list, 'no member changed: same array');
  const b2 = { id: 'b', v: 2 };
  const out = applyOverlay(list, new Map([['b', b2]]));
  assert.deepEqual(out.map(x => x.id), ['a', 'b', 'c'], 'order kept');
  assert.equal(out[1], b2);
  assert.equal(out[0], list[0], 'unchanged shows keep their object (RSC dedupe)');
});

// ---- real core data ----------------------------------------------------------
const DATA = path.join(__dirname, '../../data');
const haveData = fs.existsSync(path.join(DATA, 'shows.json')) && fs.statSync(path.join(DATA, 'shows.json')).size > 100_000
  && fs.existsSync(path.join(DATA, 'show-refresh-manifest.json'));

test('real data: the homepage list shows a changed slice exactly as the show page does', { skip: !haveData && 'core data not present' }, async () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { buildShowInputs } = require('../../scripts/lib/show-refresh/inputs');
  const { indexForSlices, sliceFor } = require('../../scripts/lib/show-refresh/slice');
  const { readCoverageFloorInputs } = require('../../scripts/lib/coverage-floor-inputs');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const { renderForDecision } = await import('../../src/lib/show-render');
  const { getBroadwayShows } = await import('../../src/lib/data-core');
  const read = (f: string) => JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8'));
  const manifest = read('show-refresh-manifest.json');
  const inputs = buildShowInputs({
    showsData: read('shows.json'), reviews: read('reviews.json').reviews,
    blogReviews: read('blog-reviews-for-scoring.json').reviews,
    audience: read('audience.json').audience, buzz: read('buzz.json').threads,
  });
  const index = indexForSlices(inputs, {
    consensusById: read('critic-consensus.json').shows,
    audienceBuzzById: read('audience-buzz.json').shows,
    coverageFloorInputs: readCoverageFloorInputs({
      gapAudit: path.join(DATA, 'audit', 'show-review-gap.json'),
      stamps: path.join(DATA, 'audit', 'score-public-since.json'),
      acks: path.join(DATA, 'audit', 't1-coverage-ack.json'),
      snapshot: path.join(DATA, 'coverage-floor-snapshot.json'),
    }),
  });
  const home = getBroadwayShows();
  // Three open homepage shows with enough reviews to move the score.
  const picks = home.filter(s => s.status === 'open' && manifest.shows[s.id] && !manifest.shows[s.id].held)
    .map(s => ({ s, slice: sliceFor(s.id, index) }))
    .filter(x => x.slice && x.slice.reviews.length >= 8)
    .slice(0, 3);
  assert.equal(picks.length, 3, 'need 3 open Broadway shows with 8+ reviews');
  const slices = new Map();
  for (const p of picks) {
    const changed = structuredClone(p.slice);
    for (const r of changed.reviews) { r.assignedScore = 97; r.originalScore = null; }
    slices.set(p.s.id, { hash: sliceHash(changed), slice: changed });
  }
  const overlay = overlayForDecision({ kind: 'overlay', slices }, manifest.buildInstant);
  const listed = applyOverlay(home, overlay);
  assert.equal(listed.length, home.length);
  for (const p of picks) {
    const { hash, slice: s } = slices.get(p.s.id);
    const page = renderForDecision(p.s.slug, { rev: hash, reason: 'published', showId: p.s.id, slice: s }, manifest.buildInstant);
    const row = listed.find(x => x.id === p.s.id)!;
    assert.equal(page?.rev, hash);
    assert.deepEqual(row, page!.show, `list show = show page show for ${p.s.id}`);
    assert.notEqual(row.criticScore?.score, p.s.criticScore?.score, `${p.s.id} score moved`);
  }
  console.log(`list parity: ${picks.map(p => `${p.s.id} ${p.s.criticScore?.score} -> ${listed.find(x => x.id === p.s.id)!.criticScore?.score}`).join(', ')}`);
});

test('real data: upcoming is derived after the overlay, so a show that opened leaves it', { skip: !haveData && 'core data not present' }, async () => {
  const { getBroadwayShows, getUpcomingShows, upcomingFrom } = await import('../../src/lib/data-core');
  const all = getBroadwayShows();
  assert.deepEqual(upcomingFrom(all), getUpcomingShows(), 'same rule as before the overlay');
  const up = getUpcomingShows();
  assert.ok(up.length >= 1, 'need an upcoming show');
  const opened = { ...up[0], status: 'open' as const };
  const listed = applyOverlay(all, new Map([[opened.id, opened]]));
  assert.ok(!upcomingFrom(listed).some(s => s.id === opened.id), `${opened.id} left upcoming once open`);
  assert.equal(upcomingFrom(listed).length, up.length - 1);
});
