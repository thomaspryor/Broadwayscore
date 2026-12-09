// BRO-8949: sites the Internet Archive refuses (Wayback prefix scans for nytimes/guardian/dailymail; every capture lookup
// for guardian/nbcnewyork/womanaroundtown) kept ~650 open reviews retried forever: a refusal was never an answer and
// never counted toward 'unavailable'. Now each refused night counts, under the SAME bar as a long-failing index
// (>= 4 nights over >= 14 days, never answered). A refusal is never read as an answer.
// Run: node --test scripts/lib/gap-archive-refused-unavailable.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const RE = require('./gap-route-exhaustion.js');
const UF = require('./gap-url-find.js');
const H = require('./url-find-method-health.js');

const DAY = 864e5;
const NOW = Date.parse('2026-12-08T12:00:00Z');
const ts = (d) => new Date(NOW - d * DAY).toISOString();
const methods = (wb) => ({ AGG_LINK: 'no_candidates', OUTLET_SITEMAP: 'not_applicable', WAYBACK_CDX: wb, COMMON_CRAWL: 'no_candidates', SERP: 'no_candidates', SLUG_GUESS: 'not_applicable' });
const uf = (d, wb) => ({ strategy: 'URL_FIND', outcome: 'no_evidence', reason: 'url_not_found', ts: ts(d), runId: `r${d}`,
  detail: { policy: UF.URL_FIND_POLICY, refusalPolicy: UF.REFUSAL_POLICY, serpPolicy: UF.SERP_POLICY, methods: methods(wb) } });
const arch = (d, reason, outcome = 'non_evidence') => ({ strategy: 'ARCHIVE', outcome, reason, ts: ts(d), runId: `r${d}`, url: 'https://www.theguardian.com/stage/x' });

test('prefix_refused is never an answer', () => {
  assert.equal(UF.PREFIX_REFUSED, 'prefix_refused');
  assert.equal(UF.methodAnswered('prefix_refused'), false);
  assert.equal(RE.archivesAnswered(methods('prefix_refused')), false);
});

test('URL_FIND: Wayback prefix refused on 4 nights over 15 days -> unavailable, the review can exhaust', () => {
  const rows = [uf(15, 'prefix_refused'), uf(10, 'prefix_refused'), uf(5, 'prefix_refused'), uf(0, 'prefix_refused')];
  const ex = RE.routeExhaustion(rows, 'URL_FIND');
  assert.deepEqual(ex.unavailable, ['WAYBACK_CDX']);
  assert.equal(ex.exhausted, true);
  assert.ok(ex.evidence.some((e) => /WAYBACK_CDX: unavailable/.test(e)));
});

test('URL_FIND: prefix refused on too few nights or too short a span stays open', () => {
  assert.equal(RE.routeExhaustion([uf(10, 'prefix_refused'), uf(5, 'prefix_refused'), uf(0, 'prefix_refused')], 'URL_FIND').exhausted, false);
  assert.equal(RE.routeExhaustion([uf(9, 'prefix_refused'), uf(6, 'prefix_refused'), uf(3, 'prefix_refused'), uf(0, 'prefix_refused')], 'URL_FIND').exhausted, false);
});

test('URL_FIND: pending_index (lane still working) never counts as a refusal', () => {
  const rows = [uf(15, 'pending_index'), uf(10, 'pending_index'), uf(5, 'pending_index'), uf(0, 'pending_index')];
  const ex = RE.routeExhaustion(rows, 'URL_FIND');
  // BRO-9097: a queued Wayback query is Wayback's answer (so these passes are clean), never "unavailable"
  assert.deepEqual(ex.unavailable || [], []);
  assert.equal(ex.exhausted, true);
});

test('a host refusing prefix scans is not a failing method in health', () => {
  const rows = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6].map((d) => uf(d, 'prefix_refused'));
  const out = H.urlFindMethodErrorRates(rows, { nowMs: NOW, minRuns: 1 });
  const list = Array.isArray(out) ? out : (out && (out.methods || out.failing || Object.values(out))) || [];
  assert.ok(!JSON.stringify(list).includes('WAYBACK_CDX'), JSON.stringify(out));
});

test('ARCHIVE: capture lookup refused on 4 nights over 15 days -> exhausted with honest evidence', () => {
  const rows = [15, 10, 5, 0].map((d) => arch(d, 'archive_unavailable: archive_auth_required: Internet Archive CDX needs authorization'));
  const ex = RE.routeExhaustion(rows, 'ARCHIVE');
  assert.equal(ex.exhausted, true);
  assert.match(ex.evidence[0], /refused this url's capture lookup on 4 nights/);
  const plain = [16, 11, 6, 1].map((d) => arch(d, 'archive_unavailable: CDX HTTP 403'));
  assert.equal(RE.routeExhaustion(plain, 'ARCHIVE').exhausted, true);
  // historic: permanent; recent: re-checked later
  assert.equal(RE.exhaustionGate(rows, 'ARCHIVE', { recency: 'historic', nowMs: NOW }).ok, false);
});

test('ARCHIVE: throttling, outages, short spans and any answer keep the route open', () => {
  assert.equal(RE.routeExhaustion([15, 10, 5, 0].map((d) => arch(d, 'archive_unavailable: CDX HTTP 429')), 'ARCHIVE').exhausted, false);
  assert.equal(RE.routeExhaustion([15, 10, 5, 0].map((d) => arch(d, 'archive_unavailable: fetch failed')), 'ARCHIVE').exhausted, false);
  assert.equal(RE.routeExhaustion([9, 6, 3, 0].map((d) => arch(d, 'archive_unavailable: CDX HTTP 403')), 'ARCHIVE').exhausted, false);
  // one answered try on this url (a copy the gate refused) -> not "never answered"; one clean try < K
  const mixed = [...[15, 10, 5].map((d) => arch(d, 'archive_unavailable: CDX HTTP 403')), arch(0, 'not_longer', 'rejected')];
  assert.equal(RE.routeExhaustion(mixed, 'ARCHIVE').exhausted, false);
});

test('ARCHIVE: refusals mixed with fetch errors still need 4 refused nights over 14 days', () => {
  const few = [arch(15, 'archive_unavailable: CDX HTTP 403'), arch(10, 'fetch_error', 'no_evidence'), arch(5, 'archive_unavailable: fetch failed'), arch(0, 'archive_unavailable: CDX HTTP 403')];
  assert.equal(RE.routeExhaustion(few, 'ARCHIVE').exhausted, false);
  const enough = [15, 11, 7, 0].map((d) => arch(d, 'archive_unavailable: CDX HTTP 403')).concat([arch(3, 'fetch_error', 'no_evidence')]);
  assert.equal(RE.routeExhaustion(enough, 'ARCHIVE').exhausted, true);
});

test('ARCHIVE: refusals on an older url do not count after the review url changes', () => {
  const rows = [15, 10, 5, 0].map((d) => arch(d, 'archive_unavailable: CDX HTTP 403'));
  assert.equal(RE.routeExhaustion(rows, 'ARCHIVE', { reviewUrl: 'https://www.theguardian.com/stage/a-different-review' }).exhausted, false);
});
