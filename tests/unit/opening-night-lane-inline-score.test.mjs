// LIVE-DATA-LANE: reads data/shows.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// BRO-4784 (epic BRO-4210 phase 2c): inline fetch, extract and score per review, with visible failures and bounded retries.
// Real functions only (CLAUDE.md section 15); fetch and scorer are injected.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const inl = require('../../scripts/lib/opening-night-lane/inline-score.js');
const lf = require('../../scripts/lib/opening-night-lane/lane-failures.js');
const ledger = require('../../scripts/lib/opening-night-lane/ledger.js');
const discovery = require('../../scripts/lib/opening-night-lane/discovery.js');
const publish = require('../../scripts/lib/opening-night-lane/publish.js');
const { runLaneNight } = require('../../scripts/lib/opening-night-lane/lane-runner.js');
const { buildSyntheticFixture } = require('../../scripts/lib/opening-night-lane/rehearsal-fixture.js');

const NIGHT_START = Date.parse('2026-10-18T22:00:00-04:00');

for (const laterEmbargo of [false, true]) test(`the live smoke uses real HTML extractors and persists ensemble fields (later embargo: ${laterEmbargo})`, async (t) => {
  const { runLiveSmoke } = require('../../scripts/lib/opening-night-lane/live-smoke.js');
  const scraper = require('../../scripts/lib/scraper.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro4835-smoke-'));
  const show = { id: 'archived-test-2026', title: 'Archived Test', openingDate: '2026-10-18', category: 'broadway' };
  if (laterEmbargo) { show.openingDate = '2026-10-11'; show.reviewEmbargoAt = '2026-10-18'; }
  const review = { showId: show.id, outletId: 'guardian', url: 'https://www.theguardian.com/stage/2026/oct/18/archived-test-review' };
  const text = 'This is a theatre review of Archived Test. The performances make the production a delight. '.repeat(15);
  const fetches = [];
  t.mock.method(scraper, 'fetchPage', async url => {
    fetches.push(url);
    return { content: `<meta name="author" content="Arifa Akbar"><meta property="article:published_time" content="2026-10-18T20:00:00Z"><article>${text}</article>` };
  });
  const inputs = [];
  const scorer = { scoreReviewFile: async input => {
    inputs.push(input);
    return { success: true, scoredFile: { assignedScore: 83, llmScore: { score: 83 }, llmMetadata: { model: 'ensemble' }, ensembleData: { modelCount: 2 } } };
  } };
  try {
    const result = await runLiveSmoke({ show, review, workDir: dir, fetchPorts: inl.realFetchPorts(), scorer });
    assert.equal(result.pass, true);
    assert.deepEqual(fetches, [review.url]);
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].criticName, 'Arifa Akbar');
    assert.equal(inputs[0].publishDate.slice(0, 10), '2026-10-18');
    assert.ok(inputs[0].fullText.includes('The performances'));
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'data/review-texts', show.id, 'guardian--arifa-akbar--on-2026-10-18.json'), 'utf8'));
    assert.equal(saved.assignedScore, 83);
    assert.deepEqual(saved.ensembleData, { modelCount: 2 });
    assert.deepEqual(saved.llmMetadata, { model: 'ensemble' });
    await assert.rejects(runLiveSmoke({ show, review, workDir: dir, fetchPorts: inl.realFetchPorts(), scorer }), /sandbox must be empty/);
    assert.equal(fetches.length, 1, 'a used sandbox cannot silently skip a fresh fetch');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the live smoke names the reason when discovery would drop the archived URL (first live run: silent admitted:0)', async () => {
  const { runLiveSmoke } = require('../../scripts/lib/opening-night-lane/live-smoke.js');
  const show = { id: 'mystic-pizza-regional-2025', title: 'Mystic Pizza', openingDate: '2025-02-02' };
  const review = { showId: show.id, outletId: 'theatermania', url: 'https://www.theatermania.com/news/review-mystic-pizza-comes-with-lots-of-tasty-toppings-at-paper-mill-playhouse_1762630/' };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro4835-reject-'));
  try {
    await assert.rejects(runLiveSmoke({ show, review, workDir: dir, fetchPorts: {}, scorer: {} }), /discovery would reject .*non-review-path/);
    assert.deepEqual(fs.readdirSync(dir), [], 'nothing written before the preflight passes');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a failed persistence leaves no scored ledger event, so a restart can recover', async () => {
  const s = sandbox();
  try {
    const root = path.join(s.dir, 'blocked-root');
    fs.writeFileSync(root, 'not a directory');
    const run = await s.run({ reviewTextsDir: root, maxPasses: 1 });
    assert.equal(run.admitted.length, 0);
    assert.ok(run.errors.length > 0);
    assert.ok(!ledger.readLedger(s.ledgerDir, s.fixture.show.id, s.fixture.night).events.some(e => e.stage === 'scored'));
    fs.unlinkSync(root);
    const recovered = await s.run({ reviewTextsDir: root });
    assert.ok(recovered.admitted.length > 0);
    assert.ok(fs.readdirSync(path.join(root, s.fixture.show.id)).length > 0);
  } finally { s.cleanup(); }
});

test('scored lane rows are persisted in night-specific files before the scored ledger event', async () => {
  const s = sandbox();
  try {
    const root = path.join(s.dir, 'review-texts');
    const run = await s.run({ reviewTextsDir: root });
    assert.equal(run.errors.length, 0);
    const showDir = path.join(root, s.fixture.show.id);
    assert.ok(fs.existsSync(showDir), 'the review-texts writer ran');
    const files = fs.readdirSync(showDir);
    assert.equal(files.length, run.admitted.length);
    for (const file of files) {
      assert.match(file, /--on-2026-10-18(?:--[^.]+)?\.json$/);
      const row = JSON.parse(fs.readFileSync(path.join(showDir, file), 'utf8'));
      assert.ok(Number.isFinite(row.assignedScore));
      assert.equal(row.showId, s.fixture.show.id);
      assert.ok(row.openingNightLane);
    }
    await s.run({ reviewTextsDir: root });
    assert.deepEqual(fs.readdirSync(showDir), files, 'a restart does not create more files');
  } finally { s.cleanup(); }
});

