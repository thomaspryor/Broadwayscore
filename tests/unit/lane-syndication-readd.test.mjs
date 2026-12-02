// BRO-8679: a syndicated copy the lane took down must not come back through a later batch (Inter Alia, Dec 2: the Chicago
// Tribune copy of Chris Jones's NY Daily News review was taken down at 04:51Z and a later batch put it back at 05:12Z).
// The write-time invariant lives in the merge (publish.js mergeShowRows) and in the rebuild carry-over (lane-copy-guard.js).
// Real functions only (CLAUDE.md section 15); every document here is an in-memory object.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { mergeShowRows } = require('../../scripts/lib/opening-night-lane/publish.js');
const { presentPrimaryOf } = require('../../scripts/lib/opening-night-lane/lane-copy-guard.js');

const NIGHT = '2026-12-01';
const SHOW_ID = 'inter-alia-2026';
// Chris Jones: on a Broadway show the NY Daily News is the original and the Chicago Tribune is the reprint.
const SHOW = { id: SHOW_ID, category: 'broadway', openingDate: NIGHT };
const DN_URL = 'https://www.nydailynews.com/2026/12/01/review-inter-alia-broadway/';
const TRIB_URL = 'https://www.chicagotribune.com/2026/12/01/review-inter-alia-broadway/';
const VARIETY_URL = 'https://variety.com/2026/legit/reviews/inter-alia-1236000000/';

const laneRow = (outletId, critic, url, extra = {}) => ({
  showId: SHOW_ID, outletId, outlet: outletId, criticName: critic, url, assignedScore: 80, contentTier: 'complete',
  productionVerified: 'aggregator',
  openingNightLane: { show: SHOW_ID, night: NIGHT, source: 'aggregator', seenAt: '2026-12-02T04:30:00.000Z' },
  ...extra,
});
const trib = () => laneRow('chicagotribune', 'Chris Jones', TRIB_URL);
const dn = () => laneRow('nydailynews', 'Chris Jones', DN_URL);
const outlets = (doc) => doc.reviews.map((r) => r.outletId).sort();
const opts = { openingDate: NIGHT, show: SHOW };

test('copy published, taken down when the original lands, a later batch re-adds the copy: the copy stays off', () => {
  // batch 1 (04:40Z): the copy goes out before the original exists
  let out = mergeShowRows({ reviews: [] }, SHOW_ID, [trib()], opts);
  assert.deepEqual(outlets(out.doc), ['chicagotribune']);
  // batch 2 (04:51Z): the original scores and the copy is taken down in the same merge
  out = mergeShowRows(out.doc, SHOW_ID, [dn()], { ...opts, remove: [{ criticName: 'Chris Jones', outletId: 'chicagotribune', primaryOutletId: 'nydailynews' }] });
  assert.deepEqual(outlets(out.doc), ['nydailynews']);
  // batch 3 (05:12Z): the copy comes back through a re-queued row / stale seed
  const again = mergeShowRows(out.doc, SHOW_ID, [trib(), laneRow('variety', 'Frank Rizzo', VARIETY_URL)], opts);
  assert.deepEqual(outlets(again.doc), ['nydailynews', 'variety'], 'the Tribune copy is refused, the unrelated row still lands');
  assert.equal(again.refusedCopies.length, 1);
  assert.equal(again.refusedCopies[0].primary, 'nydailynews');
  assert.equal(again.added, 1);
  assert.equal(again.applied.some((r) => r.outletId === 'chicagotribune'), false, 'a refused copy is not reported as applied');
});

test('the copy and its original in one batch: only the original lands, whatever the row order', () => {
  for (const batch of [[trib(), dn()], [dn(), trib()]]) {
    const out = mergeShowRows({ reviews: [] }, SHOW_ID, batch, opts);
    assert.deepEqual(outlets(out.doc), ['nydailynews']);
    assert.equal(out.refusedCopies.length, 1);
  }
});

test('a copy whose original is not present still lands (the lane publishes a copy before its original)', () => {
  const out = mergeShowRows({ reviews: [laneRow('variety', 'Frank Rizzo', VARIETY_URL)] }, SHOW_ID, [trib()], opts);
  assert.deepEqual(outlets(out.doc), ['chicagotribune', 'variety']);
  assert.equal(out.refusedCopies.length, 0);
});

test('the original is never refused because its reprint is already live', () => {
  const out = mergeShowRows({ reviews: [trib()] }, SHOW_ID, [dn()], opts);
  assert.ok(outlets(out.doc).includes('nydailynews'));
});

