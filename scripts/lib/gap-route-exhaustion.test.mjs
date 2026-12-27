// BRO-8736: a recovery route gives up after K clean, empty attempts, so the
// review-text backlog can reach its unrecoverable core instead of cycling forever.
// Run: node --test scripts/lib/gap-route-exhaustion.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const RE = require('./gap-route-exhaustion.js');
const UF = require('./gap-url-find.js');
const { openDisposition, PERMANENT_SKIPS } = require('./gap-open-disposition.js');
const GT = require('./gap-terminal.js');
const N = require('./gap-recovery-nightly.js');

const DAY = 864e5;
const NOW = Date.parse('2026-12-03T12:00:00Z');
const ts = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();

// A URL_FIND pass where the paid search and every free index answered and found nothing.
const allAnswered = { AGG_LINK: 'no_candidates', OUTLET_SITEMAP: 'not_applicable', WAYBACK_CDX: 'no_candidates', COMMON_CRAWL: 'no_candidates', SERP: 'no_candidates', SLUG_GUESS: 'not_applicable' };
const uf = (daysAgo, methods = allAnswered, over = {}) => ({
  strategy: 'URL_FIND', outcome: 'no_evidence', reason: 'url_not_found', ts: ts(daysAgo), runId: `r${daysAgo}`,
  detail: { policy: UF.URL_FIND_POLICY, refusalPolicy: UF.REFUSAL_POLICY, serpPolicy: UF.SERP_POLICY, methods }, ...over,
});
// BRO-8949: the strict same-pass rule alone (its sub-rule tests); the owner-rule tally is tested separately below.
const strictEx = (rows, strategy, o = {}) => RE.routeExhaustion(rows, strategy, { ...o, tally: false });
const fetchRow = (strategy, outcome, reason, daysAgo, url = 'https://x.com/r') => ({ strategy, outcome, reason, ts: ts(daysAgo), url, runId: `r${daysAgo}` });

test('URL_FIND: exhausted after 2 clean passes, not after 1 (owner decision 2026-12-08, BRO-8949)', () => {
  assert.equal(RE.ROUTE_EXHAUSTION.URL_FIND.k, 2);
  assert.equal(RE.routeExhaustion([uf(5)], 'URL_FIND').exhausted, false);
  const ex = RE.routeExhaustion([uf(5), uf(1)], 'URL_FIND');
  assert.equal(ex.exhausted, true);
  assert.equal(ex.clean, 2);
  assert.equal(ex.evidence.length, 2);
});

test('URL_FIND: a pass whose paid search was skipped or errored never counts', () => {
  const skipped = { ...allAnswered, SERP: 'skipped_paid' };
  const errored = { ...allAnswered, SERP: 'error' };
  assert.equal(RE.routeExhaustion([uf(9, skipped), uf(5, errored), uf(3, skipped), uf(1)], 'URL_FIND').exhausted, false);
});

test('URL_FIND: a pass where no free method answered never counts', () => {
  const onlySerp = { AGG_LINK: 'error', OUTLET_SITEMAP: 'not_applicable', WAYBACK_CDX: 'error', COMMON_CRAWL: 'error', SERP: 'no_candidates', SLUG_GUESS: 'not_applicable' };
  assert.equal(RE.cleanAttempt(uf(1, onlySerp)).clean, false);
});

test('URL_FIND: an index that was down on every pass keeps the route open (replay: every later find came that way)', () => {
  const cdxDown = { ...allAnswered, WAYBACK_CDX: 'error' };
  const ex = strictEx([uf(9, cdxDown), uf(5, cdxDown), uf(1, cdxDown)], 'URL_FIND');
  assert.equal(ex.exhausted, false);
  assert.deepEqual(ex.unanswered, ['WAYBACK_CDX']);
  // BRO-8862: answered once is NOT enough any more: a pass whose archive errored is not clean, so 1 clean < K=2
  assert.equal(strictEx([uf(9, cdxDown), uf(5), uf(1, cdxDown)], 'URL_FIND').exhausted, false);
  assert.equal(strictEx([uf(9), uf(5), uf(1)], 'URL_FIND').exhausted, true);
});

