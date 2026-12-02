// LIVE-DATA-LANE: drives runLaneNight end to end, which resolves outlets through data/critic-registry.json (core data).
// BRO-8672: a census-fed inbox link the lane rejects carries its addedBy into the mark, so the owner is not alerted for it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const inbox = require('../../scripts/lib/opening-night-lane/manual-inbox.js');
const { runLaneNight } = require('../../scripts/lib/opening-night-lane/lane-runner.js');
const NIGHT = new Date().toISOString().slice(0, 10);
const SHOW = { id: 'test-show-2026', title: 'Test Show', openingDate: NIGHT };
const URL1 = 'https://www.theatermania.com/news/reviews/blue-review_99999/';

function laneNight({ entries, fetchDate, maxPasses = 1, fetchOutletId = 'theatermania' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7741-night-'));
  let doc = { reviews: [] };
  const marks = [];
  const run = runLaneNight({
    show: SHOW, night: NIGHT, openingDate: NIGHT, ledgerDir: dir, dryRun: true, maxPasses, passIntervalMs: 0,
    adapters: [{ name: 'roundup', kind: 'aggregator', phase: 'main', discover: async () => [] }],
    fetchText: async () => '',
    fetchReview: async () => ({ ...(fetchOutletId ? { outletId: fetchOutletId } : {}), outlet: 'TheaterMania', criticName: '', fullText: 'A full review of the production. '.repeat(40), publishDate: fetchDate }),
    scoreReview: async () => 72,
    readInbox: async () => (typeof entries === 'function' ? entries() : entries),
    markInbox: async (updates) => { marks.push(...updates); },
    publishPorts: {
      updateReviews: async (fn) => { const out = fn(doc); doc = out.doc; return out; },
      regenShow: async () => ({}),
      deploy: async () => {},
      fetchLiveShow: async () => ({ rv: doc.reviews.map((r) => ({ u: r.url })) }),
    },
    now: () => Date.now(), wait: (ms) => new Promise((r) => setTimeout(r, ms)),
  });
  return run.then((res) => ({ res, doc, marks })).finally(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
}

const entry = (extra = {}) => ({ id: `${SHOW.id}|abc`, holder: 'manual-inbox', show: SHOW.id, url: URL1, critic: 'A Critic', addedAt: new Date().toISOString(), addedBy: 'test', ...extra });

test('a census-fed inbox URL the lane rejects is marked with its addedBy and raises no alert', async () => {
  const { doc, marks } = await laneNight({ entries: [entry({ addedBy: 'lane-watchdog-census' })], fetchDate: '2019-03-01' });
  assert.equal(doc.reviews.length, 0);
  const m = marks.find((x) => x.status === 'rejected');
  assert.ok(m && m.addedBy === 'lane-watchdog-census', JSON.stringify(marks));
  assert.equal(inbox.inboxAlertFor(m), null);
  const own = (await laneNight({ entries: [entry()], fetchDate: '2019-03-01' })).marks.find((x) => x.status === 'rejected');
  assert.ok(own && inbox.inboxAlertFor(own), "a person's rejected link still alerts");
});
