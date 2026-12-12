/**
 * BRO-8056: list-page reader on real data (skips without data/).
 *  - a homepage list show computed from a changed slice equals what the show
 *    page renders for the same slice;
 *  - upcoming is derived after the overlay;
 *  - overlayForDecision / applyOverlay: degraded throws (ISR keeps the last
 *    good page), build => same array back, overlay swaps by id.
 * LIVE-DATA-LANE: reads data/shows.json, reviews.json and the build manifest, which bot commits change.
 *
 * Run: npx tsx --test tests/unit/show-refresh-list-live.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { overlayForDecision, applyOverlay, ListOverlayDegraded } from '../../src/lib/show-render';

/* eslint-disable @typescript-eslint/no-require-imports */
const { sliceHash } = require('../../scripts/lib/show-refresh/slice');
/* eslint-enable @typescript-eslint/no-require-imports */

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