test('URL_FIND: an archive index that failed on 4+ nights over 14+ days is unavailable, not unanswered (2026-12-03 IA refusals/outages)', () => {
  const cdxDown = { ...allAnswered, WAYBACK_CDX: 'error' };
  const cdxAuth = { ...allAnswered, WAYBACK_CDX: 'archive_auth_required' };
  // 4 nights spread over 15 days: unavailable, the route is spent, evidence says so
  const long = strictEx([uf(16, cdxDown), uf(13, cdxDown), uf(6, cdxDown), uf(1, cdxDown)], 'URL_FIND');
  assert.equal(long.exhausted, true);
  assert.deepEqual(long.unavailable, ['WAYBACK_CDX']);
  assert.deepEqual(long.unanswered, []);
  assert.ok(long.evidence.some((e) => /WAYBACK_CDX: unavailable, its lookup failed on 4 nights/.test(e)));
  // 4 nights inside one outage (<14 days apart): still open (every later find came after an outage)
  const short = strictEx([uf(9, cdxDown), uf(7, cdxDown), uf(4, cdxDown), uf(1, cdxDown)], 'URL_FIND');
  assert.equal(short.exhausted, false);
  assert.deepEqual(short.unanswered, ['WAYBACK_CDX']);
  // 3 nights over 20 days: too few nights
  assert.equal(strictEx([uf(20, cdxDown), uf(10, cdxDown), uf(1, cdxDown)], 'URL_FIND').exhausted, false);
  // two passes on the same night count once
  assert.equal(strictEx([uf(16, cdxDown), uf(15.9, cdxDown), uf(15.8, cdxDown), uf(1, cdxDown)], 'URL_FIND').exhausted, false);
  // only archive indexes: a paid search or the outlet's own sitemap never becomes "unavailable"
  const serpDown = { ...allAnswered, OUTLET_SITEMAP: 'error' };
  const s = strictEx([uf(16, serpDown), uf(11, serpDown), uf(6, serpDown), uf(1, serpDown)], 'URL_FIND');
  assert.equal(s.exhausted, false);
  assert.deepEqual(s.unanswered, ['OUTLET_SITEMAP']);
  // our time budget and a mostly-answered partial never count; breaker skips alone (no lookup ever sent) do not either
  const withErr = (d, msg) => { const r = uf(d, cdxDown); r.detail.methodErrors = { WAYBACK_CDX: msg }; return r; };
  for (const msg of ['index_down_this_run', 'method_time_budget', 'WAYBACK_CDX partial: 1/2 queries failed']) {
    assert.equal(strictEx([withErr(16, msg), withErr(11, msg), withErr(6, msg), withErr(1, msg)], 'URL_FIND').exhausted, false, msg);
  }
  // v3 (2026-12-04 sweep): index-down (breaker-skip) nights count once this review was itself refused on 2 nights
  const SKIP = 'index_down_this_run';
  const downNights = [withErr(16, 'WAYBACK_CDX down: HTTP 503'), withErr(11, SKIP), withErr(6, SKIP), withErr(1, 'WAYBACK_CDX down: HTTP 504')];
  const dn = strictEx(downNights, 'URL_FIND');
  assert.equal(dn.exhausted, true);
  assert.deepEqual(dn.unavailable, ['WAYBACK_CDX']);
  assert.ok(dn.evidence.some((e) => /refused on 2, archive down on the rest/.test(e)));
  // one own refusal (first or last, or a publisher auth refusal) is not enough
  assert.equal(strictEx([withErr(16, 'WAYBACK_CDX down: HTTP 503'), withErr(11, SKIP), withErr(6, SKIP), withErr(1, SKIP)], 'URL_FIND').exhausted, false);
  assert.equal(strictEx([withErr(16, SKIP), withErr(11, SKIP), withErr(6, SKIP), withErr(1, 'WAYBACK_CDX down: HTTP 503')], 'URL_FIND').exhausted, false);
  const authRow = uf(16, cdxAuth);
  assert.equal(strictEx([authRow, withErr(11, SKIP), withErr(6, SKIP), withErr(1, SKIP)], 'URL_FIND').exhausted, false);
  // two refusals on the SAME night count once
  assert.equal(strictEx([withErr(16, 'WAYBACK_CDX down: HTTP 503'), withErr(15.9, 'WAYBACK_CDX down: HTTP 503'), withErr(6, SKIP), withErr(1, SKIP)], 'URL_FIND').exhausted, false);
  // refusals before a gain do not unlock later down nights
  const gain0 = { strategy: 'URL_FIND', outcome: 'recovered', reason: 'landed_on_origin_main', ts: ts(17), runId: 'g0' };
  assert.equal(strictEx([withErr(30, 'WAYBACK_CDX down: HTTP 503'), withErr(25, 'WAYBACK_CDX down: HTTP 503'), gain0, withErr(16, SKIP), withErr(11, SKIP), withErr(6, SKIP), withErr(1, SKIP)], 'URL_FIND').exhausted, false);
  // Common Crawl follows the same rule
  const ccErr = (d, msg) => { const r = uf(d, { ...allAnswered, COMMON_CRAWL: 'error' }); r.detail.methodErrors = { COMMON_CRAWL: msg }; return r; };
  const cc = strictEx([ccErr(16, 'COMMON_CRAWL down: HTTP 504'), ccErr(11, SKIP), ccErr(6, '[index_down_this_run] COMMON_CRAWL down: HTTP 504'), ccErr(1, SKIP)], 'URL_FIND');
  assert.deepEqual(cc.unavailable, ['COMMON_CRAWL']);
  // ...but time-budget / partial nights still do not, and a down night inside 14 days still does not
  assert.equal(strictEx([withErr(16, 'WAYBACK_CDX down: HTTP 503'), withErr(11, 'method_time_budget'), withErr(6, 'index_down_this_run'), withErr(1, 'index_down_this_run')], 'URL_FIND').exhausted, false);
  assert.equal(strictEx([withErr(9, 'WAYBACK_CDX down: HTTP 503'), withErr(7, 'index_down_this_run'), withErr(4, 'index_down_this_run'), withErr(1, 'index_down_this_run')], 'URL_FIND').exhausted, false);
  // an answer on any pass still wins over down nights
  assert.deepEqual(strictEx([...downNights.slice(0, 2), uf(8, { ...allAnswered, SERP: 'skipped_paid' }), ...downNights.slice(2)], 'URL_FIND').unavailable, []);
  // the failure that opened the breaker, a failed probe, an HTTP 503 and a mostly-failed partial are real failures
  const real = [withErr(16, '[index_down_this_run] WAYBACK_CDX down: HTTP 503'), withErr(11, 'WAYBACK_CDX down: HTTP 503'), withErr(6, 'WAYBACK_CDX partial: 5/6 queries failed'), withErr(1, '[index_down_this_run] WAYBACK_CDX down: HTTP 504')];
  assert.equal(strictEx(real, 'URL_FIND').exhausted, true);
  // a method that answered on a pass that was not clean (paid search skipped) did answer: never "unavailable"
  const answeredDirty = uf(8, { ...allAnswered, SERP: 'skipped_paid' });
  const d = strictEx([uf(16, cdxDown), uf(11, cdxDown), answeredDirty, uf(6, cdxDown), uf(1, cdxDown)], 'URL_FIND');
  assert.deepEqual(d.unavailable, []);
  // failures before a gain on the route do not count (the count restarts)
  const gain = { strategy: 'URL_FIND', outcome: 'recovered', reason: 'landed_on_origin_main', ts: ts(8), runId: 'g' };
  assert.equal(strictEx([uf(30, cdxDown), uf(25, cdxDown), uf(20, cdxDown), uf(15, cdxDown), gain, uf(6, cdxDown), uf(4, cdxDown), uf(1, cdxDown)], 'URL_FIND').exhausted, false);
});

test('URL_FIND: a found-but-unreadable link or an older evidence policy is not a clean empty pass', () => {
  assert.equal(RE.cleanAttempt(uf(1, allAnswered, { reason: 'url_found_unreadable' })).clean, false);
  assert.equal(RE.cleanAttempt({ ...uf(1), detail: { ...uf(1).detail, policy: UF.URL_FIND_POLICY - 1 } }).clean, false);
});

test('a search fix re-opens exhausted items for ONE more pass (old-policy SERP counts toward K, not as current)', () => {
  const old = (d) => ({ ...uf(d), detail: { ...uf(d).detail, serpPolicy: undefined } });
  // three passes, all under the search code before BRO-8721: not exhausted yet
  assert.equal(RE.routeExhaustion([old(9), old(5), old(3)], 'URL_FIND').exhausted, false);
  // one pass under today's search code makes it exhausted (not three more)
  assert.equal(RE.routeExhaustion([old(9), old(5), old(3), uf(1)], 'URL_FIND').exhausted, true);
});

test('errored / outage / budget / auth attempts never count; rejections and archive_empty do', () => {
  assert.equal(RE.cleanAttempt(fetchRow('REFETCH_FREE', 'no_evidence', 'fetch_error', 1)).clean, false);
  assert.equal(RE.cleanAttempt(fetchRow('PAID_FETCH', 'non_evidence', 'budget_capped', 1)).clean, false);
  assert.equal(RE.cleanAttempt(fetchRow('ARCHIVE', 'non_evidence', 'archive_unavailable: HTTP 503', 1)).clean, false);
  assert.equal(RE.cleanAttempt(fetchRow('BROWSER_SESSION', 'auth_failed', 'no_cookies', 1)).clean, false);
  assert.equal(RE.cleanAttempt(fetchRow('REFETCH_FREE', 'rejected', 'rolled_back_chrome_gain', 1)).clean, false);
  assert.equal(RE.cleanAttempt(fetchRow('REFETCH_FREE', 'rejected', 'not_longer', 1)).clean, true);
  assert.equal(RE.cleanAttempt(fetchRow('ARCHIVE', 'no_evidence', 'archive_empty', 1)).clean, true);
});

