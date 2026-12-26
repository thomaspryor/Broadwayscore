// LIVE-DATA-LANE: lane-runner loads data/shows.json and data/critic-registry.json (untracked core data) via the syndication check; runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101). The unit logic is also covered by tests/unit/lane-runner-stop-margin.test.mjs (blocking).
// BRO-8906: drives the real runLaneNight on a virtual clock. The live site never shows the row, so every verified-live
// poll times out. Before the fix each timed-out batch was re-queued and re-published up to 40 times; now the poll is cut
// at the hard stop and nothing publishes after it, the row is reported unpublished, and the run ends.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runLaneNight } = require('../../scripts/lib/opening-night-lane/lane-runner.js');
const MIN = 60000;
const NIGHT = new Date().toISOString().slice(0, 10); // trust-model only trusts a night near today (see lane-midpass-publish.test.mjs)
const SHOW = { id: 'test-show-2026', title: 'Test Show', openingDate: NIGHT };
const URL1 = 'https://www.nytimes.com/2026/11/09/theater/test-show-review.html';

async function run({ hardStopMs }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8906-'));
  let t = Date.now(); const start = t; let publishes = 0; let lastPublishAt = 0;
  const res = await runLaneNight({
    show: SHOW, night: NIGHT, openingDate: NIGHT, ledgerDir: dir, dryRun: true, passIntervalMs: MIN, windowMs: 5 * MIN, startedAt: start,
    ...(hardStopMs === undefined ? {} : { hardStopMs }), pollMs: 15000,
    adapters: [{ name: 'roundup', kind: 'aggregator', phase: 'main', discover: async () => [{ url: URL1, source: 'aggregator', aggregatorCited: true }] }],
    fetchText: async () => '',
    fetchReview: async () => ({ outletId: 'nytimes', outlet: 'x', criticName: 'Critic One', fullText: 'A full review of the production. '.repeat(40), publishDate: NIGHT }),
    scoreReview: async () => 70,
    publishPorts: {
      updateReviews: async (fn) => { publishes++; lastPublishAt = t; return fn({ reviews: [] }); },
      regenShow: async () => ({}), deploy: async () => {}, fetchLiveShow: async () => ({ rv: [] }),
    },
    now: () => t, wait: async (ms) => { t += ms; },
  }).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { res, publishes, lastPublishAt: lastPublishAt - start, endedAt: t - start };
}

test('with a hard stop, a never-live batch is cut at the stop, not retried past it, and reported unpublished', async () => {
  const r = await run({ hardStopMs: 8 * MIN });
  assert.ok(r.res.unpublished.length >= 1, 'the row is reported unpublished, not dropped');
  assert.ok(r.lastPublishAt <= 8 * MIN, `no publish started after the hard stop (last at ${r.lastPublishAt / MIN} min)`);
  assert.equal(r.publishes, 1, 'one publish, no re-queue loop');
  assert.ok(r.endedAt <= 8 * MIN + 2 * MIN, `ended at ${r.endedAt / MIN} min, within the hard stop plus one minimum poll`);
});

test('without a hard stop the old behaviour holds (retries past that point, nothing clamped)', async () => {
  const r = await run({ hardStopMs: undefined });
  assert.ok(r.publishes > 3 && r.endedAt > 10 * MIN, `baseline (the bug): ${r.publishes} publishes, ran to ${r.endedAt / MIN} min`);
});