function sandbox({ failFetch = {}, failScore = {}, scorer, retryMs, aggregatorFor, extractArticle, extractRating } = {}) {
  const fixture = buildSyntheticFixture();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro4784-'));
  let t = NIGHT_START;
  const now = () => t;
  const wait = async (ms) => { t += ms; };
  const byUrl = new Map(fixture.reviews.map((r) => [r.url, r]));
  const byKey = new Map(fixture.reviews.map((r) => [discovery.canonicalUrl(r.url), r]));
  const calls = { fetch: [], score: [] };
  const left = { fetch: { ...failFetch }, score: { ...failScore } };
  const stripKey = (u) => discovery.canonicalUrl(u);
  const fetchPage = async (url) => {
    const k = stripKey(url);
    calls.fetch.push({ k, at: t });
    if (left.fetch[k] > 0) { left.fetch[k] -= 1; throw new Error('503 from outlet'); }
    const e = byKey.get(k);
    if (!e) throw new Error('404');
    return { content: `<html><article>${e.text}</article></html>` };
  };
  const scoreText = scorer || (async (text, ctx) => {
    const k = stripKey(ctx.url);
    calls.score.push({ k, at: t });
    if (left.score[k] > 0) { left.score[k] -= 1; throw new Error('model timeout'); }
    return { score: byKey.get(k).score };
  });
  const scoring = inl.createInlineScoring({
    show: fixture.show, night: fixture.night, ledgerDir: path.join(dir, 'ledger'), now, fetchPage,
    extractArticle: extractArticle || ((html) => (html.match(/<article>([\s\S]*)<\/article>/) || [])[1] || null),
    extractMeta: (html, url) => ({ criticName: byKey.get(stripKey(url)).criticName, outlet: byKey.get(stripKey(url)).outletId, publishDate: '2026-10-19' }),
    aggregatorFor: aggregatorFor || ((c) => (byKey.get(c.key) || {}).aggregator || {}), scoreText, ...(retryMs ? { retryMs } : {}), ...(extractRating ? { extractRating } : {}),
  });
  const reviewsFile = path.join(dir, 'reviews.json');
  fs.writeFileSync(reviewsFile, JSON.stringify({ reviews: [] }));
  const publishPorts = { ...publish.createReviewsFilePort(reviewsFile), regenShow: async () => {}, deploy: async () => {}, fetchLiveShow: async () => ({ rv: JSON.parse(fs.readFileSync(reviewsFile, 'utf8')).reviews.map((r) => ({ u: r.url })) }) };
  const run = (extra = {}) => runLaneNight({
    show: fixture.show, night: fixture.night, openingDate: fixture.openingDate, adapters: [discovery.bwwRoundupAdapter()],
    fetchText: async (u) => { if (!(u in fixture.pages)) throw new Error('404'); return fixture.pages[u]; },
    ledgerDir: path.join(dir, 'ledger'), publishPorts, dryRun: true, now, wait, latency: { fetchMs: 3000, scoreMs: 5000 }, windowMs: 40 * 60 * 1000,
    fetchReview: scoring.fetchReview, scoreReview: scoring.scoreReview, ...extra,
  });
  return { fixture, dir, scoring, run, calls, byKey, ledgerDir: path.join(dir, 'ledger'), now, cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) };
}

const roundupKeys = (fixture) => fixture.reviews.filter((r) => r.via === 'bww-roundup').slice(0, 19).map((r) => discovery.canonicalUrl(r.url));

test('with injected fetch and scorer, every fixture review reaches scored, each within 5 minutes of being seen', async () => {
  const s = sandbox();
  try {
    const res = await s.run();
    assert.deepEqual(res.failed, []);
    const events = ledger.readLedger(s.ledgerDir, s.fixture.show.id, s.fixture.night).events;
    for (const key of roundupKeys(s.fixture)) {
      const e = ledger.reviewStates(events).find((r) => r.reviewKey === key);
      assert.ok(e && 'scored' in e.firstAt, `${key} reached scored`);
      assert.ok(Date.parse(e.firstAt.scored) - Date.parse(e.firstAt.discovered) < 5 * 60 * 1000, 'URL seen to scored under 5 minutes');
    }
    assert.equal(lf.readFailures(s.ledgerDir, s.fixture.show.id, s.fixture.night).failures.length, 0, 'a clean run writes no failure records');
  } finally { s.cleanup(); }
});

test('a failing fetch leaves a visible record with its reason and next retry time, waits out the backoff, then succeeds', async () => {
  const s = sandbox({ failFetch: {} });
  try {
    const key = roundupKeys(s.fixture)[2];
    const s2 = sandbox({ failFetch: { [key]: 2 } });
    try {
      const res = await s2.run();
      assert.deepEqual(res.failed, []);
      const { failures } = lf.readFailures(s2.ledgerDir, s2.fixture.show.id, s2.fixture.night);
      const mine = failures.filter((f) => f.reviewKey === key);
      assert.equal(mine.length, 2);
      assert.deepEqual(mine.map((f) => f.attempt), [1, 2]);
      assert.ok(mine.every((f) => f.stage === 'fetch' && /503 from outlet/.test(f.reason) && f.terminal === false && f.nextRetryAt));
      assert.ok(Date.parse(mine[0].nextRetryAt) - Date.parse(mine[0].at) === 30 * 1000, 'first retry after the first backoff step');
      const events = ledger.readLedger(s2.ledgerDir, s2.fixture.show.id, s2.fixture.night).events;
      assert.ok('scored' in ledger.reviewStates(events).find((r) => r.reviewKey === key).firstAt, 'it still got scored');
      const fetches = s2.calls.fetch.filter((c) => c.k === key);
      assert.equal(fetches.length, 3, 'two failures then the success; the backoff stopped any extra attempts');
      assert.ok(fetches[1].at - fetches[0].at >= 30 * 1000 && fetches[2].at - fetches[1].at >= 2 * 60 * 1000, 'attempts respect the schedule');
      assert.equal(lf.unresolved(failures, new Set(ledger.reviewStates(events).filter((r) => 'scored' in r.firstAt).map((r) => r.reviewKey))).length, 0, 'nothing left unresolved');
    } finally { s2.cleanup(); }
  } finally { s.cleanup(); }
});

test('a fetch that never recovers ends in a TERMINAL record and a failed entry, never a silent skip', async () => {
  const probe = sandbox();
  const key = roundupKeys(probe.fixture)[4];
  probe.cleanup();
  const s = sandbox({ failFetch: { [key]: 99 } });
  try {
    const res = await s.run();
    assert.equal(res.failed.length, 1);
    assert.equal(res.failed[0].key, key);
    assert.match(res.failed[0].reason, /failed for good after 5 attempt/);
    const { failures } = lf.readFailures(s.ledgerDir, s.fixture.show.id, s.fixture.night);
    const mine = failures.filter((f) => f.reviewKey === key);
    assert.equal(mine.length, 5);
    assert.equal(mine[4].terminal, true);
    assert.equal(mine[4].nextRetryAt, null);
    const events = ledger.readLedger(s.ledgerDir, s.fixture.show.id, s.fixture.night).events;
    assert.ok(!('scored' in ledger.reviewStates(events).find((r) => r.reviewKey === key).firstAt), 'never reaches scored');
    assert.equal(lf.unresolved(failures, new Set()).filter((f) => f.reviewKey === key)[0].terminal, true);
    assert.equal(s.calls.fetch.filter((c) => c.k === key).length, 5, 'bounded: exactly the attempts the schedule allows');
    const others = ledger.reviewStates(events).filter((r) => r.reviewKey !== key && 'scored' in r.firstAt).length;
    assert.equal(others, 18, 'one bad review does not hold up the others');
  } finally { s.cleanup(); }
});

test('score failures retry on their own backoff; a scorer rejection is terminal at once and visible', async () => {
  const probe = sandbox();
  const [a, b] = roundupKeys(probe.fixture).slice(5, 7);
  probe.cleanup();
  const s = sandbox({ failScore: { [a]: 1 }, scorer: undefined });
  try {
    const res = await s.run();
    assert.deepEqual(res.failed, []);
    const f = lf.readFailures(s.ledgerDir, s.fixture.show.id, s.fixture.night).failures.filter((x) => x.reviewKey === a);
    assert.equal(f.length, 1);
    assert.equal(f[0].stage, 'score');
    assert.match(f[0].reason, /model timeout/);
  } finally { s.cleanup(); }
  const rej = sandbox({ scorer: async (t, ctx) => (discovery.canonicalUrl(ctx.url) === b ? { rejected: true, rejection: 'wrong_show' } : { score: 70 }) });
  try {
    const res = await rej.run();
    assert.equal(res.failed.length, 1);
    assert.match(res.failed[0].reason, /rejected the review: wrong_show/);
    const f = lf.readFailures(rej.ledgerDir, rej.fixture.show.id, rej.fixture.night).failures.filter((x) => x.reviewKey === b);
    assert.equal(f.length, 1);
    assert.equal(f[0].terminal, true);
  } finally { rej.cleanup(); }
});