test('K per route: ARCHIVE 2, PAID_FETCH 2, REFETCH_FREE 3; untracked routes never exhaust', () => {
  const two = (s, reason) => [fetchRow(s, 'rejected', reason, 5), fetchRow(s, 'rejected', reason, 1)];
  assert.equal(RE.routeExhaustion([fetchRow('ARCHIVE', 'no_evidence', 'archive_empty', 5), fetchRow('ARCHIVE', 'rejected', 'archive_thin_copy', 1)], 'ARCHIVE').exhausted, true);
  assert.equal(RE.routeExhaustion(two('PAID_FETCH', 'not_longer'), 'PAID_FETCH').exhausted, true);
  assert.equal(RE.routeExhaustion(two('REFETCH_FREE', 'not_longer'), 'REFETCH_FREE').exhausted, false);
  assert.equal(RE.routeExhaustion([...two('REFETCH_FREE', 'not_longer'), fetchRow('REFETCH_FREE', 'rejected', 'garbage', 0)], 'REFETCH_FREE').exhausted, true);
  assert.equal(RE.routeExhaustion(two('BROWSER_SESSION', 'not_longer'), 'BROWSER_SESSION').tracked, false);
});

test('a gain on the route, or a new url on file, restarts the count', () => {
  const rows = [fetchRow('PAID_FETCH', 'rejected', 'not_longer', 9), fetchRow('PAID_FETCH', 'recovered', 'landed_on_origin_main', 8), fetchRow('PAID_FETCH', 'rejected', 'not_longer', 1)];
  assert.equal(RE.routeExhaustion(rows, 'PAID_FETCH').clean, 1);
  const two = [fetchRow('PAID_FETCH', 'rejected', 'not_longer', 5), fetchRow('PAID_FETCH', 'rejected', 'not_longer', 1)];
  assert.equal(RE.routeExhaustion(two, 'PAID_FETCH', { reviewUrl: 'https://x.com/r' }).exhausted, true);
  assert.equal(RE.routeExhaustion(two, 'PAID_FETCH', { reviewUrl: 'https://x.com/other-review' }).exhausted, false);
});

test('planner gate: historic never re-planned; recent re-checked at most every 30 days', () => {
  const rows = [uf(20), uf(18), uf(16)];
  assert.deepEqual(RE.exhaustionGate(rows, 'URL_FIND', { recency: 'historic', nowMs: NOW }), { ok: false, reason: 'route_exhausted' });
  assert.equal(RE.exhaustionGate(rows, 'URL_FIND', { recency: 'recent', nowMs: NOW + 15 * DAY }).ok, true); // last clean try 31 days ago: due
  const fresh = [uf(20), uf(10), uf(2)];
  assert.deepEqual(RE.exhaustionGate(fresh, 'URL_FIND', { recency: 'recent', nowMs: NOW }), { ok: false, reason: 'route_exhausted_recheck' });
  assert.deepEqual(RE.exhaustionGate(fresh, 'URL_FIND', { recency: null, nowMs: NOW }), { ok: false, reason: 'route_exhausted_recheck' }); // undated = recent
  assert.equal(RE.exhaustionGate([uf(2)], 'URL_FIND', { recency: 'historic', nowMs: NOW }).ok, true);
});

test('dispositions: exhausted and lifecycle-capped routes are spent, not waiting', () => {
  const sk = (...reasons) => reasons.map((reason, i) => ({ strategy: `S${i}`, reason }));
  assert.equal(PERMANENT_SKIPS.test('route_exhausted'), true);
  assert.equal(PERMANENT_SKIPS.test('route_exhausted_recheck'), false);
  assert.equal(openDisposition({ strategy: null, recency: 'historic', skipped: sk('route_exhausted', 'abandoned', 'no_adapter') }).disposition, 'given_up_historic');
  assert.equal(openDisposition({ strategy: null, recency: 'recent', skipped: sk('route_exhausted_recheck', 'abandoned') }).disposition, 'recheck_recent');
  assert.equal(openDisposition({ strategy: null, recency: 'historic', skipped: sk('route_exhausted', 'cooldown') }).disposition, 'waiting');
  // text-is-complete proofs are a different closer, never "given up"
  assert.equal(openDisposition({ strategy: null, recency: 'historic', skipped: sk('route_exhausted', 'corroborated_complete') }).disposition, 'waiting');
});

test('gap-terminal: historic row with every route spent goes to the owner with per-attempt evidence', () => {
  const key = 'old-show-2010/outlet--critic.json';
  const tries = [uf(9), uf(5), uf(1)];
  const noUrl = { reviewKey: key, gapClass: 'TRUNCATED_OTHER', recency: 'historic', strategy: null, url: null, outletId: 'x',
    skipped: [{ strategy: 'URL_FIND', reason: 'route_exhausted' }, { strategy: 'BROWSER_SESSION', reason: 'no_adapter' }] };
  const g = GT.groupTerminalCandidates([noUrl], new Map([[key, tries]]));
  assert.equal(g.owner.NOT_FINDABLE.length, 1);
  const ev = g.owner.NOT_FINDABLE[0].evidence.join('\n');
  assert.match(ev, /URL_FIND: tried 3 times cleanly/);
  assert.match(ev, new RegExp(`route-exhaustion policy v${RE.ROUTE_EXHAUSTION_VERSION}`));
  // dead link + exhausted archive -> B
  const dead = { ...noUrl, gapClass: 'URL_DEAD', url: 'https://x.com/r', skipped: [{ strategy: 'ARCHIVE', reason: 'route_exhausted' }, { strategy: 'URL_FIND', reason: 'route_exhausted' }] };
  const arch = [fetchRow('ARCHIVE', 'rejected', 'archive_thin_copy', 6), fetchRow('ARCHIVE', 'rejected', 'not_longer', 2)];
  assert.equal(GT.groupTerminalCandidates([dead], new Map([[key, [...arch, ...tries]]])).owner.URL_DEAD_NO_ARCHIVE.length, 1);
  // only config-unavailable routes, nothing actually tried: stays open
  const untried = { ...noUrl, skipped: [{ strategy: 'BROWSER_SESSION', reason: 'no_adapter' }, { strategy: 'URL_REDISCOVER', reason: 'disabled' }] };
  assert.deepEqual(GT.groupTerminalCandidates([untried], new Map()).open, { 'no_evidence_yet:TRUNCATED_OTHER': 1 });
  // a recent show is never a candidate, it is in the monthly re-check state
  const recent = { ...noUrl, recency: 'recent', skipped: [{ strategy: 'URL_FIND', reason: 'route_exhausted_recheck' }] };
  assert.deepEqual(GT.groupTerminalCandidates([recent], new Map([[key, tries]])).open, { recent_recheck_monthly: 1 });
});

