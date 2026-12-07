// BRO-7238 part 1: a syndicated copy published in pass N must come down when its original scores in pass N+1.
// LIVE-DATA-LANE: drives runLaneNight end to end, which loads rebuild-all-reviews.js (shows.json at module load) and the critic registry; neither takes a fixture path yet
// Before this, the lane's merge kept both rows (the copy was only blocked while the original was still unscored).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runLaneNight } = require('../../scripts/lib/opening-night-lane/lane-runner.js');
const { mergeShowRows } = require('../../scripts/lib/opening-night-lane/publish.js');

// The lane stamps seenAt from the real clock and trusts it only within a few days of the night (trust-model.js
// SEEN_AFTER_DAYS), so a fixed night goes red once the calendar passes it (BRO-7424). Always use today.
const NIGHT = new Date().toISOString().slice(0, 10);
const SHOW = { id: 'test-show-2026', title: 'Test Show', category: 'west-end', openingDate: NIGHT }; // BRO-8904: a market, so the Tribune stays primary (a market-less show is not judged)
const COPY = 'https://www.nydailynews.com/2026/11/09/test-show-review/';
const ORIG = 'https://www.chicagotribune.com/2026/11/09/test-show-review/';
const OTHER = 'https://variety.com/2026/legit/reviews/test-show-review-1236000000/';

function night({ urlsByPass, failFirstPublishWithOriginal = false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7238-'));
  let doc = { reviews: [] }; let pass = 0; let failed = false;
  const outletOf = (u) => (u.includes('nydailynews') ? 'nydailynews' : u.includes('chicagotribune') ? 'chicagotribune' : 'variety');
  const run = runLaneNight({
    show: SHOW, night: NIGHT, openingDate: NIGHT, ledgerDir: dir, dryRun: true, maxPasses: urlsByPass.length, passIntervalMs: 0,
    adapters: [{ name: 'roundup', kind: 'aggregator', phase: 'main', discover: async () => (urlsByPass[pass++] || []).map((url) => ({ url, source: 'aggregator', aggregatorCited: true })) }],
    fetchText: async () => '',
    fetchReview: async (a) => ({ outletId: outletOf(a.url), outlet: 'x', criticName: outletOf(a.url) === 'variety' ? 'Other Critic' : 'Chris Jones', fullText: 'A full review of the production. '.repeat(40), isFullReview: true, publishDate: NIGHT }),
    scoreReview: async () => 70,
    publishPorts: {
      updateReviews: async (fn) => {
        if (failFirstPublishWithOriginal && !failed && fn({ reviews: [] }).applied.some((r) => r.outletId === 'chicagotribune')) { failed = true; throw new Error('push rejected'); }
        const out = fn(doc); doc = out.doc; return out;
      },
      regenShow: async () => ({}), deploy: async () => {},
      fetchLiveShow: async () => ({ rv: doc.reviews.map((r) => ({ u: r.url })) }),
    },
    now: () => Date.now(), wait: (ms) => new Promise((r) => setTimeout(r, ms)),
  });
  return { run: run.finally(() => fs.rmSync(dir, { recursive: true, force: true })), getDoc: () => doc };
}

const outlets = (doc) => doc.reviews.map((r) => r.outletId).sort();

test('copy published in pass 1, original scores in pass 2: the copy is removed, the original stays', async () => {
  const { run, getDoc } = night({ urlsByPass: [[COPY, OTHER], [ORIG]] });
  const res = await run;
  assert.deepEqual(outlets(getDoc()), ['chicagotribune', 'variety']);
  assert.equal(res.removedCopies.length, 1);
  assert.match(res.removedCopies[0].reason, /syndicated copy of the chicagotribune review by Chris Jones/);
});

test('a failed publish of the original keeps the copy on the site and retries the removal with the original', async () => {
  const { run, getDoc } = night({ urlsByPass: [[COPY], [ORIG], []], failFirstPublishWithOriginal: true });
  const res = await run;
  assert.deepEqual(outlets(getDoc()), ['chicagotribune'], 'original in, copy out, after the retry');
  assert.equal(res.removedCopies.length, 1);
});

test('mergeShowRows remove: only the lane\'s own matching row goes; the removal list is optional', () => {
  const laneRow = (outletId, url) => ({ showId: SHOW.id, outletId, criticName: 'Chris Jones', url, assignedScore: 70 });
  const mk = (r) => require('../../scripts/lib/opening-night-lane/trust-model.js').isLaneReview(r, { openingDate: NIGHT });
  assert.equal(typeof mk, 'function');
  const doc = { reviews: [{ showId: SHOW.id, outletId: 'nydailynews', criticName: 'Chris Jones', url: COPY, assignedScore: 70 }] };
  // a regular-pipeline row (no lane provenance) is never removed
  const out = mergeShowRows(doc, SHOW.id, [], { openingDate: NIGHT, remove: [{ criticName: 'Chris Jones', outletId: 'nydailynews' }] });
  assert.equal(out.removed.length, 0);
  assert.equal(out.doc.reviews.length, 1);
  assert.equal(mergeShowRows(doc, SHOW.id, [], { openingDate: NIGHT }).removed.length, 0);
  void laneRow;
});

test('a removal names its original: the copy only comes down in a merge that applies that original', async () => {
  const { run, getDoc } = night({ urlsByPass: [[ORIG]] });
  await run;
  const orig = getDoc().reviews.find((r) => r.outletId === 'chicagotribune');
  const copy = { ...orig, outletId: 'nydailynews', url: COPY };
  const remove = [{ criticName: 'Chris Jones', outletId: 'nydailynews', primaryOutletId: 'chicagotribune' }];
  const without = mergeShowRows({ reviews: [copy] }, SHOW.id, [], { openingDate: NIGHT, remove });
  assert.equal(without.removed.length, 0, 'original not in this merge: the copy stays');
  const withIt = mergeShowRows({ reviews: [copy] }, SHOW.id, [orig], { openingDate: NIGHT, remove });
  assert.equal(withIt.removed.length, 1);
  assert.deepEqual(withIt.doc.reviews.map((r) => r.outletId), ['chicagotribune']);
});

// BRO-8657 / BRO-8656 (Inter Alia, 2026-12-01): the copy's batch was still waiting for its deploy when the original's
// batch took the copy down. The copy never reached the site, so the first batch waited out its timeout and paged
// "not live after 30 min" for a row the lane removed on purpose.
test('a copy taken down while its own batch is still waiting is released, not paged as not live', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8657-'));
  let doc = { reviews: [] }; let pass = 0; const pages = [];
  const outletOf = (u) => (u.includes('nydailynews') ? 'nydailynews' : 'chicagotribune');
  const t0 = Date.now();
  const res = await runLaneNight({
    show: SHOW, night: NIGHT, openingDate: NIGHT, ledgerDir: dir, dryRun: true, maxPasses: 2, passIntervalMs: 0, pollMs: 20, publishTimeoutMs: 1500,
    adapters: [{ name: 'roundup', kind: 'aggregator', phase: 'main', discover: async () => ([[COPY], [ORIG]][pass++] || []).map((url) => ({ url, source: 'aggregator', aggregatorCited: true })) }],
    fetchText: async () => '',
    fetchReview: async (a) => ({ outletId: outletOf(a.url), outlet: 'x', criticName: 'Chris Jones', fullText: 'A full review of the production. '.repeat(40), isFullReview: true, publishDate: NIGHT }),
    scoreReview: async () => 70,
    publishPorts: {
      updateReviews: async (fn) => { const out = fn(doc); doc = out.doc; return out; },
      regenShow: async () => ({}), deploy: async () => {},
      // the copy's deploy never lands before the original's merge takes it down
      fetchLiveShow: async () => ({ rv: doc.reviews.filter((r) => r.outletId !== 'nydailynews').map((r) => ({ u: r.url })) }),
      pageLiveTimeout: async (o) => { pages.push(o); },
    },
    now: () => Date.now(), wait: (ms) => new Promise((r) => setTimeout(r, ms)),
  }).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(outlets(doc), ['chicagotribune'], 'original in, copy out');
  assert.equal(res.removedCopies.length, 1);
  assert.equal(pages.length, 0, 'no "not live" page for the copy the lane took down');
  assert.ok(Date.now() - t0 < 1400, 'the copy\'s batch stopped waiting instead of running out its timeout');
});

