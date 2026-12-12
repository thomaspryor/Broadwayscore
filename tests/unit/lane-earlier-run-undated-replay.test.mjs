// LIVE-DATA-LANE: runs the real lane runner, which reads data/critic-registry.json and data/shows.json (untracked core data). Runs in check-corpus-drift.yml; the pure verdict guard is lane-earlier-run-undated.test.mjs.
// BRO-8910: Galileo (transfer from Berkeley Rep, press night 2026-12-06). Cititour's page carries no date; the roundup
// date was switched off for any show with an earlier run, so the review sat held until a person added it by hand.
// Accepted now only with positive evidence it is about THIS production; otherwise held AND alerted. Fixture text is
// placeholder metadata only (no review text, private repo rule).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([]));
const trust = require('../../scripts/lib/opening-night-lane/trust-model.js');
const { runLaneNight } = require('../../scripts/lib/opening-night-lane/lane-runner.js');
const { formatPressSignals } = require('../../scripts/lib/opening-night-lane/near-miss.js');

const NIGHT = new Date().toISOString().slice(0, 10); // derived: the replay runs on the real clock (BRO-7424)
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const SHOW = { id: 'galileo-2026', title: 'Galileo', venue: 'Shubert Theatre', openingDate: NIGHT, transferOf: 'galileo-berkeley-rep-regional-2024', priorRuns: [{ venue: 'Berkeley Repertory Theatre' }] };
const CITI = 'https://cititour.com/NYC_Broadway/Galileo/1500';
const BERK = 'https://cititour.com/Berkeley/Galileo/900';
const PAD = ' Placeholder body text for a fixture, no real review words. '.repeat(20);
const TONIGHT_TEXT = `Cititour.com Review. Galileo at the Shubert Theatre.${PAD}`;
const EARLIER_TEXT = `Cititour.com Review. Galileo at Berkeley Repertory Theatre.${PAD}`;
const NEUTRAL_TEXT = `Cititour.com Review. Galileo, a production.${PAD}`;
function night({ text, url = CITI, extraCited = [] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8910-'));
  let doc = { reviews: [] };
  const alerts = [];
  const cited = [url, ...extraCited].map((u) => ({ url: u, source: 'aggregator', aggregatorCited: true, aggregatorDate: NIGHT }));
  const run = runLaneNight({
    show: SHOW, night: NIGHT, openingDate: NIGHT, ledgerDir: dir, dryRun: true, maxPasses: 1, passIntervalMs: 0,
    priorRunUrls: [BERK],
    onPressSignals: async (s) => { alerts.push(s); },
    adapters: [{ name: 'bww-roundup', kind: 'aggregator', phase: 'main', discover: async () => cited }],
    fetchText: async () => '',
    fetchReview: async (a) => ({ outletId: 'cititour', outlet: 'Cititour', criticName: a.url === BERK ? 'Earlier Critic' : 'Brian Scott Lipton', fullText: text, isFullReview: true, publishDate: null }),
    scoreReview: async () => 95,
    publishPorts: {
      updateReviews: async (fn) => { const out = fn(doc); doc = out.doc; return out; },
      regenShow: async () => ({}), deploy: async () => {},
      fetchLiveShow: async () => ({ rv: doc.reviews.map((r) => ({ u: r.url })) }),
    },
    now: () => Date.now(), wait: (ms) => new Promise((r) => setTimeout(r, ms)),
  }).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { run, getDoc: () => doc, alerts };
}

test('replay: the undated Cititour review publishes without the inbox, and the Berkeley Rep review beside it does not', async () => {
  const { run, getDoc, alerts } = night({ text: TONIGHT_TEXT, extraCited: [BERK] });
  await run;
  const urls = getDoc().reviews.map((r) => r.url);
  assert.ok(urls.some((u) => u.includes('/1500')), `Cititour not published: ${JSON.stringify(urls)}`);
  assert.ok(!urls.some((u) => u.includes('/900')), 'a Berkeley Rep 2024 review was accepted');
  assert.equal(getDoc().reviews.find((r) => r.url.includes('/1500')).dateSource, 'roundup-article');
  assert.deepEqual(alerts, [], 'nothing to alert on');
});

test('replay: no evidence the page is tonight\'s: held, and an alert reaches a person once', async () => {
  const { run, getDoc, alerts } = night({ text: NEUTRAL_TEXT });
  await run;
  assert.equal(getDoc().reviews.length, 0);
  assert.equal(alerts.length, 1, JSON.stringify(alerts));
  const [h] = alerts[0].sourceHealth;
  assert.equal(h.kind, 'held-undated');
  const msg = formatPressSignals(SHOW, NIGHT, alerts[0]);
  assert.match(msg.description, /REVIEW HELD, NEEDS A CHECK/);
  assert.match(msg.title, /1 review\(s\) held, needs a check/);
  assert.ok(!/source problem/.test(msg.title));
});

test('replay: a text-less (paywalled) undated review with no evidence is held, not published', async () => {
  const { run, getDoc } = night({ text: '' });
  await run;
  assert.equal(getDoc().reviews.length, 0);
});