test('nightly counts: openLive is the owner-facing number; spent rows split out', () => {
  const c = N.planCounts([
    { recency: 'historic', strategy: 'URL_FIND', skipped: [] },
    { recency: 'historic', strategy: null, skipped: [{ strategy: 'ARCHIVE', reason: 'cooldown' }] },
    { recency: 'historic', strategy: null, skipped: [{ strategy: 'URL_FIND', reason: 'route_exhausted' }] },
    { recency: 'recent', strategy: null, skipped: [{ strategy: 'URL_FIND', reason: 'route_exhausted_recheck' }] },
  ], { terminal: 7 });
  assert.deepEqual({ openLive: c.openLive, openRecentRecheck: c.openRecentRecheck, openAwaitingOwner: c.openAwaitingOwner, terminal: c.terminal, openTotal: c.openTotal },
    { openLive: 2, openRecentRecheck: 1, openAwaitingOwner: 1, terminal: 7, openTotal: 4 });
  const row = N.buildNightlyRow({ runId: 'x', status: 'dry_run', summary: null, counts: c, nowMs: NOW });
  assert.equal(row.openLive, 2);
  assert.equal(row.openAwaitingOwner, 1);
});

test('backlog report: headline splits live / recent re-check / awaiting owner', () => {
  const R = require('./gap-backlog-report.js');
  const plan = { candidates: [
    { reviewKey: 'a/x.json', recency: 'historic', strategy: 'URL_FIND', skipped: [] },
    { reviewKey: 'b/x.json', recency: 'historic', strategy: null, skipped: [{ strategy: 'URL_FIND', reason: 'route_exhausted' }] },
    { reviewKey: 'c/x.json', recency: 'recent', strategy: null, skipped: [{ strategy: 'URL_FIND', reason: 'route_exhausted_recheck' }] },
  ] };
  const items = R.buildItems({ plan, ledgerRows: [] });
  const s = R.summarize(items);
  assert.deepEqual({ openLive: s.openLive, openRecentRecheck: s.openRecentRecheck, openAwaitingOwner: s.openAwaitingOwner }, { openLive: 1, openRecentRecheck: 1, openAwaitingOwner: 1 });
  const html = R.renderHtml({ items, generatedAt: '2026-12-03T00:00:00Z', terminal: 4 });
  assert.match(html, /Still being worked on: 1<\/b>/);
  assert.match(html, /Already marked as text we cannot get: <b>4<\/b>/);
});

test('ship-check: SERP not_applicable is not an answer; a found link restarts the count; old refusals are untrusted', () => {
  assert.equal(RE.cleanAttempt(uf(1, { ...allAnswered, SERP: 'not_applicable' })).clean, false);
  const found = uf(4, { ...allAnswered, WAYBACK_CDX: 'found_unreadable' }, { reason: 'url_found_unreadable' });
  assert.equal(RE.routeExhaustion([uf(9), uf(8), uf(7), found, uf(1)], 'URL_FIND').exhausted, false);
  const oldRefusal = { ...uf(1, { ...allAnswered, SLUG_GUESS: 'candidates_refused' }) };
  oldRefusal.detail = { ...oldRefusal.detail, refusalPolicy: 0 };
  assert.equal(RE.cleanAttempt(oldRefusal).clean, false);
});

test('ship-check: no write-off while a route could run after a switch/credential fix, on lifecycle caps alone, or for paywalls', () => {
  const key = 'old-show-2010/outlet--critic.json';
  const tries = [uf(9), uf(5), uf(1)];
  const base = { reviewKey: key, gapClass: 'TRUNCATED_OTHER', recency: 'historic', strategy: null, url: 'https://x.com/r', outletId: 'x' };
  const g = (skipped, gapClass = base.gapClass, t = tries) => GT.groupTerminalCandidates([{ ...base, gapClass, skipped }], new Map([[key, t]]));
  assert.equal(g([{ strategy: 'URL_FIND', reason: 'route_exhausted' }, { strategy: 'BROWSER_SESSION', reason: 'adapter_nightly_off' }]).owner.NOT_FINDABLE.length, 0);
  assert.equal(g([{ strategy: 'URL_FIND', reason: 'route_exhausted' }, { strategy: 'PAID_FETCH', reason: 'no_paid_tier' }]).owner.NOT_FINDABLE.length, 0);
  assert.equal(g([{ strategy: 'REFETCH_FREE', reason: 'abandoned' }, { strategy: 'ARCHIVE', reason: 'abandoned' }], 'TRUNCATED_OTHER', []).owner.NOT_FINDABLE.length, 0);
  assert.equal(g([{ strategy: 'URL_FIND', reason: 'route_exhausted' }], 'PAYWALL_TRUNCATED').owner.NOT_FINDABLE.length, 0);
  assert.equal(g([{ strategy: 'URL_FIND', reason: 'route_exhausted' }, { strategy: 'REFETCH_FREE', reason: 'abandoned' }]).owner.NOT_FINDABLE.length, 1);
  assert.equal(PERMANENT_SKIPS.test('no_paid_tier'), false); // a missing Bright Data token is an outage, not a spent route
});

test('ship-check: an exhausted free refetch counts as spent, so URL_FIND is not blocked on refetch_not_spent', () => {
  const T = require('./gap-strategy-table.js');
  const elig = (s) => (s === 'REFETCH_FREE' ? { ok: false, reason: 'route_exhausted' } : { ok: true, reason: 'ok' });
  const r = T.selectStrategy({ gapClass: 'TRUNCATED_OTHER', hasUrl: true, hasAdapter: false, paidTierOk: false, showAgeDays: 10, eligible: (s) => (s === 'ARCHIVE' ? { ok: false, reason: 'show_too_new' } : elig(s)) });
  assert.equal(r.strategy, 'URL_FIND');
});

test('ship-check: terminal records carry the exhaustion policy version in their route fingerprint', () => {
  assert.match(GT.routeFingerprint(null), /exhaustion=v\d+/);
});

test('ship-check: openLive leaves out every parked row, as the backlog report does', () => {
  const c = N.planCounts([{ recency: 'historic', strategy: null, gapClass: 'FALSE_TRUNCATION_SUSPECT', skipped: [] }, { recency: 'historic', strategy: 'URL_FIND', skipped: [] }]);
  assert.equal(c.openLive, 1);
});

