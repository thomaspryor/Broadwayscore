// BRO-9097 class guard: a Wayback prefix query QUEUED for the slow lane counts as Wayback's answer, end to end.
// Before: pass 1 left WAYBACK_CDX 'pending_index'; urlFindEligibility then held the review for the lane
// (~13 days at ~43 calls/h) and the pass never counted clean, so K=2 could not be reached and ~800 historic
// reviews could not close. Red on main before BRO-9097 (both sequence tests), green after.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const RE = require('./gap-route-exhaustion.js');
const UF = require('./gap-url-find.js');

const NOW = Date.parse('2026-12-09T18:00:00Z');
const answered = { AGG_LINK: 'no_candidates', OUTLET_SITEMAP: 'not_applicable', WAYBACK_CDX: 'no_candidates', COMMON_CRAWL: 'no_candidates', SERP: 'no_candidates', SLUG_GUESS: 'not_applicable' };
const pass = (hoursAgo, methods, methodErrors = {}, waybackQueue = methods.WAYBACK_CDX === 'pending_index' ? { queued: 2, parked: 0, refused: 0, overCap: 0 } : undefined) => ({
  strategy: 'URL_FIND', outcome: 'no_evidence', reason: 'url_not_found', ts: new Date(NOW - hoursAgo * 3600e3).toISOString(), runId: `r${hoursAgo}`,
  detail: { policy: UF.URL_FIND_POLICY, refusalPolicy: UF.REFUSAL_POLICY, serpPolicy: UF.SERP_POLICY, methods, methodErrors, ...(waybackQueue ? { waybackQueue } : {}) },
});
const queued = { ...answered, WAYBACK_CDX: 'pending_index' };

test('a pass whose only open method is a queued Wayback query is clean and does not hold the next pass', () => {
  const p1 = pass(2, queued);
  assert.equal(RE.cleanAttempt(p1).clean, true);
  const e = UF.urlFindEligibility([p1], { nowMs: NOW, cooldownH: 0, waybackLaneWaiting: true });
  assert.equal(e.ok, true, `second pass must run, got ${e.reason}`);
});

test('two clean passes with Wayback queued exhaust URL_FIND (K=2)', () => {
  const ex = RE.routeExhaustion([pass(30, queued), pass(2, queued)], 'URL_FIND');
  assert.equal(ex.clean, 2);
  assert.deepEqual(ex.unanswered || [], []);
  assert.equal(ex.exhausted, true);
});

test('a Wayback query that FAILED (partial error) is not an answer: the pass is not clean and the lane hold stays', () => {
  const err = { WAYBACK_CDX: 'WAYBACK_CDX partial: 1/2 queries failed' };
  const p1 = pass(2, queued, err);
  assert.equal(RE.cleanAttempt(p1).clean, false);
  assert.equal(RE.routeExhaustion([pass(30, queued, err), p1], 'URL_FIND').exhausted, false);
});

test('a queued Wayback pass that is not clean otherwise (no free method looked) keeps the lane hold', () => {
  const p1 = pass(2, { ...queued, AGG_LINK: 'not_applicable', COMMON_CRAWL: 'not_applicable' });
  assert.equal(RE.cleanAttempt(p1).clean, false);
  const e = UF.urlFindEligibility([p1], { nowMs: NOW, cooldownH: 0, waybackLaneWaiting: true });
  assert.equal(e.reason, 'url_find_waiting_wayback_lane');
});

test('only an all-queued Wayback pass counts: parked, over-cap, refused and un-itemized (older) rows never do', () => {
  const all = { queued: 2, parked: 0, refused: 0, overCap: 0 };
  assert.equal(RE.archiveAnswered('WAYBACK_CDX', 'pending_index', null, all), true);
  for (const [why, wq] of [['parked after failing', { ...all, parked: 1 }], ['over the per-review cap, never searched', { ...all, overCap: 3 }],
    ['host refuses prefix scans', { ...all, refused: 1 }], ['nothing queued', { ...all, queued: 0, parked: 2 }], ['older row, no breakdown', null]]) {
    assert.equal(RE.archiveAnswered('WAYBACK_CDX', 'pending_index', null, wq), false, why);
    const ex = RE.routeExhaustion([pass(30, queued, {}, wq), pass(2, queued, {}, wq)], 'URL_FIND');
    assert.equal(ex.exhausted, false, `two passes ${why} must not exhaust`);
  }
  assert.equal(RE.archiveAnswered('COMMON_CRAWL', 'pending_index', null, all), false, 'Common Crawl has no lane');
  assert.equal(RE.archiveAnswered('WAYBACK_CDX', 'error', null, all), false);
});

test('the closing evidence says Wayback was queued, not answered', () => {
  const ex = RE.routeExhaustion([pass(30, queued), pass(2, queued)], 'URL_FIND');
  assert.ok(ex.evidence.some((e) => /Wayback queued for the slow lane, not yet answered/.test(e)), ex.evidence.join(' | '));
});

// Drive the REAL urlFind (production entry): the Wayback breakdown reaches the result the driver writes as detail.waybackQueue.
test('urlFind carries the Wayback pending breakdown into its result', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const GS = require('./gap-strategies.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uf-wq-'));
  fs.mkdirSync(path.join(tmp, 'julie-west-end-2018'));
  const fp = path.join(tmp, 'julie-west-end-2018', 'telegraph--x.json');
  fs.writeFileSync(fp, JSON.stringify({ showId: 'julie-west-end-2018', outletId: 'telegraph', criticName: 'X Y', url: null, fullText: 'short' }));
  const root = path.join(tmp, 'root'); // self-contained: a worktree / CI checkout has no data/shows.json
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'shows.json'), JSON.stringify([{ id: 'julie-west-end-2018', title: 'Julie' }]));
  fs.writeFileSync(path.join(root, 'data', 'outlet-registry.json'), JSON.stringify({ outlets: { telegraph: { name: 'The Telegraph', domains: ['telegraph.co.uk'] } } }));
  const origRun = UF.runMethod;
  const parts = { queued: 3, parked: 0, refused: 0, overCap: 0 };
  UF.runMethod = async (m) => (m === 'WAYBACK_CDX' ? { candidates: [], tried: [], error: null, pending: 'prefix_queued', pendingParts: parts } : { candidates: [], tried: [], error: null });
  try {
    const r = await GS.urlFind({ filePath: fp, showId: 'julie-west-end-2018' }, { dir: tmp, rootDir: root, methods: ['WAYBACK_CDX'], freeOnly: true }, { indexBreaker: {}, gate: async () => ({ ok: false }) });
    assert.equal(r.methods.WAYBACK_CDX, 'pending_index');
    assert.deepEqual(r.waybackQueue, parts);
  } finally { UF.runMethod = origRun; fs.rmSync(tmp, { recursive: true, force: true }); }
});
