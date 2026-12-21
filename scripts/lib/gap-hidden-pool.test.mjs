// BRO-9536: hidden rows (explainExclusion noTextOrScoreSignal / unverifiableWebSearchRow) are
// open gaps in the nightly candidate pool (BRO-9329 routing), and get a strategy when a route
// exists. Phantoms (dead url, no archive; fabricated; flagged wrong) stay closed.
// Real-data census 2026-12-17: 904 hidden rows; 677 open (all in the pool), 211 with a strategy
// tonight (REFETCH_FREE 64, ARCHIVE 23, URL_FIND 114, PAID_FETCH 10); 227 closed.
import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./shows-json-fixture.js');
process.on('exit', useShowsFixture([])); // never the live shows.json
const { classifyTextGap } = require('./text-gap-classify.js');
const { selectStrategy } = require('./gap-strategy-table.js');

const NOW = Date.parse('2026-12-17T00:00:00Z');
const stub = (over = {}) => ({
  showId: 'x-2026', outletId: 'example', criticName: 'A Critic', url: 'https://example.com/review',
  fullText: '', contentTier: 'stub', textFetchedAt: null, ...over,
});
const legacy = (over = {}) => stub({ source: 'web-search', contentTier: 'excerpt', bwwExcerpt: 'A fine evening.', ...over });
const classify = (r) => classifyTextGap(r, null, { nowMs: NOW });
const route = (g, hasUrl) => selectStrategy({ gapClass: g.gapClass, hasUrl, hasAdapter: false, recency: g.recency, showAgeDays: 400 });

test('noTextOrScoreSignal with a url is an open gap that gets a route', () => {
  const g = classify(stub());
  assert.equal(g.exclusionRule, 'noTextOrScoreSignal');
  assert.equal(g.open, true);
  assert.ok(route(g, true).strategy, `no route for ${g.gapClass}`);
});

test('unverifiableWebSearchRow with a url is an open gap that gets a route', () => {
  const g = classify(legacy());
  assert.equal(g.exclusionRule, 'unverifiableWebSearchRow');
  assert.equal(g.open, true);
  assert.ok(route(g, true).strategy, `no route for ${g.gapClass}`);
});

test('hidden row with no url is still open and URL_FIND can look for it', () => {
  for (const r of [stub({ url: null }), legacy({ url: null })]) {
    const g = classify(r);
    assert.equal(g.open, true);
    assert.equal(route(g, false).strategy, 'URL_FIND');
  }
});

test('phantoms stay closed: fabricated entries and flagged wrong-show/production rows', () => {
  assert.equal(classify(legacy({ fabricatedEntry: true })).open, true); // url hunt, not closed
  assert.equal(classify(stub({ wrongShow: true })).open, false);
  assert.equal(classify(stub({ wrongProduction: true })).open, false);
});

// ---- not_a_review verdicts given to a never-fetched excerpt (peewee-herman / philanthropist NYT rows) ----
const EPV = require('./error-page-verdict.js');
const excerptRow = (over = {}) => ({
  showId: 'sample-show-2026', outletId: 'example', criticName: 'A Critic', url: 'https://news.example.com/2010/11/12/theater/reviews/synthetic-show.html',
  source: 'web-search', fullText: 'The lead performer keeps a childlike quality, though the staging feels thin.',
  contentTier: 'truncated', rejectionReason: 'not_a_review', rejectedAt: '2026-02-22T05:06:33Z', rejectedBy: 'ensemble-scoreability-check',
  rejectionReasoning: 'claude: a fragment', ...over,
});

test('not_a_review on a never-fetched excerpt keeps the row open (it judged the fragment)', () => {
  const g = classify(excerptRow());
  assert.equal(g.open, true);
  assert.notEqual(g.gapClass, 'EXCLUDED');
});

test('not_a_review on fetched text, human-owned rows, and long text stay closed', () => {
  assert.equal(classify(excerptRow({ textFetchedAt: '2026-03-01T00:00:00Z' })).open, false);
  assert.equal(classify(excerptRow({ _locked: true })).open, false);
  assert.equal(classify(excerptRow({ rejectedBy: 'manual-review' })).open, false);
  assert.equal(classify(excerptRow({ rejectedBy: ['human'] })).open, false);
  assert.equal(classify(excerptRow({ rejectedBy: null })).open, false); // legacy/hand verdict: no positive provenance
  assert.equal(classify(excerptRow({ rejectedBy: 'blocked-url-heuristic-check' })).open, false);
  assert.equal(classify(excerptRow({ wrongFullText: true })).open, false); // routing agrees with what accept can clear
  assert.equal(classify(excerptRow({ fetchMethod: 'scrapingbee' })).open, false);
  assert.equal(classify(excerptRow({ fullText: 'x '.repeat(400) })).open, false);
});

test('accepting real text voids the excerpt verdict with a breadcrumb (never deleted)', () => {
  const d = excerptRow();
  const kinds = EPV.voidErrorPageVerdicts(d, { at: '2026-12-17T00:00:00Z', why: 'test' });
  assert.deepEqual(kinds, ['rejection']);
  assert.equal(d.rejectionReason, null);
  assert.equal(d.errorPageVerdictVoid.prior.rejectionReason, 'not_a_review');
  assert.deepEqual(EPV.voidErrorPageVerdicts(excerptRow({ textFetchedAt: '2026-03-01T00:00:00Z' })), []);
});

test('acceptRecoveredText accepts real text over a never-fetched excerpt verdict', () => {
  const { acceptRecoveredText } = require('./gap-acceptance.js');
  const body = 'Sample Show is a musical whose staging is lively and the cast commands the stage with a confident, funny, and generous turn. '.repeat(20);
  const ok = acceptRecoveredText(excerptRow(), { rawText: body }, { showId: 'sample-show-2026' });
  assert.equal(ok.accept, true, JSON.stringify(ok));
});