test('BRO-8808: access-blocked index lookups (IA auth_required, Common Crawl IP block) never count toward unavailable', () => {
  assert.equal(RE.ACCESS_BLOCKED_NEVER_COUNTS, true);
  assert.ok(RE.ROUTE_EXHAUSTION_VERSION >= 4);
  const auth = { ...allAnswered, WAYBACK_CDX: 'archive_auth_required' };
  const blocked = { ...allAnswered, COMMON_CRAWL: 'index_ip_blocked' };
  const errRow = (d, m, st, err) => uf(d, { ...allAnswered, [m]: st }, { detail: { policy: UF.URL_FIND_POLICY, refusalPolicy: UF.REFUSAL_POLICY, serpPolicy: UF.SERP_POLICY, methods: { ...allAnswered, [m]: st }, methodErrors: { [m]: err } } });
  // typed statuses over 4 nights / 15 days: still unanswered, review stays open
  const a = strictEx([uf(16, auth), uf(11, auth), uf(6, auth), uf(1, auth)], 'URL_FIND');
  assert.deepEqual(a.unavailable, []); assert.equal(a.exhausted, false); assert.deepEqual(a.unanswered, ['WAYBACK_CDX']);
  const b = strictEx([uf(16, blocked), uf(11, blocked), uf(6, blocked), uf(1, blocked)], 'URL_FIND');
  assert.deepEqual(b.unavailable, []); assert.equal(b.exhausted, false); assert.deepEqual(b.unanswered, ['COMMON_CRAWL']);
  // the same access errors written as an 'error' status (legacy rows, breaker-labelled) are access too
  for (const err of ['archive_auth_required', 'index_ip_blocked', '[index_down_this_run] COMMON_CRAWL index_ip_blocked']) {
    const r = strictEx([16, 11, 6, 1].map((d) => errRow(d, 'COMMON_CRAWL', 'error', err)), 'URL_FIND');
    assert.deepEqual(r.unavailable, [], err); assert.equal(r.exhausted, false, err);
  }
  // a real outage (HTTP 503, confirmed from a second IP: 'down:') still counts
  const real = strictEx([16, 11, 6, 1].map((d) => errRow(d, 'COMMON_CRAWL', 'error', 'COMMON_CRAWL down: HTTP 503')), 'URL_FIND');
  assert.deepEqual(real.unavailable, ['COMMON_CRAWL']);
});

test('BRO-8808: BRO-8810 class tags blocked_us / auth_required are access too; a confirmed down still counts', () => {
  const errRow = (d, err) => uf(d, { ...allAnswered, COMMON_CRAWL: 'error' }, { detail: { policy: UF.URL_FIND_POLICY, refusalPolicy: UF.REFUSAL_POLICY, serpPolicy: UF.SERP_POLICY, methods: { ...allAnswered, COMMON_CRAWL: 'error' }, methodErrors: { COMMON_CRAWL: err } } });
  const ledger = (err) => strictEx([16, 11, 6, 1].map((d) => errRow(d, err)), 'URL_FIND');
  for (const err of ['COMMON_CRAWL blocked_us: fetch failed', '[index_down_this_run] COMMON_CRAWL blocked_us: fetch failed', 'WAYBACK_CDX auth_required: HTTP 403']) {
    const r = ledger(err);
    assert.deepEqual(r.unavailable, [], err); assert.equal(r.exhausted, false, err);
    assert.equal(RE.isAccessBlockedLookup('error', err), true, err);
  }
  for (const err of ['COMMON_CRAWL down: HTTP 503', '[index_down_this_run] COMMON_CRAWL down: HTTP 504']) {
    assert.deepEqual(ledger(err).unavailable, ['COMMON_CRAWL'], err);
    assert.equal(RE.isAccessBlockedLookup('error', err), false, err);
  }
});

// BRO-8822 (v6): the 16-shard sweep draws 503/504/fetch failed from Wayback while a direct probe answers in 0.5s.
// Load failures are never a review's own refusal: tagged transient / rate_limited never count at all; unconfirmed
// 5xx / fetch failed / timeouts / partials are index-trouble nights at most, so they alone never make "unavailable".
test('BRO-8822: index load failures (transient, rate_limited, unconfirmed 5xx / fetch failed) never count toward unavailable', () => {
  assert.ok(RE.ROUTE_EXHAUSTION_VERSION >= 6);
  const errRow = (d, m, err) => uf(d, { ...allAnswered, [m]: 'error' }, { detail: { policy: UF.URL_FIND_POLICY, refusalPolicy: UF.REFUSAL_POLICY, serpPolicy: UF.SERP_POLICY, methods: { ...allAnswered, [m]: 'error' }, methodErrors: { [m]: err } } });
  const load = ['WAYBACK_CDX HTTP 503', 'WAYBACK_CDX HTTP 504', 'WAYBACK_CDX fetch failed', '[index_down_this_run] WAYBACK_CDX fetch failed',
    '[index_down_this_run] WAYBACK_CDX HTTP 503', 'WAYBACK_CDX transient: HTTP 503', '[index_down_this_run] WAYBACK_CDX transient: HTTP 504',
    'WAYBACK_CDX rate_limited: HTTP 429', 'WAYBACK_CDX HTTP 429', 'WAYBACK_CDX partial: 5/6 queries failed', 'WAYBACK_CDX The operation was aborted due to timeout',
    'COMMON_CRAWL HTTP 504', '[index_down_this_run] COMMON_CRAWL proxy fetch failed'];
  for (const err of load) {
    const m = err.includes('COMMON_CRAWL') ? 'COMMON_CRAWL' : 'WAYBACK_CDX';
    assert.notEqual(RE.indexLookupFailed('error', err), 'sent', err);
    const r = strictEx([16, 11, 6, 1].map((d) => errRow(d, m, err)), 'URL_FIND');
    assert.deepEqual(r.unavailable, [], err); assert.equal(r.exhausted, false, err);
  }
  for (const err of ['WAYBACK_CDX transient: HTTP 503', 'WAYBACK_CDX rate_limited: HTTP 429', 'WAYBACK_CDX HTTP 429']) assert.equal(RE.indexLookupFailed('error', err), null, err);
  // mixed with a confirmed down night: still needs two confirmed refusals
  const W = 'WAYBACK_CDX';
  const mixed = [errRow(16, W, 'WAYBACK_CDX down: HTTP 503'), errRow(11, W, 'WAYBACK_CDX HTTP 503'), errRow(6, W, 'WAYBACK_CDX fetch failed'), errRow(1, W, 'WAYBACK_CDX HTTP 504')];
  assert.deepEqual(strictEx([16, 11, 6, 1].map((d) => errRow(d, W, 'WAYBACK_CDX down: HTTP 503')), 'URL_FIND').unavailable, [W]); // sanity: confirmed downs do count
  assert.equal(strictEx(mixed, 'URL_FIND').exhausted, false);
  // ship-check: the file route's own messages and an unscanned too-broad prefix are load / unsearched, never a refusal
  for (const err of ['COMMON_CRAWL HTTP 503 data.commoncrawl.org', 'COMMON_CRAWL data.commoncrawl.org HTTP 503', '[index_down_this_run] COMMON_CRAWL HTTP 502 data.commoncrawl.org index file missing',
    'COMMON_CRAWL cc_prefix_too_broad: com,x)/ spans more than 120 index blocks']) assert.notEqual(RE.indexLookupFailed('error', err), 'sent', err);
  // a non-load error (the query itself refused) is still a refusal
  assert.equal(RE.indexLookupFailed('error', 'WAYBACK_CDX HTTP 400'), 'sent');
});

// BRO-8950: a pass whose search re-found a page that is no longer than our text answered "nothing better here".
// Before, any found_unreadable restarted the count, so 846 historic reviews re-found the same page weekly forever.
// The writer proves the method finished (detail.methodsOpen[m] is []); old rows never qualify.
const noGainRow = (d, code, { key = 'the-mousetrap-west-end-2021/standard--a.json', methods = { ...allAnswered, SLUG_GUESS: 'found_unreadable' }, ifNoGain = { SLUG_GUESS: [] }, fu = null, gapClass = 'NO_URL' } = {}) => uf(d, methods, {
  reason: 'url_found_unreadable', reviewKey: key, gapClass,
  detail: { ...uf(d).detail, methods, ...(ifNoGain ? { methodsOpen: ifNoGain } : {}), foundUnreadable: fu || [{ url: 'https://www.standard.co.uk/r', code, method: 'SLUG_GUESS' }] },
});