test('a scorer that returns no number, or all models failed, is a failure, never a score of 0 or 50', async () => {
  const s = sandbox({ scorer: async () => ({ allModelsFailed: true, score: 50 }), retryMs: [1000] });
  try {
    const res = await s.run();
    assert.ok(res.failed.length > 0);
    const events = ledger.readLedger(s.ledgerDir, s.fixture.show.id, s.fixture.night).events;
    const withText = s.fixture.reviews.filter((r) => r.via === 'bww-roundup' && r.text).map((r) => discovery.canonicalUrl(r.url));
    for (const k of withText.slice(0, 18)) {
      const st = ledger.reviewStates(events).find((r) => r.reviewKey === k);
      assert.ok(!st || !('scored' in st.firstAt), 'no score was invented');
    }
    const doc = JSON.parse(fs.readFileSync(path.join(s.dir, 'reviews.json'), 'utf8'));
    assert.ok(doc.reviews.every((r) => r.assignedScore !== 50 || r.scoreSource), 'nothing published at a fake 50');
  } finally { s.cleanup(); }
});

test('a paywalled page: aggregator thumb gives the low-confidence fallback; with no aggregator score it is a failure', async () => {
  const fixture = buildSyntheticFixture();
  const nyt = fixture.reviews.find((r) => r.outletId === 'nytimes');
  const key = discovery.canonicalUrl(nyt.url);
  const blank = (html) => null; // the extractor finds nothing, as on a paywall
  const withThumb = sandbox();
  try {
    const res = await withThumb.run();
    // The NYT fixture has an empty text and a thumb: the page carries no article, the aggregator carries the score.
    assert.ok(!res.failed.some((f) => f.key === key), 'a paywalled review with an aggregator thumb is not a failure');
    const doc = JSON.parse(fs.readFileSync(path.join(withThumb.dir, 'reviews.json'), 'utf8'));
    const row = doc.reviews.find((r) => r.outletId === 'nytimes');
    assert.equal(row.scoreSource, 'lane-aggregator-thumb');
    assert.equal(row.needsRecollection, true);
  } finally { withThumb.cleanup(); }
  const noAgg = sandbox({ extractArticle: blank, aggregatorFor: () => ({}), retryMs: [1000] });
  try {
    const res = await noAgg.run();
    assert.ok(res.failed.length > 0, 'no text and no aggregator score: visible failures');
    assert.ok(lf.readFailures(noAgg.ledgerDir, noAgg.fixture.show.id, noAgg.fixture.night).failures.some((f) => /no extractable text/.test(f.reason)));
  } finally { noAgg.cleanup(); }
});

test('createInlineScoring refuses missing dependencies', () => {
  assert.throws(() => inl.createInlineScoring({ show: { id: 'x' } }), /is required/);
  assert.equal(typeof inl.realFetchPorts, 'function');
});

test('ensembleScoreText goes through the production scoreReviewFile path and treats each outcome correctly', async () => {
  const seenFiles = [];
  const mk = (res) => ({ scoreReviewFile: async (file) => { seenFiles.push(file); return typeof res === 'function' ? res(file) : res; } });
  const ctx = { showId: 's', showTitle: 'The Rehearsal Play', outletId: 'variety', outlet: 'Variety', criticName: 'F. Rizzo', url: 'https://variety.com/x' };
  const scoredFile = { assignedScore: 77, llmScore: { score: 77 }, llmMetadata: { model: 'm' }, ensembleData: { ensembleSource: 'ensemble-unanimous' } };
  const ok = await inl.ensembleScoreText(mk({ success: true, scoredFile, ensembleResult: { score: 77 } }))('text', ctx);
  assert.equal(ok.score, 77);
  assert.deepEqual(Object.keys(ok.extra), ['llmScore', 'llmMetadata', 'ensembleData']);
  assert.equal(seenFiles[0].showTitle, 'The Rehearsal Play', 'the show title reaches the input validator and the models');
  assert.equal(seenFiles[0].fullText, 'text');
  const rej = await inl.ensembleScoreText(mk({ success: true, rejected: true, rejection: 'wrong_show' }))('t', ctx);
  assert.deepEqual(rej, { rejected: true, rejection: 'wrong_show' });
  const inv = await inl.ensembleScoreText(mk({ success: false, inputValidationFailed: true, error: 'input_validation_failed:nav_chrome' }))('t', ctx);
  assert.equal(inv.rejected, true);
  assert.match(inv.rejection, /nav_chrome/);
  await assert.rejects(inl.ensembleScoreText(mk({ success: false, error: 'All ensemble models failed' }))('t', ctx), /All ensemble models failed/);
  await assert.rejects(inl.ensembleScoreText(mk({ success: true, scoredFile, ensembleResult: { singleModelEmergency: true } }))('t', ctx), /single-model emergency/);
  await assert.rejects(inl.ensembleScoreText(mk(undefined))('t', ctx), /ensemble scoring failed/);
});

test('score extras (llmScore, ensembleData) are merged into the published row', async () => {
  const s = sandbox({ scorer: async (t, ctx) => ({ score: 71, extra: { ensembleData: { ensembleSource: 'ensemble-majority' }, llmScore: { score: 71 } } }) });
  try {
    await s.run();
    const doc = JSON.parse(fs.readFileSync(path.join(s.dir, 'reviews.json'), 'utf8'));
    const withText = doc.reviews.filter((r) => r.fullText);
    assert.ok(withText.length > 10);
    assert.ok(withText.every((r) => r.assignedScore === 71 && r.ensembleData.ensembleSource === 'ensemble-majority' && r.llmScore.score === 71));
  } finally { s.cleanup(); }
});

test('the scorer is told the show title and market context', async () => {
  const ctxs = [];
  const s = sandbox({ scorer: async (t, ctx) => { ctxs.push(ctx); return { score: 70 }; } });
  try {
    await s.run();
    assert.ok(ctxs.length > 10);
    assert.ok(ctxs.every((c) => c.showTitle === s.fixture.show.title && c.showId === s.fixture.show.id && c.url));
  } finally { s.cleanup(); }
});