// BRO-8657 review: the copy is released only once the take-down's merge is pushed. If that push fails the copy is still
// on the site's data, so the batch awaiting it must keep waiting (and page if it never shows), not drop it silently.
test('a take-down whose push fails does not release the copy its earlier batch awaits', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8657b-'));
  let doc = { reviews: [] }; let pass = 0; const pages = [];
  const outletOf = (u) => (u.includes('nydailynews') ? 'nydailynews' : 'chicagotribune');
  const t0 = Date.now();
  const res = await runLaneNight({
    show: SHOW, night: NIGHT, openingDate: NIGHT, ledgerDir: dir, dryRun: false, maxPasses: 2, passIntervalMs: 0, pollMs: 20, publishTimeoutMs: 600,
    adapters: [{ name: 'roundup', kind: 'aggregator', phase: 'main', discover: async () => ([[COPY], [ORIG]][pass++] || []).map((url) => ({ url, source: 'aggregator', aggregatorCited: true })) }],
    fetchText: async () => '',
    fetchReview: async (a) => ({ outletId: outletOf(a.url), outlet: 'x', criticName: 'Chris Jones', fullText: 'A full review of the production. '.repeat(40), isFullReview: true, publishDate: NIGHT }),
    scoreReview: async () => 70,
    publishPorts: {
      updateReviews: async (fn) => { const out = fn(doc); doc = out.doc; return out; },
      // the original's merge (which carries the copy's take-down) never reaches the remote
      pushData: async () => (doc.reviews.some((r) => r.outletId === 'chicagotribune') ? { ok: false, stderr: 'rejected' } : { ok: true }),
      isLeased: async () => true,
      regenShow: async () => ({}), deploy: async () => {},
      fetchLiveShow: async () => ({ rv: [] }),
      pageLiveTimeout: async (o) => { pages.push(o); },
    },
    now: () => Date.now(), wait: (ms) => new Promise((r) => setTimeout(r, ms)),
  }).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.ok(res.errors.some((e) => e.adapter === 'publish'), 'the failed push is reported');
  assert.equal(pages.length, 1, 'the copy was still awaited and paged when it never showed');
  assert.ok(Date.now() - t0 >= 550, 'the copy\'s batch ran out its timeout instead of being released');
});
