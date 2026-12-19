import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { inRunWindow, bucketItem, resolveSameTitleByDate } = require('../../scripts/lib/outlet-census');
const { evaluateDateGuard } = require('../../scripts/lib/date-guard');
const plan = require('../../data/pending-fixes/bro-9588.json');
const action = plan.plan.actions.find(a => a.showId === 'big-feelings-off-broadway-2026' && a.field === 'priorRuns');
const show = {
  id: 'big-feelings-off-broadway-2026', title: 'Big Feelings',
  venue: 'The Cell Theatre', category: 'off-broadway', market: 'broadway',
  previewsStartDate: '2026-09-13', openingDate: '2026-09-13', closingDate: '2026-10-09',
};
const linked = { ...show, priorRuns: action.newValue };
const context = {
  shows: [linked], nycIds: new Set([show.id]), corpus: new Map(),
  outletShowUrls: new Map(), nycVenues: [],
};

test('BRO-9588: the plan preserves the return dates and declares only the supported July run', () => {
  assert.equal(plan.plan.actions.length, 1);
  assert.equal(action.type, 'data-edit');
  assert.equal(action.newValue.length, 1);
  assert.equal(action.newValue[0].openingDate, '2026-07-02');
  assert.equal(action.newValue[0].closingDate, '2026-07-24');
  assert.equal(action.newValue[0].venue, show.venue);
  for (const day of ['2026-07-02', '2026-07-06', '2026-07-20']) {
    assert.equal(evaluateDateGuard({ show, pubDate: new Date(day) }).flag, true);
    assert.equal(evaluateDateGuard({ show: linked, pubDate: new Date(day) }).flag, false);
  }
});

test('census finds July reviews of a declared return production', () => {
  for (const day of ['2026-07-02', '2026-07-06', '2026-07-20']) {
    assert.equal(inRunWindow(show, day), false);
    assert.equal(inRunWindow(linked, day), true);
    const result = bucketItem({
      url: 'https://example.com/review', headline: 'Review: Big Feelings',
      publishDate: day, sourceSaysReview: true,
    }, context);
    assert.equal(result.bucket, 'gap');
    assert.deepEqual(result.matchedIds, [show.id]);
  }
});

test('prior-run inclusion keeps opt-outs and the bounded window', () => {
  const optOut = { ...show, priorRuns: linked.priorRuns.map(run => ({ ...run, inheritReviews: false })) };
  assert.equal(inRunWindow(optOut, '2026-07-06'), false);
  assert.equal(inRunWindow(linked, '2026-07-01'), false);
  assert.equal(inRunWindow(linked, '2026-07-31'), true); // Existing seven-day review lag.
  assert.equal(inRunWindow(linked, '2026-08-01'), false);
  assert.equal(inRunWindow(linked, '2025-07-06'), false);
  assert.equal(inRunWindow({ ...show, priorRuns: [{ openingDate: 'invalid' }] }, '2026-07-06'), false);
});

test('current-run, undated and separately catalogued first-run routing are unchanged', () => {
  assert.equal(inRunWindow(linked, '2026-09-13'), true);
  assert.equal(inRunWindow(linked, null), true);
  assert.equal(inRunWindow(linked, '2027-07-02'), false);
  const first = { ...show, ...linked.priorRuns[0], id: 'big-feelings-first-run-2026', previewsStartDate: '2026-06-29' };
  assert.equal(resolveSameTitleByDate([linked, first], '2026-07-06'), first);
});