test('a hard paywall (403) with an aggregator thumb takes the fallback score at once; exhausted fetch retries with a thumb fall back too, with the failures on record', async () => {
  const probe = sandbox();
  const nytKey = discovery.canonicalUrl(probe.fixture.reviews.find((r) => r.outletId === 'nytimes').url);
  probe.cleanup();
  {
    // 403 on the NYT page: the fixture's NYT review carries a thumb.
    const s403 = sandbox();
    try {
      const sc = inl.createInlineScoring({
        show: s403.fixture.show, night: s403.fixture.night, ledgerDir: s403.ledgerDir, now: s403.now,
        fetchPage: async () => { const e = new Error('HTTP 403 Forbidden'); e.status = 403; throw e; },
        extractArticle: () => null, aggregatorFor: () => ({ thumb: 'Up' }), scoreText: async () => ({ score: 70 }),
      });
      const out = await sc.fetchReview({ key: nytKey, url: 'https://www.nytimes.com/x' });
      assert.equal(out.fullText, '');
      assert.equal(out.fallbackReason, 'paywall');
      const f = lf.readFailures(s403.ledgerDir, s403.fixture.show.id, s403.fixture.night).failures;
      assert.equal(f.length, 1);
      assert.match(f[0].reason, /paywall: using the aggregator score/);
      assert.equal(f[0].terminal, false);
    } finally { s403.cleanup(); }
    // Retries exhausted on a 503: fallback again, never a rejection.
    const s503 = sandbox();
    try {
      const clock = { v: s503.now() };
      const sc = inl.createInlineScoring({
        show: s503.fixture.show, night: s503.fixture.night, ledgerDir: s503.ledgerDir, now: () => clock.v,
        fetchPage: async () => { throw new Error('503'); }, extractArticle: () => null, aggregatorFor: () => ({ stars: 4 }), scoreText: async () => ({ score: 70 }),
        retryMs: [10, 10],
      });
      const cand = { key: nytKey, url: 'https://www.nytimes.com/x' };
      let out = null;
      for (let i = 0; i < 6 && !out; i++) { clock.v += 1000; try { out = await sc.fetchReview(cand); } catch (e) { assert.ok(e instanceof inl.LaneRetryError, e.message); } }
      assert.equal(out.fallbackReason, 'fetch-exhausted');
      assert.equal(lf.readFailures(s503.ledgerDir, s503.fixture.show.id, s503.fixture.night).failures.filter((x) => x.reviewKey === nytKey).length, 3);
    } finally { s503.cleanup(); }
  }
});

test('a score retry never fetches the page again, and a backed-off score is not re-fetched before its time', async () => {
  const probe = sandbox();
  const key = roundupKeys(probe.fixture)[8];
  probe.cleanup();
  const s = sandbox({ failScore: { [key]: 2 } });
  try {
    const res = await s.run();
    assert.deepEqual(res.failed, []);
    assert.equal(s.calls.fetch.filter((c) => c.k === key).length, 1, 'one fetch for three scoring attempts');
    assert.equal(s.calls.score.filter((c) => c.k === key).length, 3);
  } finally { s.cleanup(); }
});

test('one transient failure still gets the review scored within 5 minutes of being seen', async () => {
  const probe = sandbox();
  const key = roundupKeys(probe.fixture)[3];
  probe.cleanup();
  const s = sandbox({ failFetch: { [key]: 1 } });
  try {
    await s.run();
    const events = ledger.readLedger(s.ledgerDir, s.fixture.show.id, s.fixture.night).events;
    const st = ledger.reviewStates(events).find((r) => r.reviewKey === key);
    assert.ok(Date.parse(st.firstAt.scored) - Date.parse(st.firstAt.discovered) < 5 * 60 * 1000);
  } finally { s.cleanup(); }
});

test('a restarted lane keeps its retry state: attempts carry over and a terminal verdict stays terminal', async () => {
  const probe = sandbox();
  const key = roundupKeys(probe.fixture)[6];
  probe.cleanup();
  const s = sandbox({ failFetch: { [key]: 99 } });
  try {
    const first = await s.run();
    assert.equal(first.failed.length, 1);
    const before = s.calls.fetch.filter((c) => c.k === key).length;
    // "Restart": a brand-new scoring object over the same ledger dir.
    const again = inl.createInlineScoring({
      show: s.fixture.show, night: s.fixture.night, ledgerDir: s.ledgerDir, now: s.now, fetchPage: async () => { throw new Error('should not be called'); },
      extractArticle: () => null, scoreText: async () => ({ score: 1 }),
    });
    await assert.rejects(again.fetchReview({ key, url: 'https://example.com/x' }), (e) => e.permanent === true && /failed for good earlier/.test(e.message));
    assert.equal(s.calls.fetch.filter((c) => c.k === key).length, before, 'no further fetches for a terminal review');
  } finally { s.cleanup(); }
});

