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
const pass = (hoursAgo, methods, methodErrors = {}) => ({
  strategy: 'URL_FIND', outcome: 'no_evidence', reason: 'url_not_found', ts: new Date(NOW - hoursAgo * 3600e3).toISOString(), runId: `r${hoursAgo}`,
  detail: { policy: UF.URL_FIND_POLICY, refusalPolicy: UF.REFUSAL_POLICY, serpPolicy: UF.SERP_POLICY, methods, methodErrors },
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

test('Common Crawl has no lane: pending is never its answer', () => {
  assert.equal(RE.archiveAnswered('COMMON_CRAWL', 'pending_index', null), false);
  assert.equal(RE.archiveAnswered('WAYBACK_CDX', 'pending_index', null), true);
  assert.equal(RE.archiveAnswered('WAYBACK_CDX', 'error', null), false);
});