test('BRO-8950: a finished found-but-no-better-text pass (not_longer / not_materially_longer / too_short / multi_show_split) is clean', () => {
  for (const code of ['not_longer', 'not_materially_longer', 'too_short', 'multi_show_split']) {
    assert.equal(RE.cleanAttempt(noGainRow(1, code)).clean, true, code);
    const ex = RE.routeExhaustion([noGainRow(15, code), noGainRow(8, code), noGainRow(1, code)], 'URL_FIND');
    assert.equal(ex.exhausted, true, code);
    assert.equal(ex.clean, 3);
    // the method is done for progress, and the complete-pass ceiling no longer restarts on it
    assert.deepEqual(UF.urlFindProgress([noGainRow(1, code)]).missing, []);
    assert.equal(UF.urlFindEligibility([noGainRow(15, code), noGainRow(8, code), noGainRow(1, code)], { nowMs: NOW + 8 * DAY }).reason, 'url_find_exhausted');
  }
  // an unattributed link (rows before foundUnreadable carried a method) counts for the finished method
  assert.equal(RE.cleanAttempt(noGainRow(1, 'not_longer', { fu: [{ url: 'u', code: 'not_longer' }] })).clean, true);
});

test('BRO-8950 ship-check: no proof the method finished, an untrusted stored text, walls, teasers, garbage: never clean', () => {
  // rows written before methodsOpen: their found_unreadable hid leftovers and errored siblings
  assert.equal(RE.cleanAttempt(noGainRow(1, 'not_longer', { ifNoGain: null })).clean, false);
  for (const open of ['more_candidates', 'query_error', 'pending_index', 'unread https://b', 'retry https://a', 'walled https://c', 'found https://d']) assert.equal(RE.cleanAttempt(noGainRow(1, 'not_longer', { ifNoGain: { SLUG_GUESS: [open] } })).clean, false, open);
  assert.equal(RE.cleanAttempt(noGainRow(1, 'not_longer', { ifNoGain: { SLUG_GUESS: 'candidates_refused' } })).clean, false, 'not a list');
  assert.equal(RE.routeExhaustion([noGainRow(15, 'not_longer', { ifNoGain: null }), noGainRow(8, 'not_longer', { ifNoGain: null }), noGainRow(1, 'not_longer', { ifNoGain: null })], 'URL_FIND').exhausted, false);
  // our stored text is the wrong page / junk: "not longer than ours" proves nothing
  for (const gapClass of ['URL_WRONG_PAGE', 'GARBAGE_PAGE']) assert.equal(RE.cleanAttempt(noGainRow(1, 'not_longer', { gapClass })).clean, false, gapClass);
  for (const code of ['bot_challenge', 'login_required', 'paywalled', 'garbage']) {
    assert.equal(RE.cleanAttempt(noGainRow(1, code)).clean, false, code);
    // and it still restarts the count (the link waits on a login)
    assert.equal(RE.routeExhaustion([uf(9), uf(8), uf(7), noGainRow(1, code)], 'URL_FIND').clean, 0, code);
  }
  assert.equal(RE.cleanAttempt(noGainRow(1, null, { fu: [{ url: 'u', code: 'not_longer', method: 'SLUG_GUESS' }, { url: 'v', code: 'paywalled', method: 'SLUG_GUESS' }] })).clean, false);
  // an unattributed walled link poisons every found_unreadable method
  assert.equal(RE.cleanAttempt(noGainRow(1, null, { fu: [{ url: 'u', code: 'not_longer', method: 'SLUG_GUESS' }, { url: 'v', code: 'paywalled' }] })).clean, false);
  assert.equal(RE.cleanAttempt(noGainRow(1, null, { fu: [] })).clean, false); // nothing recorded: never guessed
  // washpost / newyorker (login-url-first) and paywalled outlets (registry): the free read is the teaser
  assert.equal(RE.cleanAttempt(noGainRow(1, 'not_longer', { key: 'x-2018/washpost--a.json' })).clean, false);
  for (const code of ['not_longer', 'not_materially_longer', 'too_short']) assert.equal(RE.cleanAttempt(noGainRow(1, code, { key: 'on-bear-ridge-west-end-2019/times-uk--dominic-maxwell.json' })).clean, false, code);
  assert.equal(UF.teaserWait('standard', 'not_longer'), false);
  assert.equal(UF.teaserWait('x', 'not_longer', () => 'metered'), true);
  // another method still had candidates left
  assert.equal(RE.cleanAttempt(noGainRow(1, 'not_longer', { methods: { ...allAnswered, SLUG_GUESS: 'found_unreadable', AGG_LINK: 'more_candidates' } })).clean, false);
  // no-gain on an archive index still needs the OTHER archive to have answered (BRO-8862)
  const fuW = [{ url: 'u', code: 'not_longer', method: 'WAYBACK_CDX' }];
  assert.equal(RE.cleanAttempt(noGainRow(1, null, { methods: { ...allAnswered, WAYBACK_CDX: 'found_unreadable', COMMON_CRAWL: 'error' }, ifNoGain: { WAYBACK_CDX: [] }, fu: fuW })).clean, false);
  assert.equal(RE.cleanAttempt(noGainRow(1, null, { methods: { ...allAnswered, WAYBACK_CDX: 'found_unreadable' }, ifNoGain: { WAYBACK_CDX: [] }, fu: fuW })).clean, true);
});

