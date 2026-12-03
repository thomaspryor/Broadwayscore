// BRO-8669 (Inter Alia, 2026-12-01): seven reviews scored at 04:32-04:35Z went live at 05:05, past the 05:00 bar. The wave
// sat until 04:40:42 because every publish slot was held by an earlier batch waiting ~12 minutes to be SEEN live, after its
// data was already pushed and its deploy dispatched. A batch now holds a slot only until its deploy is dispatched, so a
// batch in its live wait no longer holds the next scored row off the site. Build capacity is the deploy port's (MAX_OPEN).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runLaneNight } = require('../../scripts/lib/opening-night-lane/lane-runner.js');
const publish = require('../../scripts/lib/opening-night-lane/publish.js');
const trust = require('../../scripts/lib/opening-night-lane/trust-model.js');

const NIGHT = new Date().toISOString().slice(0, 10); // trust-model only admits seenAt near the night (BRO-7424)
const SHOW = { id: 'test-show-2026', title: 'Test Show', openingDate: NIGHT };
const ONE = 'https://www.nytimes.com/2026/11/09/theater/test-show-review.html';
const TWO = 'https://variety.com/2026/legit/reviews/test-show-review-1236000000/';
const THREE = 'https://www.vulture.com/article/theater-review-test-show.html';
const OUTLET = (u) => (u.includes('nytimes') ? 'nytimes' : u.includes('variety') ? 'variety' : 'vulture');
const CRITIC = (u) => ({ nytimes: 'Critic One', variety: 'Critic Two', vulture: 'Critic Three' })[OUTLET(u)];
const tick = () => new Promise((r) => setTimeout(r, 5));

test('a batch waiting to be seen live does not hold the next scored row off the deploy port', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8669-slot-'));
  let doc = { reviews: [] };
  const deployed = []; const order = [];
  let siteLive = false; // the first build is slow: nothing shows live until the test says so
  let releaseThird; const third = new Promise((r) => { releaseThird = r; });
  const run = runLaneNight({
    show: SHOW, night: NIGHT, openingDate: NIGHT, ledgerDir: dir, dryRun: true, maxPasses: 1, passIntervalMs: 0,
    // maxInflight 2 leaves ONE mid-pass slot (one is kept for the end-of-pass batch), the Inter Alia night's setting.
    maxInflight: 2, midPassPublishAfterMs: 20, midPassTickMs: 10, pollMs: 10, publishTimeoutMs: 60 * 1000,
    adapters: [{ name: 'roundup', kind: 'aggregator', phase: 'main', discover: async () => [ONE, TWO, THREE].map((url) => ({ url, source: 'aggregator', aggregatorCited: true })) }],
    fetchText: async () => '',
    fetchReview: async (a) => ({ outletId: OUTLET(a.url), outlet: 'x', criticName: CRITIC(a.url), fullText: 'A full review of the production. '.repeat(40), publishDate: NIGHT }),
    // row 1 scores, row 2 scores after row 1 has gone out, row 3 hangs (the pass runs long, as on the night)
    scoreReview: async (row) => {
      order.push(row.url);
      if (order.length === 2) { for (let i = 0; i < 400 && !deployed.length; i++) await tick(); return 72; }
      return order.length === 3 ? third.then(() => 75) : 70;
    },
    publishPorts: {
      updateReviews: async (fn) => { const out = fn(doc); doc = out.doc; return out; },
      regenShow: async () => ({}),
      deploy: async ({ expectedUrls }) => { deployed.push(...expectedUrls); },
      fetchLiveShow: async () => ({ rv: siteLive ? doc.reviews.map((r) => ({ u: r.url })) : [] }),
    },
    now: () => Date.now(), wait: (ms) => new Promise((r) => setTimeout(r, ms)),
  });
  try {
    for (let i = 0; i < 600 && deployed.length < 2; i++) await tick();
    assert.equal(order.length, 3, 'row 3 is being scored (and hangs)');
    assert.equal(deployed.length, 2, `row 2 must reach the deploy port while row 1's batch still waits to be seen live (deployed: ${JSON.stringify(deployed)})`);
    assert.deepEqual(deployed, order.slice(0, 2));
  } finally {
    siteLive = true; releaseThird();
    const res = await run.finally(() => fs.rmSync(dir, { recursive: true, force: true }));
    assert.deepEqual(res.unpublished, []);
    assert.deepEqual([...new Set(deployed)].sort(), [ONE, TWO, THREE].sort());
  }
});

test('publish calls onDeployed after the deploy is dispatched and before the live wait ends', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8669-ondeployed-'));
  const events = [];
  let polls = 0;
  try {
    const row = { url: ONE, outletId: 'nytimes', outlet: 'The New York Times', criticName: 'Critic One', assignedScore: 70, publishDate: NIGHT, showId: SHOW.id,
      productionVerified: trust.PRODUCTION_VERIFIED, [trust.PROVENANCE_KEY]: { show: SHOW.id, night: NIGHT, source: 'aggregator', seenAt: new Date().toISOString() } };
    let doc = { reviews: [] };
    await publish.publishLaneReviews({
      show: SHOW.id, showRecord: SHOW, night: NIGHT, openingDate: NIGHT, rows: [{ key: ONE, row }], ledgerDir: dir, dryRun: true, pollMs: 1, timeoutMs: 5000,
      ports: {
        updateReviews: async (fn) => { const out = fn(doc); doc = out.doc; return out; },
        regenShow: async () => ({}),
        deploy: async () => { events.push('deploy'); },
        fetchLiveShow: async () => { polls++; events.push('poll'); return { rv: polls > 2 ? doc.reviews.map((r) => ({ u: r.url })) : [] }; },
      },
      onDeployed: () => events.push('onDeployed'),
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  assert.deepEqual(events.slice(0, 3), ['deploy', 'onDeployed', 'poll']);
});
