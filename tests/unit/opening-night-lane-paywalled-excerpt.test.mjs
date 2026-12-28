// LIVE-DATA-LANE: runs the real lane runner, which reads data/critic-registry.json and data/shows.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-10143).
// BRO-10143: two shadow redos (beaches-2026, other-desert-cities-2026) lost the New York Times review. The lane fetched
// an empty paywall page and fell back to the BWW excerpt, then the card check counted that excerpt as text a byline could
// be read from, held the row three passes for a critic name it could never find, and dropped it unscored.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runLaneNight } = require('../../scripts/lib/opening-night-lane/lane-runner.js');
const { createInlineScoring, EXCERPT_FALLBACK_HOSTS } = require('../../scripts/lib/opening-night-lane/inline-score.js');
const { readFailures } = require('../../scripts/lib/opening-night-lane/lane-failures.js');

const NIGHT = new Date().toISOString().slice(0, 10);
const SHOW = { id: 'test-show-2026', title: 'Test Show', openingDate: NIGHT };
const DAY = NIGHT.replace(/-/g, '/');
const EXCERPT = 'Test Show returns in a sharp, funny production that lands every one of its family quarrels.';

async function night({ url, outletId, fetched, passes = 6, excerpts = { bwwExcerpt: EXCERPT }, onDiskRows = [] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro10143-'));
  let doc = { reviews: [] };
  let t = Date.now();
  const scoredTexts = [];
  const inline = createInlineScoring({
    show: SHOW, night: NIGHT, ledgerDir: dir, now: () => t,
    fetchPage: async () => ({ content: '<html><body></body></html>' }),
    extractArticle: () => '',
    scoreText: async (text, ctx) => { scoredTexts.push({ text, excerpts: ctx.excerpts }); return { score: 76 }; },
  });
  try {
    const out = await runLaneNight({
      show: SHOW, night: NIGHT, openingDate: NIGHT, ledgerDir: dir, dryRun: true, onDiskRows, maxPasses: passes, passIntervalMs: 10 * 60 * 1000,
      adapters: [{ name: 'bww-roundup', kind: 'aggregator', phase: 'main', discover: async () => [{ url, outletId, source: 'aggregator', aggregatorCited: true, aggregatorDate: NIGHT, excerpts }] }],
      fetchText: async () => '',
      fetchReview: fetched ? async () => fetched : inline.fetchReview,
      scoreReview: inline.scoreReview,
      publishPorts: {
        updateReviews: async (fn) => { const o = fn(doc); doc = o.doc; return o; },
        regenShow: async () => ({}), deploy: async () => {},
        fetchLiveShow: async () => ({ rv: doc.reviews.map((r) => ({ u: r.url })) }),
      },
      now: () => t, wait: async (ms) => { t += ms; },
    });
    return { out, doc, scoredTexts, failures: readFailures(dir, SHOW.id, NIGHT).failures };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

for (const [outletId, url] of [
  ['nytimes', `https://www.nytimes.com/${DAY}/theater/test-show-review.html`],
  ['wsj', 'https://www.wsj.com/articles/test-show-review-on-broadway-d27e51fe'],
  ['washpost', 'https://www.washingtonpost.com/entertainment/theater/test-show-review/'],
]) {
  test(`${outletId}: an empty paywall page with a roundup excerpt and no byline is scored and published`, async () => {
    assert.ok(EXCERPT_FALLBACK_HOSTS.some((h) => new URL(url).hostname.endsWith(h)));
    const r = await night({ url, outletId });
    assert.equal(r.doc.reviews.length, 1, `not published: ${JSON.stringify(r.out.failed)}`);
    assert.equal(r.doc.reviews[0].assignedScore, 76);
    assert.deepEqual(r.scoredTexts, [{ text: '', excerpts: { bwwExcerpt: EXCERPT } }]);
  });
}

test('a row with page text and no byline is still held, and the hold is in the failure record', async () => {
  const url = `https://www.nytimes.com/${DAY}/theater/test-show-review.html`;
  const r = await night({ url, outletId: 'nytimes', fetched: { outlet: 'The New York Times', criticName: null, publishDate: NIGHT, fullText: 'A review with no byline anywhere in it. '.repeat(40) } });
  assert.equal(r.doc.reviews.length, 0);
  const held = r.failures.filter((f) => f.stage === 'card');
  assert.deepEqual(held.map((f) => f.terminal), [false, false, true]);
  assert.match(held[0].reason, /incomplete card \(no criticName\)/);
});

test('grade: a skipped syndicated copy the site holds joins the lane primary (not a miss plus a false positive)', () => {
  const { gradeShadowReport } = require('../../scripts/lib/lane-shadow-grade.js');
  const trib = 'https://www.chicagotribune.com/2026/10/18/review-test-show-broadway/';
  const nydn = 'https://www.nydailynews.com/2026/10/19/test-show-broadway-review/';
  const rep = {
    night: '2026-10-18',
    laneSkipped: [{ key: 'https://chicagotribune.com/2026/10/18/review-test-show-broadway', reason: 'syndicated copy of the nydailynews review by Chris Jones' }],
    reviews: [
      { url: nydn, outlet: 'New York Daily News', side: 'lane-only', laneScore: 86 },
      { url: trib, outlet: 'Chicago Tribune', side: 'site-only', siteScore: 88, siteDate: '2026-10-18' },
    ],
  };
  const g = gradeShadowReport(rep);
  const value = (n) => g.checks.find((c) => c.name === n).value;
  assert.equal(value('onTimeRecall'), 1);
  assert.equal(value('falsePositives'), 0);
  const unrelated = gradeShadowReport({ ...rep, laneSkipped: [] });
  assert.equal(unrelated.checks.find((c) => c.name === 'falsePositives').value, 1);
});

for (const [name, onDisk] of [
  ['the same outlet', { outletId: 'wsj', criticName: 'Charles Isherwood', url: 'https://www.wsj.com/arts-culture/theater/test-show-review-1' }],
  ['two URL forms, byline-less on disk', { outletId: 'wsj', criticName: null, url: 'https://www.wsj.com/arts-culture/theater/test-show-review-2' }],
]) {
  test(`a byline-less excerpt row is not added beside ${name}`, async () => {
    const r = await night({ url: 'https://www.wsj.com/articles/test-show-review-on-broadway-d27e51fe', outletId: 'wsj', onDiskRows: [onDisk] });
    assert.equal(r.doc.reviews.length, 0);
    assert.match(r.out.skipped[0].reason, /already has a review/);
  });
}