test('BRO-8950: the paid-step merge carries methodsOpen; a seeded re-read clears only the retry links it settled', () => {
  const { mergePaidCompletion } = require('./gap-url-find-pool.js');
  const free = { ok: false, methods: { SLUG_GUESS: 'found_unreadable', SERP: 'skipped_paid' }, methodsOpen: { SLUG_GUESS: ['retry https://a'] }, foundUnreadable: [{ url: 'https://a', code: 'too_short', method: 'SLUG_GUESS' }], refusedCandidates: [] };
  // SERP re-run by the paid step takes the paid list; a non-seeded method re-run without one drops the free list
  let m = mergePaidCompletion(free, { ok: false, methods: { SERP: 'found_unreadable' }, methodsOpen: { SERP: ['unread https://s'] }, foundUnreadable: [], refusedCandidates: [] }, UF.urlFindOutcome);
  assert.deepEqual(m.methodsOpen, { SLUG_GUESS: ['retry https://a'], SERP: ['unread https://s'] });
  m = mergePaidCompletion(free, { ok: false, methods: { SLUG_GUESS: 'error' }, foundUnreadable: [], refusedCandidates: [] }, UF.urlFindOutcome);
  assert.deepEqual(m.methodsOpen, {});
  // seeded: the paid re-read read it in full, no gain (nothing open names it): settled
  m = mergePaidCompletion(free, { ok: false, methods: { SLUG_GUESS: 'found_unreadable' }, methodsOpen: { SLUG_GUESS: [] }, foundUnreadable: [{ url: 'https://a', code: 'not_longer', method: 'SLUG_GUESS' }], refusedCandidates: [] }, UF.urlFindOutcome, { seeded: ['SLUG_GUESS'] });
  assert.deepEqual(m.methodsOpen, { SLUG_GUESS: [] });
  // seeded: refused on evidence by the re-read: settled
  m = mergePaidCompletion(free, { ok: false, methods: { SLUG_GUESS: 'candidates_refused' }, foundUnreadable: [], refusedCandidates: ['https://a'] }, UF.urlFindOutcome, { seeded: ['SLUG_GUESS'] });
  assert.deepEqual(m.methodsOpen, { SLUG_GUESS: [] });
  // seeded: the re-read was short again, walled, or failed: still open
  for (const pOpen of [['retry https://a'], ['walled https://a']]) {
    m = mergePaidCompletion(free, { ok: false, methods: { SLUG_GUESS: 'found_unreadable' }, methodsOpen: { SLUG_GUESS: pOpen }, foundUnreadable: [{ url: 'https://a', code: 'paywalled', method: 'SLUG_GUESS' }], refusedCandidates: [] }, UF.urlFindOutcome, { seeded: ['SLUG_GUESS'] });
    assert.deepEqual(m.methodsOpen, { SLUG_GUESS: ['retry https://a'] }, pOpen[0]);
  }
  m = mergePaidCompletion(free, { ok: false, methods: { SLUG_GUESS: 'error' }, foundUnreadable: [], refusedCandidates: [] }, UF.urlFindOutcome, { seeded: ['SLUG_GUESS'] });
  assert.deepEqual(m.methodsOpen, { SLUG_GUESS: ['retry https://a'] });
});

test('BRO-8950: a browser 404 on the walled link clears its entry, so its no-gain sibling answers', () => {
  const got = { ok: false, methods: { ...allAnswered, SLUG_GUESS: 'found_unreadable' }, methodsIfWalledRefused: { SLUG_GUESS: 'found_unreadable' }, methodsOpen: { SLUG_GUESS: ['walled https://w'] },
    foundUnreadable: [{ url: 'https://w', code: 'bot_challenge', method: 'SLUG_GUESS' }, { url: 'https://n', code: 'not_longer', method: 'SLUG_GUESS' }], refusedCandidates: [] };
  const dead = UF.applyWalledBrowserResult(got, got.foundUnreadable[0], { outcome: 'no_evidence', reason: 'url_not_found_404' });
  assert.deepEqual(dead.methodsOpen, { SLUG_GUESS: [] });
  const row = uf(1, dead.methods, { reason: dead.reason, reviewKey: 'x-2018/standard--a.json', gapClass: 'NO_URL', detail: { ...uf(1).detail, methods: dead.methods, methodsOpen: dead.methodsOpen, foundUnreadable: dead.foundUnreadable } });
  assert.equal(RE.cleanAttempt(row).clean, true);
  // a lost login (not dead) leaves it waiting
  assert.deepEqual(UF.applyWalledBrowserResult(got, got.foundUnreadable[0], { outcome: 'non_evidence', reason: 'session_lost' }).methodsOpen, { SLUG_GUESS: ['walled https://w'] });
});

// tally tests: a URL_FIND row whose errored archive carries the error text of a lookup really sent
const ufE = (d, m = allAnswered, over = {}) => { const r = uf(d, m, over); if (m.WAYBACK_CDX === 'error') r.detail.methodErrors = { WAYBACK_CDX: 'WAYBACK_CDX partial: 1/1 queries failed', ...(r.detail.methodErrors || {}) }; return r; };
// BRO-8949 (owner rule 2026-12-11: 2 to 3 real tries including archives, never wait on slow processes).
test('BRO-8949 tally: paid search answered on 2 passes + Wayback tried on 3 passes over 2+ days (never answered) = exhausted', () => {
  const cdxErr = { ...allAnswered, WAYBACK_CDX: 'error' };
  const sent = { WAYBACK_CDX: 'WAYBACK_CDX partial: 1/1 queries failed' }; // a lookup really sent
  const freeOnly = { ...allAnswered, SERP: 'skipped_paid', WAYBACK_CDX: 'pending_index' };
  // live shape 2026-12-23: SERP and Wayback never answer in the same pass, so the strict rule never fires
  const rows = [ufE(9, cdxErr), ufE(5, freeOnly), ufE(1, cdxErr)];
  assert.equal(strictEx(rows, 'URL_FIND').exhausted, false);
  const ex = RE.routeExhaustion(rows, 'URL_FIND');
  assert.equal(ex.exhausted, true);
  assert.equal(ex.tally, true);
  assert.ok(ex.evidence.some((e) => /paid search answered with nothing on 2 passes/.test(e)));
  assert.ok(ex.evidence.some((e) => /^WAYBACK_CDX: tried on 3 passes over 3 days, never answered/.test(e)));
  // the planner gate reads it: historic = spent for good, recent = monthly recheck
  assert.equal(RE.exhaustionGate(rows, 'URL_FIND', { recency: 'historic' }).reason, 'route_exhausted');
});

test('BRO-8949 tally: what it never counts', () => {
  const cdxErr = { ...allAnswered, WAYBACK_CDX: 'error' };
  const sent = { WAYBACK_CDX: 'WAYBACK_CDX partial: 1/1 queries failed' }; // a lookup really sent
  const freeOnly = { ...allAnswered, SERP: 'skipped_paid' };
  // one paid answer is not two, however many free-only passes ran
  assert.equal(RE.routeExhaustion([ufE(9, freeOnly), ufE(7, freeOnly), ufE(5, cdxErr), ufE(3, freeOnly), ufE(1, freeOnly)], 'URL_FIND').exhausted, false);
  // a method tried only twice is not "really tried"
  assert.equal(RE.routeExhaustion([ufE(5, cdxErr), ufE(1, cdxErr)], 'URL_FIND').exhausted, false);
  // three tries on one day are one try
  assert.equal(RE.routeExhaustion([ufE(1.3, cdxErr), ufE(1.2, cdxErr), ufE(1.1, cdxErr)], 'URL_FIND').exhausted, false);
  // ship-check: rows of one run (sweep shards) are one try
  const sameRun = (d) => ufE(d, cdxErr, { runId: 'sweep-1' });
  assert.equal(RE.routeExhaustion([sameRun(5), sameRun(4.5), ufE(1, cdxErr)], 'URL_FIND').exhausted, false);
  // ship-check: lookups never sent (breaker skip, our time budget, CC index list not loaded) are not tries
  for (const msg of ['index_down_this_run', 'WAYBACK_CDX method_time_budget', 'collinfo: HTTP 503']) {
    const unsent = (d) => { const r = ufE(d, cdxErr); r.detail.methodErrors = { WAYBACK_CDX: msg }; return r; };
    assert.equal(RE.routeExhaustion([unsent(9), unsent(5), unsent(1)], 'URL_FIND').exhausted, false, msg);
  }
  // a found link read and refused counts only as found_no_gain (same bar as cleanAttempt)
  const unreadNoFlag = (d) => ufE(d, cdxErr, { reason: 'url_found_unreadable' });
  assert.equal(RE.routeExhaustion([unreadNoFlag(9), unreadNoFlag(5), unreadNoFlag(1)], 'URL_FIND').exhausted, false);
  // a method that was never run at all (missing status) is not tried
  const noCdx = { ...allAnswered }; delete noCdx.WAYBACK_CDX;
  assert.equal(RE.routeExhaustion([ufE(9, noCdx), ufE(5, noCdx), ufE(1, noCdx)], 'URL_FIND').exhausted, false);
  // the paid answers must include one under today's search code
  const oldSerp = (d, m) => { const r = ufE(d, m); r.detail.serpPolicy = 0; return r; };
  assert.equal(RE.routeExhaustion([oldSerp(9, cdxErr), oldSerp(5, cdxErr), oldSerp(1, cdxErr)], 'URL_FIND').exhausted, false);
  // a found link restarts the count
  const found = { ...allAnswered, COMMON_CRAWL: 'found_unreadable' };
  assert.equal(RE.routeExhaustion([ufE(12, cdxErr), ufE(9, cdxErr), ufE(7, cdxErr), ufE(5, found, { reason: 'url_found_unreadable' }), ufE(1, cdxErr)], 'URL_FIND').exhausted, false);
  // other routes are untouched
  assert.equal(RE.routeExhaustion([fetchRow('ARCHIVE', 'non_evidence', 'archive_unavailable: x', 9), fetchRow('ARCHIVE', 'non_evidence', 'archive_unavailable: x', 1)], 'ARCHIVE').tally, undefined);
});