test('an original with no score does not count as present', () => {
  const out = mergeShowRows({ reviews: [{ ...dn(), assignedScore: null }] }, SHOW_ID, [trib()], opts);
  assert.equal(out.refusedCopies.length, 0);
  assert.ok(outlets(out.doc).includes('chicagotribune'));
});

test('another show\'s rows do not make a row a copy', () => {
  const other = { ...dn(), showId: 'some-other-show-2026', openingNightLane: { ...dn().openingNightLane, show: 'some-other-show-2026' } };
  const out = mergeShowRows({ reviews: [other] }, SHOW_ID, [trib()], opts);
  assert.equal(out.refusedCopies.length, 0);
});

test('presentPrimaryOf (the check the rebuild carry-over and lane-row floor use): same invariant on plain rows', () => {
  assert.equal(presentPrimaryOf(trib(), [trib(), dn()], { show: SHOW }), 'nydailynews');
  assert.equal(presentPrimaryOf(dn(), [trib(), dn()], { show: SHOW }), null);
  assert.equal(presentPrimaryOf(trib(), [trib()], { show: SHOW }), null, 'no primary present');
  // no show record: Chris Jones's primacy flips by market, so the guard does not guess
  assert.equal(presentPrimaryOf(dn(), [trib(), dn()], {}), null);
  assert.equal(presentPrimaryOf(trib(), [trib(), dn()], {}), null);
  // a critic whose reprint relationship is fixed needs no show record
  const a = { showId: SHOW_ID, outletId: 'chicagotribune', criticName: 'Some Staff Critic', assignedScore: 70 };
  const b = { ...a, outletId: 'baltimoresun' };
  assert.equal(presentPrimaryOf(b, [a, b], {}), 'chicagotribune');
});

test('a show record without a market or an opening date does not decide Chris Jones primacy (the original is never refused)', () => {
  for (const partial of [{ id: SHOW_ID }, { id: SHOW_ID, openingDate: NIGHT }, { id: SHOW_ID, category: 'broadway' }]) {
    assert.equal(presentPrimaryOf(dn(), [trib(), dn()], { show: partial }), null);
    assert.equal(presentPrimaryOf(trib(), [trib(), dn()], { show: partial }), null);
    const out = mergeShowRows({ reviews: [trib()] }, SHOW_ID, [dn()], { openingDate: NIGHT, show: partial });
    assert.ok(outlets(out.doc).includes('nydailynews'));
  }
});

// ---- through the lane: a stale seed re-queues the copy while the original is already in the file ----
const { runLaneNight } = require('../../scripts/lib/opening-night-lane/lane-runner.js');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('lane run: the original is already in reviews.json (unknown to this run), the copy is discovered: refused, held, never kept/live', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const show = { id: SHOW_ID, title: 'Inter Alia', category: 'broadway', openingDate: today };
  const seeded = { ...dn(), openingNightLane: { show: SHOW_ID, night: today, source: 'aggregator', seenAt: new Date().toISOString() } };
  let doc = { reviews: [seeded] };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8679-'));
  let published;
  try {
    const res = await runLaneNight({
      show, night: today, openingDate: today, ledgerDir: dir, dryRun: true, maxPasses: 1, passIntervalMs: 0,
      adapters: [{ name: 'roundup', kind: 'aggregator', phase: 'main', discover: async () => [{ url: TRIB_URL, source: 'aggregator', aggregatorCited: true }] }],
      fetchText: async () => '',
      fetchReview: async () => ({ outletId: 'chicagotribune', outlet: 'Chicago Tribune', criticName: 'Chris Jones', fullText: 'A full review of the production. '.repeat(40), isFullReview: true, publishDate: today }),
      scoreReview: async () => 70,
      publishPorts: {
        updateReviews: async (fn) => { const out = fn(doc); doc = out.doc; published = out; return out; },
        regenShow: async () => ({}), deploy: async () => {},
        fetchLiveShow: async () => ({ rv: doc.reviews.map((r) => ({ u: r.url })) }),
      },
      now: () => Date.now(), wait: (ms) => new Promise((r) => setTimeout(r, ms)),
    });
    assert.deepEqual(outlets(doc), ['nydailynews'], 'the copy never reaches the file');
    assert.equal(published.refusedCopies.length, 1);
    assert.ok((res.skipped || []).some((s) => /syndicated copy of the nydailynews/.test(s.reason)), 'reported as a held copy, not as published or kept');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
