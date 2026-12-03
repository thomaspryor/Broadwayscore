// LIVE-DATA-LANE: lane-runner loads data/shows.json and data/critic-registry.json (untracked core data) via the syndication check; runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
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
const META = new Map([[ONE, { outletId: 'nytimes', criticName: 'Critic One' }], [TWO, { outletId: 'variety', criticName: 'Critic Two' }], [THREE, { outletId: 'vulture', criticName: 'Critic Three' }]]);
const tick = () => new Promise((r) => setTimeout(r, 5));

// Three passes, one new review each (end-of-pass batches; mid-pass is off here); the site shows nothing live, so the
// first two batches sit in their live wait. With maxInflight 2 both slots used to stay held through that wait and the
// third review waited for a build to go live; now it goes out at the end of its pass.
test('two batches waiting to be seen live do not hold the next pass\'s batch off the deploy port', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8669-slot-'));
  let doc = { reviews: [] };
  const deployed = [];
  let siteLive = false;
  let pass = 0;
  const run = runLaneNight({
    show: SHOW, night: NIGHT, openingDate: NIGHT, ledgerDir: dir, dryRun: true, maxPasses: 3, passIntervalMs: 0,
    maxInflight: 2, midPassPublishAfterMs: 60 * 60 * 1000, pollMs: 10, publishTimeoutMs: 60 * 1000,
    adapters: [{ name: 'roundup', kind: 'aggregator', phase: 'main', discover: async () => { pass++; return [ONE, TWO, THREE].slice(0, pass).map((url) => ({ url, source: 'aggregator', aggregatorCited: true })); } }],
    fetchText: async () => '',
    fetchReview: async (a) => ({ ...META.get(a.url), outlet: 'x', fullText: 'A full review of the production. '.repeat(40), publishDate: NIGHT }),
    scoreReview: async () => 70,
    publishPorts: {
      updateReviews: async (fn) => { const out = fn(doc); doc = out.doc; return out; },
      regenShow: async () => ({}),
      deploy: async ({ expectedUrls }) => { deployed.push(...expectedUrls); },
      fetchLiveShow: async () => ({ rv: siteLive ? doc.reviews.map((r) => ({ u: r.url })) : [] }),
    },
    now: () => Date.now(), wait: (ms) => new Promise((r) => setTimeout(r, ms)),
  });
  try {
    for (let i = 0; i < 300 && deployed.length < 3; i++) await tick();
    assert.equal(pass, 3, 'three passes ran');
    assert.deepEqual(deployed, [ONE, TWO, THREE], 'the third review reached the deploy port while two batches still wait to be seen live');
  } finally {
    siteLive = true;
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