test('lane-failures: strict about its input, tolerant of a torn last line, and unresolved() keeps terminal and unscored', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro4784f-'));
  try {
    const base = { show: 'show-a', night: '2026-10-18', reviewKey: 'k1', stage: 'fetch', reason: 'boom', attempt: 1 };
    assert.throws(() => lf.appendFailure(dir, { ...base, stage: 'nope' }), /unknown stage/);
    assert.throws(() => lf.appendFailure(dir, { ...base, reviewKey: '' }), /reviewKey/);
    assert.throws(() => lf.appendFailure(dir, { ...base, attempt: 0 }), /attempt/);
    assert.throws(() => lf.appendFailure(dir, { ...base, show: 'Bad Show' }), /bad show/);
    lf.appendFailure(dir, base);
    lf.appendFailure(dir, { ...base, reviewKey: 'k2', attempt: 3, terminal: true });
    fs.appendFileSync(lf.failuresPath(dir, 'show-a', '2026-10-18'), '{"half":');
    const r = lf.readFailures(dir, 'show-a', '2026-10-18');
    assert.equal(r.failures.length, 2);
    assert.equal(r.corrupt, 1);
    assert.deepEqual(lf.unresolved(r.failures, new Set(['k1'])).map((f) => f.reviewKey), ['k2']);
    assert.deepEqual(lf.readFailures(dir, 'show-b', '2026-10-18'), { failures: [], corrupt: 0 });
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

// BRO-6066: Deadline's 956-char extraction and WSJ's teaser were sent to the scorer once, refused as body_too_short (its
// 1000-char floor) and lost. Under the floor is now a fetch retry; the last attempt scores what it has as 'truncated'.
test('text under the scorer floor is fetched again on the backoff, then scored as a truncated partial on the last attempt', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro6066-short-'));
  try {
    let t = NIGHT_START;
    let fetches = 0;
    const show = { id: 'short-text-2026', title: 'Short Text', category: 'broadway' };
    const scored = [];
    const sc = inl.createInlineScoring({
      show, night: '2026-10-18', ledgerDir: dir, now: () => t, retryMs: [1000, 1000],
      fetchPage: async () => { fetches++; return { content: 'x' }; },
      extractArticle: () => 'A partial copy of the review. '.repeat(20) + 'x'.repeat(fetches), // ~600 chars, growing: over minTextChars, under 1000
      scoreText: async (text, ctx) => { scored.push(ctx.contentTier); return { score: 70 }; },
    });
    const cand = { url: 'https://deadline.com/2026/10/short-text-broadway-review-1/' };
    await assert.rejects(sc.fetchReview(cand), inl.LaneRetryError);
    await assert.rejects(sc.fetchReview(cand), /backing off/, 'no second fetch inside the backoff');
    t += 1000;
    await assert.rejects(sc.fetchReview(cand), inl.LaneRetryError);
    t += 1000;
    const got = await sc.fetchReview(cand);
    assert.equal(fetches, 3);
    assert.equal(got.contentTier, 'truncated');
    assert.equal(got.fullText.length, 603); // 600 + 3 growth chars
    await sc.scoreReview({ url: cand.url, fullText: got.fullText, showId: show.id }, got);
    assert.deepEqual(scored, ['truncated'], 'the scorer is told it is a partial copy');
    const recs = lf.readFailures(dir, show.id, '2026-10-18').failures;
    assert.equal(recs.length, 3);
    assert.ok(recs.every((f) => f.terminal === false && /only 60[123] chars/.test(f.reason)));
    assert.match(recs[2].reason, /scoring it as a partial copy/);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

test('a full-length body is scored as complete on the first fetch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro6066-full-'));
  try {
    const sc = inl.createInlineScoring({
      show: { id: 'full-2026', title: 'Full' }, night: '2026-10-18', ledgerDir: dir, now: () => NIGHT_START,
      fetchPage: async () => ({ content: 'x' }), extractArticle: () => 'A whole review body. '.repeat(60),
      scoreText: async () => ({ score: 70 }),
    });
    const got = await sc.fetchReview({ url: 'https://deadline.com/2026/10/full-broadway-review-2/' });
    assert.equal(got.contentTier, undefined);
    assert.equal(lf.readFailures(dir, 'full-2026', '2026-10-18').failures.length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

test('ensembleScoreText passes a truncated tier through and defaults to complete', async () => {
  const seen = [];
  const st = inl.ensembleScoreText({ scoreReviewFile: async (f) => { seen.push(f.contentTier); return { success: true, scoredFile: { assignedScore: 60 } }; } });
  await st('text', { url: 'https://a.example/r', contentTier: 'truncated' });
  await st('text', { url: 'https://a.example/r' });
  assert.deepEqual(seen, ['truncated', 'complete']);
});

test('the same short length twice stops the refetching and scores the partial copy', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro6066-same-'));
  try {
    let t = NIGHT_START; let fetches = 0;
    const sc = inl.createInlineScoring({
      show: { id: 'same-2026', title: 'Same' }, night: '2026-10-18', ledgerDir: dir, now: () => t, retryMs: [1000, 1000, 1000],
      fetchPage: async () => { fetches++; return { content: 'x' }; }, extractArticle: () => 'The same 956-char cut every time. '.repeat(20),
      scoreText: async () => ({ score: 70 }),
    });
    const cand = { url: 'https://deadline.com/2026/10/same-broadway-review-3/' };
    await assert.rejects(sc.fetchReview(cand), inl.LaneRetryError);
    t += 1000;
    const got = await sc.fetchReview(cand);
    assert.equal(fetches, 2, 'no third and fourth paid fetch for an identical result');
    assert.equal(got.contentTier, 'truncated');
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

// BRO-6066 ship-check: a partial copy scored now is still collected in full later (it was published needsRecollection:false).
test('a review scored from a truncated partial copy is queued for re-collection', async () => {
  const s = sandbox({ extractArticle: () => 'A partial copy of the review, cut short by the page. '.repeat(12), retryMs: [] });
  try {
    await s.run();
    const rows = JSON.parse(fs.readFileSync(path.join(s.dir, 'reviews.json'), 'utf8')).reviews;
    assert.ok(rows.length > 0);
    for (const r of rows.filter((x) => x.contentTier === 'truncated')) assert.equal(r.needsRecollection, true, r.url);
    assert.ok(rows.some((x) => x.contentTier === 'truncated'));
  } finally { s.cleanup(); }
});

// ---- BRO-6073: Talkin' Broadway through Browserbase (browserbase-fetch.js) ----
const bbf = require('../../scripts/lib/opening-night-lane/browserbase-fetch.js');
const TB_URL = 'https://www.talkinbroadway.com/page/world/AFewGoodMen.html';
const KEYS = { BROWSERBASE_API_KEY: 'k', BROWSERBASE_PROJECT_ID: 'p' };

/** A fake Browserbase: counts sessions, pages open and closed; `read` decides what each page shows. */
function fakeBB({ env = KEYS, createSession, read, now, ...opts } = {}) {
  const st = { sessions: 0, open: 0, closed: 0, browsersClosed: 0, reads: [] };
  const mkBrowser = () => {
    let connected = true;
    return {
      isConnected: () => connected, on: () => {}, close: async () => { connected = false; st.browsersClosed++; },
      contexts: () => [{ newPage: async () => { st.open++; return { close: async () => { st.closed++; } }; } }],
    };
  };
  const fetcher = bbf.createBrowserbaseFetcher({
    env, now,
    createSession: createSession || (async () => { st.sessions++; await new Promise((r) => setTimeout(r, 5)); return { id: `s${st.sessions}`, connectUrl: 'wss://x' }; }),
    connect: async () => mkBrowser(),
    readPage: async (_p, url) => { st.reads.push(url); return read ? read(url) : { status: 200, finalUrl: url, html: '<html>tb</html>', challenge: false }; },
    ...opts,
  });
  return { fetcher, st };
}
const refusal = (message) => Object.assign(new Error(message), { bbNoSession: true });

test('BRO-6073: a talkinbroadway.com review URL routes through Browserbase; nytimes.com and look-alike hosts do not', async () => {
  assert.equal(bbf.routesThroughBrowserbase(TB_URL), true);
  assert.equal(bbf.routesThroughBrowserbase('https://talkinbroadway.com/page/ob/index.html'), true);
  assert.equal(bbf.routesThroughBrowserbase('https://www.nytimes.com/2026/10/29/theater/a-few-good-men-review.html'), false);
  assert.equal(bbf.routesThroughBrowserbase('https://nottalkinbroadway.com/x'), false);
  assert.equal(bbf.routesThroughBrowserbase('not a url'), false);
  const { fetcher, st } = fakeBB();
  const plain = [];
  const fetchPage = bbf.laneFetchPage({ fetchPage: async (u) => { plain.push(u); return { content: 'plain' }; }, browserbase: fetcher });
  assert.deepEqual(await fetchPage(TB_URL), { content: '<html>tb</html>', finalUrl: null, status: 200, via: 'browserbase' });
  assert.deepEqual(await fetchPage('https://www.nytimes.com/x'), { content: 'plain' });
  assert.deepEqual(st.reads, [TB_URL]);
  assert.deepEqual(plain, ['https://www.nytimes.com/x']);
});

test('BRO-6073: one session, created once for concurrent fetches and reused; every page is closed', async () => {
  const { fetcher, st } = fakeBB();
  await Promise.all([1, 2, 3, 4].map((i) => fetcher.fetch(`${TB_URL}?${i}`)));
  await fetcher.fetch(TB_URL);
  assert.equal(st.sessions, 1);
  assert.equal(st.open, 5);
  await new Promise((r) => setImmediate(r));
  assert.equal(st.closed, 5);
  await fetcher.close();
  assert.equal(st.browsersClosed, 1);
});

test('BRO-6073: a 404 is an error with its status and a challenge a 403, never a paid fallback; a short or 403-reported loaded page is content', async () => {
  const { fetcher } = fakeBB({ read: (url) => (/missing/.test(url)
    ? { status: 404, finalUrl: url, html: '<html>Not Found</html>', challenge: false }
    : /solved/.test(url) ? { status: 403, finalUrl: url, html: '<html>review</html>', challenge: false }
      : { status: 403, finalUrl: url, html: '<title>Just a moment...</title>', challenge: true }) });
  let plainCalls = 0;
  const fetchPage = bbf.laneFetchPage({ fetchPage: async () => { plainCalls++; return { content: 'plain' }; }, browserbase: fetcher });
  await assert.rejects(fetchPage('https://www.talkinbroadway.com/missing.html'), (e) => e.status === 404 && /not found/.test(e.message));
  await assert.rejects(fetchPage(TB_URL), (e) => e.status === 403 && /\b403\b.*Cloudflare challenge/.test(e.message));
  // After the challenge is solved page.goto still reports its 403; the content is the page.
  assert.equal((await fetchPage('https://www.talkinbroadway.com/solved.html')).content, '<html>review</html>');
  assert.equal(plainCalls, 0, 'never a paid fallback for a page the browser did load');
});

test('BRO-6073: a session whose browser never connects is released, and the route pauses', async () => {
  const released = [];
  const { fetcher } = fakeBB({ cooldownMs: 1000, connect: async () => { throw new Error('ws closed'); }, releaseSession: async (id) => { released.push(id); } });
  await assert.rejects(fetcher.fetch(TB_URL), (e) => e.bbUnavailable && /connect failed/.test(e.message));
  assert.deepEqual(released, ['s1']);
  assert.equal(fetcher.available(), false);
});

test('BRO-6073: close() while a session is still being created waits for it and closes it; nothing opens after close', async () => {
  const { fetcher, st } = fakeBB();
  const inflight = fetcher.fetch(TB_URL).catch(() => {});
  await fetcher.close();
  await inflight;
  await new Promise((r) => setImmediate(r));
  assert.equal(st.sessions, 1);
  assert.equal(st.browsersClosed, 1, 'the session created during close() is closed');
  await assert.rejects(fetcher.fetch(TB_URL), (e) => e.bbUnavailable);
  assert.equal(st.sessions, 1, 'no session after close');
});

test('BRO-6073: no keys, kill switch, allowance used or denied host turn the route off for the run; routed hosts go to fetchPage', async () => {
  const noKeys = fakeBB({ env: {} });
  assert.equal(noKeys.fetcher.available(), false);
  for (const msg of ['Browserbase kill switch active (BROWSERBASE_KILL_SWITCH=true)', 'Browserbase caller allowance used (8/8)', 'Browserbase host denied (talkinbroadway.com)', 'createBbSession: BROWSERBASE_API_KEY / BROWSERBASE_PROJECT_ID not set']) {
    let calls = 0;
    const { fetcher } = fakeBB({ createSession: async () => { calls++; throw refusal(msg); } });
    const fetchPage = bbf.laneFetchPage({ fetchPage: async () => ({ content: 'plain' }), browserbase: fetcher });
    assert.deepEqual(await fetchPage(TB_URL), { content: 'plain' }, msg);
    assert.deepEqual(await fetchPage(TB_URL), { content: 'plain' }, msg);
    assert.equal(calls, 1, `${msg}: asked once, then off`);
    assert.equal(fetcher.available(), false);
  }
});

test('BRO-6073: a reserve or day-cap refusal, or a failed create, pauses the route for the cooldown, then tries again', async () => {
  let t = 0;
  let calls = 0;
  const { fetcher } = fakeBB({ now: () => t, cooldownMs: 1000, createSession: async () => { calls++; if (calls === 1) throw refusal(calls % 2 ? 'Browserbase caller allowance used (count unknown)' : 'recovery reserve held'); if (calls === 2) throw new Error('500 from Browserbase'); return { id: 'ok', connectUrl: 'wss://x' }; } });
  const fetchPage = bbf.laneFetchPage({ fetchPage: async () => ({ content: 'plain' }), browserbase: fetcher });
  assert.equal((await fetchPage(TB_URL)).content, 'plain');
  assert.equal(fetcher.available(), false);
  assert.equal((await fetchPage(TB_URL)).content, 'plain');
  assert.equal(calls, 1, 'paused: not asked again inside the cooldown');
  t = 1000;
  assert.equal((await fetchPage(TB_URL)).content, 'plain');
  assert.equal(calls, 2);
  t = 2000;
  assert.equal((await fetchPage(TB_URL)).via, 'browserbase');
  assert.equal(calls, 3);
});

test('BRO-6073: sessions rotate before their timeout, at most maxSessions a run', async () => {
  let t = 0;
  const { fetcher, st } = fakeBB({ now: () => t, maxSessions: 2, sessionTimeoutSec: 600 });
  await fetcher.fetch(TB_URL);
  t = 299 * 1000;
  await fetcher.fetch(TB_URL);
  assert.equal(st.sessions, 1, 'reused while more than 5 min of its timeout is left');
  t = 301 * 1000;
  await fetcher.fetch(TB_URL);
  assert.equal(st.sessions, 2, 'replaced 5 min before its timeout');
  assert.equal(st.browsersClosed, 1, 'the replaced session is closed');
  t = 700 * 1000;
  await assert.rejects(fetcher.fetch(TB_URL), (e) => e.bbUnavailable && /run cap of 2/.test(e.message));
  assert.equal(fetcher.available(), false);
});

test('BRO-6073: a fetch that hangs is abandoned at its deadline and its page closed', async () => {
  const { fetcher, st } = fakeBB({ fetchTimeoutMs: 30, read: () => new Promise(() => {}) });
  await assert.rejects(fetcher.fetch(TB_URL), /timed out after 30ms/);
  await new Promise((r) => setImmediate(r));
  assert.equal(st.closed, 1);
});

// BRO-6872: the lane's fetch has no WSJ subscriber login, so a short WSJ page is the teaser. It was scored as a 300-999
// char "partial copy" on the last attempt; it is now held unscored until an aggregator excerpt or score arrives.
test('a paywall teaser with no excerpt is held unscored, never scored as a partial copy, and never given up on (BRO-7159)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro6872-wsj-hold-'));
  try {
    let t = NIGHT_START; const scored = [];
    const sc = inl.createInlineScoring({
      show: { id: 'wsj-hold-2026', title: 'Hold' }, night: '2026-10-18', ledgerDir: dir, now: () => t, retryMs: [1000, 1000],
      fetchPage: async () => ({ content: 'x' }), extractArticle: () => 'The same WSJ teaser paragraph every time. '.repeat(16), // ~670 chars
      scoreText: async (text, ctx) => { scored.push(ctx.contentTier); return { score: 70 }; },
    });
    const cand = { url: 'https://www.wsj.com/arts-culture/theater/hold-broadway-review-abc123' };
    await assert.rejects(sc.fetchReview(cand), inl.LaneRetryError);
    t += 1000;
    // Same length twice: an open site would be scored as a partial copy here. The teaser is held instead, awaiting an
    // excerpt or rating. BRO-7159: the hold is not a retry budget; it never turns into a failure for good, so an
    // excerpt that lands an hour later still gets the review scored.
    for (let i = 0; i < 8; i++) {
      await assert.rejects(sc.fetchReview(cand), (e) => e instanceof inl.LaneAwaitingEvidenceError && e.awaiting && !e.permanent && /paywall teaser/.test(e.message));
      t += 2 * 60 * 1000;
    }
    assert.deepEqual(scored, [], 'the teaser never reaches the scorer');
    const recs = lf.readFailures(dir, 'wsj-hold-2026', '2026-10-18').failures;
    assert.equal(recs.length, 2, 'the hold is recorded once, not once per pass');
    assert.ok(recs.every((f) => !f.terminal && !/scoring it as a partial copy/.test(f.reason)));
    assert.match(recs[1].reason, /paywall teaser; awaiting an aggregator excerpt or rating/);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

test('a paywall teaser with an aggregator excerpt scores the excerpt, not the teaser text', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro6872-wsj-excerpt-'));
  try {
    let t = NIGHT_START;
    const sc = inl.createInlineScoring({
      show: { id: 'wsj-ex-2026', title: 'Excerpt' }, night: '2026-10-18', ledgerDir: dir, now: () => t, retryMs: [1000],
      fetchPage: async () => ({ content: 'x' }), extractArticle: () => 'The WSJ teaser paragraph again. '.repeat(20),
      scoreText: async () => ({ score: 70 }),
    });
    const cand = { url: 'https://www.wsj.com/arts-culture/theater/excerpt-broadway-review-def456',
      excerpts: { bwwExcerpt: 'The critic wrote that the revival is a sharp, funny and moving evening of theater.' } };
    await assert.rejects(sc.fetchReview(cand), inl.LaneRetryError);
    t += 1000;
    const got = await sc.fetchReview(cand);
    assert.equal(got.fullText, '', 'the teaser text is not kept for scoring');
    assert.equal(got.contentTier, 'excerpt');
    assert.ok(got.excerpts && got.excerpts.bwwExcerpt);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

test('a held paywall teaser takes an aggregator excerpt that arrives on a later pass', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro6872-wsj-late-'));
  try {
    let t = NIGHT_START;
    const sc = inl.createInlineScoring({
      show: { id: 'wsj-late-2026', title: 'Late' }, night: '2026-10-18', ledgerDir: dir, now: () => t, retryMs: [1000, 1000, 1000],
      fetchPage: async () => ({ content: 'x' }), extractArticle: () => 'The WSJ teaser paragraph once more. '.repeat(18),
      scoreText: async () => ({ score: 70 }),
    });
    const url = 'https://www.wsj.com/arts-culture/theater/late-broadway-review-jkl012';
    await assert.rejects(sc.fetchReview({ url }), inl.LaneRetryError);
    t += 1000;
    await assert.rejects(sc.fetchReview({ url }), inl.LaneAwaitingEvidenceError);
    t += 1000;
    const got = await sc.fetchReview({ url, excerpts: { dtliExcerpt: 'The critic called the production a confident, beautifully acted revival.' } });
    assert.equal(got.fullText, '');
    assert.equal(got.contentTier, 'excerpt');
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

// BRO-6872: the old path's rule for a hard-paywall page over the body gate. Real logged-in WSJ reviews run 1000-2499
// chars (27 of 40 complete ones in the corpus sit under the 2500 floor), so such a page is scored, never held; one
// that fails the completeness check is scored as a partial copy (lane-runner then queues it for re-collection).
test('a WSJ page over the body gate that fails the completeness check is scored as a partial copy, labelled as the old path labels it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro6872-wsj-trunc-'));
  try {
    const body = 'The critic weighs the revival, scene by scene, and finds it sharp. '.repeat(24); // ~1600 chars
    const mk = (source) => inl.createInlineScoring({
      show: { id: 'wsj-trunc-2026', title: 'Trunc' }, night: '2026-10-18', ledgerDir: dir, now: () => NIGHT_START,
      fetchPage: async () => ({ content: 'x', ...(source ? { source } : {}) }), extractArticle: () => body,
      scoreText: async () => ({ score: 70 }),
    });
    const url = 'https://www.wsj.com/arts-culture/theater/trunc-broadway-review-aaa111';
    const got = await mk('brightdata').fetchReview({ url, criticName: 'A Critic' });
    assert.equal(got.contentTier, 'truncated');
    assert.equal(got.sourceMethod, 'brightdata');
    assert.equal(got.fullText, body.trim(), 'the text is kept for scoring');
    assert.match(got.paywallTruncation.tierReason, /^Paywall truncation: .*wsj\.com \(source: brightdata\)$/);
    assert.equal(got.paywallTruncation.isFullReview, false);
    // The rebuild keeps the lane's row truncated: it carries what applyPaywallTierOverride keys on.
    const pc = require('../../scripts/lib/paywall-completeness.js');
    const row = { url, fullText: got.fullText, criticName: 'A Critic', sourceMethod: got.sourceMethod, ...got.paywallTruncation, firstSeenAt: new Date().toISOString() };
    assert.equal(pc.applyPaywallTierOverride(row, { contentTier: 'complete' }).contentTier, 'truncated');
    // A direct fetch is not scraped text: the old path leaves it complete, and so does the lane.
    const direct = await mk('direct').fetchReview({ url });
    assert.equal(direct.contentTier, undefined);
    assert.equal(direct.paywallTruncation, undefined);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

test('a soft-paywall page under its floor is a partial copy, as in the old path', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro6872-ft-'));
  try {
    const sc = inl.createInlineScoring({
      show: { id: 'ft-2026', title: 'Ft' }, night: '2026-10-18', ledgerDir: dir, now: () => NIGHT_START,
      fetchPage: async () => ({ content: 'x', source: 'scrapingbee' }), extractArticle: () => 'The critic finds the revival sharp and funny. '.repeat(30), // ~1400 chars
      scoreText: async () => ({ score: 70 }),
    });
    const got = await sc.fetchReview({ url: 'https://www.ft.com/content/abc-123' });
    assert.equal(got.contentTier, 'truncated');
    assert.match(got.paywallTruncation.tierReason, /^Paywall truncation: \d+ chars < 2000 min for ft\.com \(source: scrapingbee\)$/);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

test('a short WSJ review that ends in its info box passes the completeness check and stays complete', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro6872-wsj-short-'));
  try {
    const sc = inl.createInlineScoring({
      show: { id: 'wsj-short-2026', title: 'Short' }, night: '2026-10-18', ledgerDir: dir, now: () => NIGHT_START,
      fetchPage: async () => ({ content: 'x' }),
      extractArticle: () => 'The critic weighs the revival, scene by scene, and finds it sharp. '.repeat(24) + 'Running time: 1 hour 45 minutes, no intermission.',
      scoreText: async () => ({ score: 70 }),
    });
    const got = await sc.fetchReview({ url: 'https://www.wsj.com/arts-culture/theater/short-broadway-review-bbb222' });
    assert.equal(got.contentTier, undefined, 'no partial-copy tier: scored as complete');
    // Same text on an open site is untouched by the paywall rule.
    const open = inl.createInlineScoring({
      show: { id: 'wsj-short-2026', title: 'Short' }, night: '2026-10-18', ledgerDir: dir, now: () => NIGHT_START,
      fetchPage: async () => ({ content: 'x' }), extractArticle: () => 'The critic weighs the revival, scene by scene, and finds it sharp. '.repeat(24),
      scoreText: async () => ({ score: 70 }),
    });
    assert.equal((await open.fetchReview({ url: 'https://deadline.com/2026/10/short-review-123/' })).contentTier, undefined);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

// BRO-6872: shadow runs and replays draw from a separate Browserbase budget than the live night.
test('the live night tags sessions with the lane caller; a shadow run with the shadow caller, which has no allowance', async () => {
  const callers = [];
  const mk = (caller) => fakeBB({ ...(caller ? { caller } : {}), createSession: async (o) => { callers.push(o.caller); return { id: `s${callers.length}`, connectUrl: 'wss://x' }; } });
  await mk().fetcher.fetch(TB_URL);
  await mk(bbf.SHADOW_CALLER).fetcher.fetch(TB_URL);
  assert.deepEqual(callers, ['opening-night-lane', 'opening-night-lane-shadow']);
  const caps = require('../../scripts/lib/browserbase-caps.js');
  const now = new Date('2026-11-05T00:00:00Z');
  assert.ok(caps.callerAllowance(bbf.CALLER, { now, env: {} }) > 0, 'the live night keeps its allowance');
  // No allowance: the shadow caller cannot spend the live night's trailing-24h count, and stops at the account reserves.
  assert.equal(caps.callerAllowance(bbf.SHADOW_CALLER, { now, env: {} }), 0);
  // The shadow entry point is the one that passes it.
  const src = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '../../scripts/opening-night-lane-shadow.js'), 'utf8');
  assert.match(src, /createLaneFetch\(\{ env, caller: bbFetch\.SHADOW_CALLER \}\)/);
});

test('a truncated_text verdict on a paywall page under its floor is a teaser verdict too; on a full-length page it stands', () => {
  const url = 'https://www.wsj.com/arts-culture/theater/x-broadway-review-ccc333';
  assert.equal(inl.isTeaserNotAReview('truncated_text', url, 'a'.repeat(1500)), true);
  assert.equal(inl.isTeaserNotAReview('not_a_review', url, 'a'.repeat(1500)), true);
  assert.equal(inl.isTeaserNotAReview('truncated_text', url, 'a'.repeat(3000)), false);
  assert.equal(inl.isTeaserNotAReview('wrong_show', url, 'a'.repeat(1500)), false);
});

// Shadow runs stop at the reserves only while they are not an exempt caller; pin that the lane workflow is not one.
test('the lane workflow that runs shadow replays is not an exempt Browserbase caller', () => {
  const caps = require('../../scripts/lib/brightdata-caps.js');
  const wf = fs.readFileSync(new URL('../../.github/workflows/opening-night-lane-live.yml', import.meta.url), 'utf8');
  const name = wf.match(/^name:\s*(.+)$/m)[1].trim();
  assert.equal(caps.isExemptCaller('opening-night-lane-shadow.js', [], name, null), false, `workflow "${name}" would exempt shadow runs from the reserves`);
  assert.doesNotMatch(wf, /BD_OPENING_NIGHT/, 'the lane workflow must not set BD_OPENING_NIGHT (it exempts shadow runs from the reserves)');
});

// BRO-6872: the lane never read a printed star rating, so every lane score was unanchored llm-v6 while the site's own
// rows were anchored-v6 (NYSR "3/5 stars": lane 71, site 63; One Minute Critic "5/5": lane 80, site 95).
const { detectBandFromReviewFile } = require('../../scripts/lib/star-reliability.js');

test('realFetchPorts reads the printed rating with the regular pipeline extractor, and drops a rating-less outlet\'s widget', () => {
  const ports = inl.realFetchPorts({ fetchPage: async () => ({ content: '' }) });
  const nysr = '<html><body><p class="text-xl">\u2605\u2605\u2605\u2606\u2606 A sturdy revival.</p></body></html>';
  const got = ports.extractRating(nysr, 'A sturdy revival.', { url: 'https://nystagereview.com/2026/10/29/a-few-good-men-built-to-last/', showTitle: 'A Few Good Men' });
  assert.equal(got.originalScore, '3/5 stars');
  assert.equal(got.source, 'unicode-stars');
  const ratingless = '<html><head><script type="application/ld+json">{"@type":"Review","reviewRating":{"ratingValue":4,"bestRating":5}}</script></head><body>text</body></html>';
  assert.equal(ports.extractRating(ratingless, 'text', { url: 'https://www.londontheatre.co.uk/reviews/x-review', outletId: 'london-theatre' }), null);
  assert.equal(ports.extractRating('<html></html>', '', { url: 'not a url' }), null, 'no outlet, no rating');
});

test('ratingFields writes the fields detectBandFromReviewFile anchors on, the same ones the regular pipeline writes', () => {
  const f = inl.ratingFields({ originalScore: '5/5', normalizedScore: 100, source: 'omc-alt-text' });
  assert.deepEqual(f, { originalScore: '5/5', originalScoreNormalized: 100, originalScoreSource: 'omc-alt-text', scoreSource: 'omc-alt-text' });
  const d = detectBandFromReviewFile({ outletId: 'one-minute-critic', ...f });
  assert.deepEqual([d.band.floor, d.band.ceiling, d.highReliability], [91, 100, true]);
  const post = detectBandFromReviewFile({ outletId: 'nypost', ...inl.ratingFields({ originalScore: '2/4 stars', normalizedScore: 50, source: 'css-stars' }) });
  assert.deepEqual([post.band.floor, post.band.ceiling, post.highReliability], [51, 70, true]);
  assert.equal(inl.ratingFields(null), null);
  assert.equal(inl.ratingFields({ originalScore: '', source: 'x' }), null);
});

test('the scoring file carries the page rating, so the ensemble runs anchored; the row gets the rating and the method label', async () => {
  const files = [];
  const scorer = { scoreReviewFile: async (f) => { files.push(f); const d = detectBandFromReviewFile(f);
    return { success: true, ensembleResult: {}, scoredFile: { assignedScore: 63, scoreSource: d && d.highReliability ? 'anchored-v6' : 'llm-v6', scoreProvenance: 'page-parsed', llmScore: { score: 63 } } }; } };
  const s = sandbox({ scorer: inl.ensembleScoreText(scorer), extractRating: () => ({ originalScore: '3/5 stars', normalizedScore: 60, source: 'unicode-stars' }) });
  try {
    const root = path.join(s.dir, 'review-texts');
    const run = await s.run({ reviewTextsDir: root });
    assert.equal(run.errors.length, 0);
    assert.ok(files.length > 0, 'the ensemble was called');
    for (const f of files) {
      assert.equal(f.originalScore, '3/5 stars');
      assert.equal(f.scoreSource, 'unicode-stars', 'the extractor source, which isHighReliabilityStar reads');
      const d = detectBandFromReviewFile(f);
      assert.deepEqual([d.band.floor, d.band.ceiling], [51, 70]);
    }
    const showDir = path.join(root, s.fixture.show.id);
    let sawFallback = false;
    for (const file of fs.readdirSync(showDir)) {
      const row = JSON.parse(fs.readFileSync(path.join(showDir, file), 'utf8'));
      if (row.scoreSource === 'lane-aggregator-thumb' || row.scoreSource === 'lane-aggregator-stars') {
        assert.equal(row.originalScore, undefined, 'an aggregator fallback row never scored from the page carries no page rating');
        sawFallback = true; continue;
      }
      assert.equal(row.originalScore, '3/5 stars', 'the row keeps the rating, as the regular pipeline file does');
      assert.equal(row.originalScoreSource, 'unicode-stars');
      assert.equal(row.scoreSource, 'anchored-v6', 'the scorer method label replaces the extractor source, as in production');
      assert.equal(row.scoreProvenance, 'page-parsed');
    }
    assert.ok(sawFallback, 'the fixture has a paywalled row scored from aggregator stars');
  } finally { s.cleanup(); }
});

test('a page with no rating scores unanchored exactly as before', async () => {
  const files = [];
  const scorer = { scoreReviewFile: async (f) => { files.push(f); return { success: true, ensembleResult: {}, scoredFile: { assignedScore: 60, scoreSource: 'llm-v6' } }; } };
  const s = sandbox({ scorer: inl.ensembleScoreText(scorer) });
  try {
    await s.run();
    assert.ok(files.length > 0);
    for (const f of files) { assert.equal(f.originalScore, undefined); assert.equal(detectBandFromReviewFile(f), null); }
  } finally { s.cleanup(); }
});