test('BRO-8949 tally: gap-terminal writes the row off as NOT_FINDABLE with the tally evidence', () => {
  const cdxErr = { ...allAnswered, WAYBACK_CDX: 'error' };
  const sent = { WAYBACK_CDX: 'WAYBACK_CDX partial: 1/1 queries failed' }; // a lookup really sent
  const rows = [ufE(9, cdxErr), ufE(5, cdxErr), ufE(1, cdxErr)];
  const row = { reviewKey: 'x-2015/standard--a.json', gapClass: 'TRUNCATED_OTHER', recency: 'historic', strategy: null, outletId: 'standard', url: 'https://x.com/r',
    skipped: [{ strategy: 'URL_FIND', reason: 'route_exhausted' }, { strategy: 'REFETCH_FREE', reason: 'abandoned' }] };
  const g = GT.groupTerminalCandidates([row], new Map([[row.reviewKey, rows]]));
  assert.equal(g.owner.NOT_FINDABLE.length, 1);
  assert.ok(g.owner.NOT_FINDABLE[0].evidence.some((e) => /owner rule 2026-12-11/.test(e)));
});

test('BRO-8949: host-config tier skips are settled, a missing Bright Data token still waits', () => {
  assert.ok(!PERMANENT_SKIPS.test('no_free_tier')); // ship-check: an empty free chain can mean missing cookies
  assert.ok(PERMANENT_SKIPS.test('paid_tier_host_skipped'));
  assert.ok(!PERMANENT_SKIPS.test('no_paid_tier'));
  const base = { gapClass: 'TRUNCATED_OTHER', recency: 'historic', strategy: null };
  assert.equal(openDisposition({ ...base, skipped: [{ strategy: 'PAID_FETCH', reason: 'paid_tier_host_skipped' }, { strategy: 'URL_FIND', reason: 'route_exhausted' }] }).disposition, 'given_up_historic');
  assert.equal(openDisposition({ ...base, skipped: [{ strategy: 'REFETCH_FREE', reason: 'no_free_tier' }, { strategy: 'URL_FIND', reason: 'route_exhausted' }] }).disposition, 'waiting');
  assert.equal(openDisposition({ ...base, skipped: [{ strategy: 'PAID_FETCH', reason: 'no_paid_tier' }, { strategy: 'URL_FIND', reason: 'route_exhausted' }] }).disposition, 'waiting');
  const { selectStrategy } = require('./gap-strategy-table.js');
  const sel = (o) => selectStrategy({ gapClass: 'TRUNCATED_OTHER', hasUrl: true, hasAdapter: false, recency: 'historic', only: ['PAID_FETCH'], ...o }).skipped.find((k) => k.strategy === 'PAID_FETCH');
  assert.equal(sel({ paidTierOk: false, paidTierHostSkipped: true }).reason, 'paid_tier_host_skipped');
  assert.equal(sel({ paidTierOk: false }).reason, 'no_paid_tier');
  // gap-terminal: host-config skips no longer veto a write-off; a token outage still does
  const cdxErr = { ...allAnswered, WAYBACK_CDX: 'error' };
  const sent = { WAYBACK_CDX: 'WAYBACK_CDX partial: 1/1 queries failed' }; // a lookup really sent
  const rows = [ufE(9, cdxErr), ufE(5, cdxErr), ufE(1, cdxErr)];
  const row = (extra) => ({ reviewKey: 'x-2015/standard--a.json', gapClass: 'TRUNCATED_OTHER', recency: 'historic', strategy: null, outletId: 'standard', url: 'https://x.com/r', skipped: [{ strategy: 'URL_FIND', reason: 'route_exhausted' }, extra] });
  assert.equal(GT.groupTerminalCandidates([row({ strategy: 'REFETCH_FREE', reason: 'no_free_tier' })], new Map([['x-2015/standard--a.json', rows]])).owner.NOT_FINDABLE.length, 0);
  assert.equal(GT.groupTerminalCandidates([row({ strategy: 'PAID_FETCH', reason: 'paid_tier_host_skipped' })], new Map([['x-2015/standard--a.json', rows]])).owner.NOT_FINDABLE.length, 1);
  assert.equal(GT.groupTerminalCandidates([row({ strategy: 'PAID_FETCH', reason: 'no_paid_tier' })], new Map([['x-2015/standard--a.json', rows]])).owner.NOT_FINDABLE.length, 0);
});

test('BRO-8949: a write-off resting on a host Bright Data skip is void once the skip is lifted', () => {
  const review = { showId: null, url: 'https://www.nytimes.com/x', outletId: 'standard' };
  const rec = GT.buildTerminalRecord({ review, reason: 'NOT_FINDABLE', evidence: ['PAID_FETCH: not available (paid_tier_host_skipped)', 'URL_FIND: tried to the end'], decidedBy: 't', approvedBy: 'owner' });
  // nytimes.com carries no brightdata skip: the record must not stand
  assert.equal(GT.validateTerminal({ ...review, textUnrecoverable: rec }, { closureEligible: true }).reason, 'routes_changed');
  const plain = GT.buildTerminalRecord({ review, reason: 'NOT_FINDABLE', evidence: ['URL_FIND: tried to the end'], decidedBy: 't', approvedBy: 'owner' });
  assert.equal(GT.validateTerminal({ ...review, textUnrecoverable: plain }, { closureEligible: true }).valid, true);
});
