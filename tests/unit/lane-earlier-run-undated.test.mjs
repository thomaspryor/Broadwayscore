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
const verdict = (o) => trust.earlierRunUndatedVerdict({ show: SHOW, night: NIGHT, aggregatorDate: NIGHT, url: CITI, fullText: TONIGHT_TEXT, priorRunUrls: [BERK], ...o });

test('a Galileo-like transfer with a current-production page (theatre named) and a night-dated roundup is accepted', () => {
  const v = verdict({});
  assert.equal(v.action, 'accept');
  assert.deepEqual(v.fields, { publishDate: NIGHT, dateSource: 'roundup-article' });
  assert.ok(v.evidence.includes('page-names-tonights-theatre'));
});

test('a roundup dated the day after the night also counts; "opens on Broadway" stands in for the theatre name', () => {
  assert.equal(verdict({ aggregatorDate: addDays(NIGHT, 1) }).action, 'accept');
  assert.equal(verdict({ fullText: `Galileo opens on Broadway tonight.${PAD}` }).action, 'accept');
});

test('a prior-run review cited by a current roundup is rejected, however the page reads', () => {
  const v = verdict({ url: BERK, fullText: TONIGHT_TEXT });
  assert.equal(v.action, 'reject');
  assert.equal(v.alert, false, 'a proven earlier-run review is the guard working, not an alarm');
  assert.equal(verdict({ url: `${BERK}/?utm_source=x`, priorRunUrls: new Set([BERK]) }).action, 'reject');
});

test('missing evidence returns hold + alert: no theatre named, roundup undated, roundup dated before the night', () => {
  for (const o of [{ fullText: NEUTRAL_TEXT }, { aggregatorDate: null }, { aggregatorDate: addDays(NIGHT, -1) }, { aggregatorDate: addDays(NIGHT, -30) }]) {
    const v = verdict(o);
    assert.equal(v.action, 'hold', JSON.stringify(o));
    assert.equal(v.alert, true, JSON.stringify(o));
    assert.ok(v.reason);
  }
});

test('contradictory evidence (page names the earlier theatre, not tonight\'s) holds + alerts; naming both also holds', () => {
  const v = verdict({ fullText: EARLIER_TEXT });
  assert.equal(v.action, 'hold');
  assert.equal(v.alert, true);
  assert.equal(verdict({ fullText: `${TONIGHT_TEXT} Earlier at Berkeley Repertory Theatre.` }).action, 'hold');
});

test('a critic who reviewed both runs is not a reason to reject (critic is never evidence)', () => {
  assert.equal(verdict({ fullText: `By Brian Scott Lipton. ${TONIGHT_TEXT}` }).action, 'accept');
});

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

test('a query string that distinguishes two reviews is not collapsed onto the earlier run\'s URL', () => {
  assert.equal(verdict({ url: `${CITI}?id=2`, priorRunUrls: [`${CITI}?id=1`] }).action, 'accept');
});

test('replay: a text-less (paywalled) undated review with no evidence is held, not published', async () => {
  const { run, getDoc } = night({ text: '' });
  await run;
  assert.equal(getDoc().reviews.length, 0);
});

test('driver wiring: priorRunUrlsFor / priorRunVenuesFor read the transferOf show from the data files', () => {
  const { priorRunUrlsFor, priorRunVenuesFor } = require('../../scripts/lib/opening-night-lane/driver.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8910-drv-'));
  fs.mkdirSync(path.join(dir, 'data'));
  const rf = path.join(dir, 'reviews.json');
  fs.writeFileSync(rf, JSON.stringify({ reviews: [{ showId: SHOW.transferOf, url: BERK }, { showId: 'other', url: 'https://x.test/a' }] }));
  fs.writeFileSync(path.join(dir, 'data', 'shows.json'), JSON.stringify([{ id: SHOW.transferOf, venue: 'Berkeley Repertory Theatre' }]));
  try {
    assert.deepEqual(priorRunUrlsFor(rf, SHOW), [BERK]);
    assert.deepEqual(priorRunVenuesFor(dir, SHOW), ['Berkeley Repertory Theatre']);
    assert.deepEqual(priorRunUrlsFor(rf, { id: 'new-show' }), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('driver passes priorRunUrls and priorRunVenues on to runLaneNight (source check on the real wiring)', () => {
  const src = fs.readFileSync(new URL('../../scripts/lib/opening-night-lane/driver.js', import.meta.url), 'utf8');
  assert.match(src, /priorRunUrls: priorRunUrlsFor\(reviewsFile, show\), priorRunVenues: priorRunVenuesFor\(repoDir, show\)/);
  assert.match(src, /onDiskUrls, onDiskRows, priorRunUrls, priorRunVenues, now, wait,/);
});
