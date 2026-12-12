// BRO-8679: the same re-add through a whole lane run (a stale seed: the original is already in reviews.json but unknown to this run).
// LIVE-DATA-LANE: drives runLaneNight end to end, which loads rebuild-all-reviews.js (shows.json at module load) and the critic registry; neither takes a fixture path yet
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
import { fileURLToPath } from 'node:url';
import nodePath from 'node:path';
const path_dirname = (u) => nodePath.dirname(fileURLToPath(u));

const { runLaneNight } = require('../../scripts/lib/opening-night-lane/lane-runner.js');
const NIGHT = new Date().toISOString().slice(0, 10); // derived: the lane trusts seenAt only near the night (trust-model SEEN_AFTER_DAYS)
const SHOW_ID = 'inter-alia-2026';
const DN_URL = 'https://www.nydailynews.com/2026/12/01/review-inter-alia-broadway/';
const TRIB_URL = 'https://www.chicagotribune.com/2026/12/01/review-inter-alia-broadway/';
const dn = () => ({
  showId: SHOW_ID, outletId: 'nydailynews', outlet: 'nydailynews', criticName: 'Chris Jones', url: DN_URL, assignedScore: 80, contentTier: 'complete',
  productionVerified: 'aggregator',
  openingNightLane: { show: SHOW_ID, night: NIGHT, source: 'aggregator', seenAt: new Date().toISOString() },
});
const outlets = (doc) => doc.reviews.map((r) => r.outletId).sort();

// ---- through the lane: a stale seed re-queues the copy while the original is already in the file ----
const fs = require('node:fs');
const __dirname_ = path_dirname(import.meta.url);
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

// ---- production-shaped show record: a real show from shows.json through the real merge (BRO-8679 skeptic) ----
test('real show record from shows.json: Chris Jones primacy holds through mergeShowRows; a partial record never refuses the original', () => {
  const { mergeShowRows } = require('../../scripts/lib/opening-night-lane/publish.js');
  const shows = JSON.parse(fs.readFileSync(path.join(__dirname_, '../../data/shows.json'), 'utf8'));
  const list = Array.isArray(shows) ? shows : shows.shows;
  const real = list.find((s) => (s.category || s.market) && s.openingDate >= '2024-01-01' && /broadway/i.test(String(s.category || s.market)));
  assert.ok(real, 'shows.json has a post-2024 Broadway-category show');
  const mk = (outletId, url) => ({ showId: real.id, outletId, outlet: outletId, criticName: 'Chris Jones', url, assignedScore: 80, contentTier: 'complete', productionVerified: 'aggregator', openingNightLane: { show: real.id, night: NIGHT, source: 'aggregator', seenAt: new Date().toISOString() } });
  const orig = mk('nydailynews', 'https://www.nydailynews.com/x/review/');
  const copy = mk('chicagotribune', 'https://www.chicagotribune.com/x/review/');
  const full = mergeShowRows({ reviews: [orig] }, real.id, [copy], { show: real });
  assert.equal(full.refusedCopies.length, 1, 'real record: the Tribune copy is refused');
  assert.deepEqual(full.doc.reviews.map((r) => r.outletId), ['nydailynews']);
  const partial = mergeShowRows({ reviews: [copy] }, real.id, [orig], { show: { id: real.id } });
  assert.equal(partial.refusedCopies.length, 0, 'partial record (no market/openingDate): the Daily News original is never refused');
  assert.ok(partial.doc.reviews.some((r) => r.outletId === 'nydailynews'));
});
