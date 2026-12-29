// Synthetic partners only. No live calls, credentials, sales or messages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { build, query, windowFor } = require('./ceo-dashboard/ticket-entry');
const { REAL_USERS_WHERE } = require('./posthog-query');
const { save } = require('./ceo-dashboard/ticket-entry-save');
const DAY = 86400000;
const now = Date.parse('2026-12-30T11:00Z');
const { start, end } = windowFor(now);
const at = i => start + i * DAY + 3600000;
const iso = ms => new Date(ms).toISOString();
const id = 'private-browser-01';
const tap = (ms, overrides = {}) => [ms, overrides.seller ?? 'seller', overrides.partner ?? 1, overrides.route ?? 1, overrides.uuid || 'tap-' + ms];
const order = (i = 0, changes = {}) => ({
  Id: 'private-action-' + i, EventDate: iso(at(i) + 30000), ReferringDate: iso(at(i)),
  State: 'APPROVED', Payout: '2.25', SubId1: id, CampaignName: '  SELLER  ', ...changes,
});
function fixture(all = [order()], visits = [[0, 2, [tap(at(0) + 777)]]]) {
  const rows = Array.from({ length: 63 }, (_, i) => [iso(at(i)).slice(0, 10), 0, '', at(i), 0, '[]']);
  for (const [i, g, taps, first = at(i) - 9000] of visits) {
    rows.push([iso(at(i)).slice(0, 10), g, taps.length ? id : '', first, taps.length, JSON.stringify(taps)]);
  }
  for (const row of rows) row.push(rows.length);
  return { now, queryFull: async () => ({ results: rows }), fetchRange: async () => all };
}
const run = (...args) => build(fixture(...args));
const skip = async (reason, a, visits) => {
  const report = await run([order(0, a)], visits);
  assert.equal(report.coverage[reason], 1, reason);
  assert.equal(report.coverage.assigned, 0);
};

test('UTC Monday windows across time changes, exact routes, click rivals and row reconciliation', () => {
  assert.equal(iso(start), '2026-10-26T00:00:00.000Z');
  assert.equal(iso(end), '2026-12-28T00:00:00.000Z');
  assert.deepEqual(windowFor(end), { start, end });
  const q = query({ start, end });
  assert.ok(q.includes(REAL_USERS_WHERE));
  assert.match(q, /argMinIf\(route,tuple\(ts,uid\)/);
  assert.match(q, /event='ticket_click' OR \(event='\$pageview'/);
  assert.match(q, /is_affiliate=true/);
  assert.match(q, /route=lastRoute.*AND eligibleDevice/);
  assert.match(q, /google\[\.\].*\$'/);
  assert.equal(q.match(/entry IN /g).length, 6);
  assert.match(q, /count\(\) OVER \(\)/);
  assert.match(q, /LIMIT 50000$/);
});

test('one action across overlapping pages, one visit across repeated orders, whole-second slack', async () => {
  const r = await run([order(), order(), order(0, { Id: 'second-action', State: 'PENDING' })]);
  assert.equal(r.totalActions, 2);
  assert.equal(r.coverage.assigned, 2);
  const p = r.earlier.offBroadway;
  assert.equal(p.entries, 1);
  assert.equal(p.withPartnerClick, 1);
  assert.equal(p.withPositiveOrder, 1);
  assert.equal(p.approved, 1);
  assert.equal(p.approvedCents, null);
  assert.equal(p.pending, 1);
  assert.equal(r.earlier.otherGoogle.entries, 28);
  assert.doesNotMatch(JSON.stringify(r), /private-|SELLER|tap-|action-|seller|225|https:/);
});

test('the latest candidate wins before eligibility, with no rescue by a better earlier click', async () => {
  const clicks = t => [[0, 1, [tap(at(0) - 8000), t]]];
  await skip('notPartner', {}, clicks(tap(at(0), { partner: 0 })));
  await skip('routeMismatch', {}, clicks(tap(at(0), { route: 0 })));
  await skip('ambiguous', {}, [[0, 1, [tap(at(0)), tap(at(0) + 20)]]]);
  await skip('stale', {}, [[0, 1, [tap(at(0) - 120001)], at(0) - 122000]]);
  await skip('outsideVisit', {}, [[0, 1, [tap(at(0))], at(0) - 1800001]]);
  await skip('outsideVisit', {}, [[0, 1, [tap(at(0))], at(0) + 1]]);
  await skip('unmatched', { ReferringDate: iso(at(0) + 50) });
  await skip('unmatched', { CampaignName: 'different' });
  await skip('unmatched', { SubId1: 'another' });
  await skip('notGoogle', {}, [[0, -1, [tap(at(0))], 0]]);
  await skip('missingVisitor', { SubId1: 'anonymous' });
  await skip('missingReferral', { ReferringDate: null });
  await skip('app', { SubId3: 'ios-app' });
  await skip('late', { EventDate: iso(at(0) + 7 * DAY + 777) });
  await skip('outOfOrder', { EventDate: iso(at(0) - 1000) });
  const multi = await run([order()], clicks(tap(at(0), { seller: 'different' })));
  assert.equal(multi.earlier.highestRated.approved, 1);
});

test('credit the click cohort, segregate provisional week, states, zero, reversals and amounts', async () => {
  const days = [0, 1, 2, 3, 27, 28, 29, 30, 55, 56, 62];
  const orders = days.map(i => order(i, { State: ({ 28: 'REVERSED', 29: 'future', 55: 'PENDING' })[i] || 'LOCKED',
    Payout: i === 30 ? '0' : '1.01', EventDate: iso(at(i) + (i === 27 || i === 55 ? 6 * DAY : 5000)) }));
  orders.push(order(63), order(-1));
  const report = await run(orders, days.map(i => [i, 6, [tap(at(i))]]));
  assert.equal(report.totalActions, days.length);
  assert.equal(report.earlier.teenGuide.lockedCents, 505);
  for (const key of ['reversed', 'unknownState', 'nonPositive', 'pending', 'withPositiveOrder']) {
    assert.equal(report.recent.teenGuide[key], 1, key);
  }
  assert.equal(report.provisional.teenGuide.locked, 2);
  assert.equal(report.provisional.teenGuide.lockedCents, null);
});

test('fail closed on missing or malformed analytics, hidden limits, repeated events or bad time', async () => {
  for (const x of ['hasMore', 'has_more', 'next', 'is_partial', 'error', 'truncated']) {
    const input = fixture(), response = await input.queryFull();
    await assert.rejects(build({ ...input, queryFull: async () => ({ ...response, [x]: true }) }));
  }
  for (const query_status of [{ complete: false }, { error: 'incomplete' }, { failed: true }]) {
    const input = fixture(), response = await input.queryFull();
    await assert.rejects(build({ ...input, queryFull: async () => ({ ...response, query_status }) }));
  }
  for (const edit of [r => r.pop(), r => r.fill([]), r => { r[0][3] += DAY; },
    r => { r[1][0] = r[2][0]; r[1][3] += DAY; }, r => { r.at(-1)[4]++; },
    r => { r.at(-1)[1] = 7; }, r => { r.at(-1)[5] = '{'; }]) {
    const input = fixture();
    edit((await input.queryFull()).results);
    await assert.rejects(build(input));
  }
  await assert.rejects(run(undefined, [[0, 5, [tap(at(0)), tap(at(0))]]]));
  await assert.rejects(run(undefined, [[0, 5, [tap(at(0))]], [0, 1, [tap(at(0) + 10)]]]));
  await assert.rejects(build({ ...fixture(), queryFull: async () => ({ results: Array(50000) }) }));
});

test('missing inputs, invalid orders and incomplete or conflicting pages cannot be saved', async () => {
  for (const bad of [[], [order(), order(0, { Payout: '3' })], [order(63)], Array(100).fill(order()),
    ...['Id', 'EventDate', 'Payout'].map(k => [order(0, { [k]: '' })]),
    [order(0, { Currency: 'EUR' })], [order(0, { Payout: '3 dollars' })], [order(0, { ReferringDate: 'unknown' })]]) {
    await assert.rejects(run(bad));
  }
  const calls = [];
  await build({ ...fixture(), fetchRange: async (from, to) => { calls.push([+from, +to]); return [order()]; } });
  assert.deepEqual(calls, [[start, start + 30 * DAY], [start + 30 * DAY, start + 60 * DAY], [start + 60 * DAY, end]]);
});

function repo({ privateRepo = true, failOnce = false, drift = false, disableWrite = false } = {}) {
  const puts = [];
  let current;
  const path = 'analytics/ticket-entry.json', name = 'thomaspryor/broadway-scorecard-data';
  const root = 'https://api.github.com/repos/' + name;
  const request = async (url, options) => {
    assert.equal(options.redirect, 'error');
    if (url === root) return Response.json({ private: privateRepo, full_name: name, default_branch: 'main' });
    if (options.method === 'PUT') {
      assert.ok(!disableWrite);
      assert.equal(url, root + '/contents/' + path);
      const body = JSON.parse(options.body);
      assert.equal(body.branch, 'main');
      puts.push(body);
      if (failOnce && puts.length === 1) {
        if (drift) current = 'b2xk';
        return new Response(null, { status: 409 });
      }
      current = body.content;
      return Response.json({});
    }
    assert.equal(url, root + '/contents/' + path + '?ref=main');
    return current ? Response.json({ type: 'file', encoding: 'base64', content: current,
      sha: 'a'.repeat(40), path }) : new Response(null, { status: 404 });
  };
  return { puts, request };
}

test('one private aggregate, readback, retry on unrelated change only, idempotent', async () => {
  const r = await run();
  const ok = repo({ failOnce: true });
  await save(r, 'dummy', ok.request);
  await save(r, 'dummy', ok.request);
  assert.equal(ok.puts.length, 2);
  assert.deepEqual(JSON.parse(Buffer.from(ok.puts[1].content, 'base64')), r);
  const publicRepo = repo({ privateRepo: false });
  await assert.rejects(save(r, 'dummy', publicRepo.request));
  assert.equal(publicRepo.puts.length, 0);
  const conflict = repo({ failOnce: true, drift: true });
  await assert.rejects(save(r, 'dummy', conflict.request));
  assert.equal(conflict.puts.length, 1);
});

test('unexpected fields, values and unsuppressed tiny payouts stay off the network', async () => {
  let called = false;
  for (const change of [r => { r.raw = 'no'; }, r => { r.recent.prices.extra = id; },
    r => { r.earlier.offBroadway.approvedCents = 225; }, r => { r.recent.prices.entries = id; },
    r => { r.start = 'today'; }, r => { r.totalActions++; }]) {
    const report = await run(); change(report);
    await assert.rejects(save(report, 'dummy', () => { called = true; }));
  }
  assert.equal(called, false);
});

test('manual main opt-in cannot touch the normal dashboard, emails or scheduled queue', () => {
  const workflow = require('yaml').parse(readFileSync('.github/workflows/ceo-dashboard.yml', 'utf8'));
  const job = workflow.jobs['ticket-entry'];
  const input = workflow.on.workflow_dispatch.inputs.ticket_entry_report;
  assert.equal(input.type, 'boolean');
  assert.equal(input.default, false);
  assert.equal(job.if, "github.event_name == 'workflow_dispatch' && inputs.ticket_entry_report && inputs.redispatched != 'true' && github.ref == 'refs/heads/main'");
  assert.equal(workflow.jobs.build.if, "github.event_name != 'workflow_dispatch' || !inputs.ticket_entry_report");
  assert.match(workflow.concurrency.group, /inputs.ticket_entry_report && 'ceo-ticket-entry' \|\| 'ceo-dashboard'/);
  assert.doesNotMatch(JSON.stringify(job), /RESEND|MAIL|notify|upload-artifact|ceo-dashboard\.json|build-ceo|SUPABASE|GOOGLE_INDEXING/);
  const [gather, publish] = job.steps.filter(s => s.run);
  assert.deepEqual(Object.keys(gather.env).sort(), ['IMPACT_ACCOUNT_SID', 'IMPACT_AUTH_TOKEN', 'POSTHOG_PERSONAL_API_KEY', 'POSTHOG_PROJECT_ID']);
  assert.deepEqual(Object.keys(publish.env), ['REVIEW_TEXTS_TOKEN']);
  assert.match(gather.run, /ticket-entry\.js --collect$/);
  assert.match(publish.run, /ticket-entry-save\.js --save$/);
  assert.match(JSON.stringify(workflow.jobs.build), /build-ceo-dashboard\.js/);
});

test('manual reports do not cover up a missed or failing dashboard refresh', () => {
  const { redispatchRunTitle, lastRunCreatedAt } = require('./re-dispatcher');
  const raw = readFileSync('.github/workflows/ceo-dashboard.yml', 'utf8');
  const workflow = require('yaml').parse(raw);
  const partial = 'Ticket entry comparison (partial drill)';
  assert.equal(workflow['run-name'], "${{ github.event_name == 'workflow_dispatch' && inputs.ticket_entry_report && 'Ticket entry comparison (partial drill)' || 'Owner Dashboard' }}");
  const title = redispatchRunTitle(raw);
  assert.equal(title, workflow.name);
  const history = [{ display_title: partial, created_at: iso(at(2)) }, { display_title: title, created_at: iso(at(1)) }];
  assert.equal(lastRunCreatedAt(history, title), iso(at(1)));
  assert.equal(lastRunCreatedAt(history.reverse(), title), iso(at(1)));
});

test('the normal dashboard and the opt-in report use the same order pagination', () => {
  assert.equal(require('./ceo-dashboard/sources').gatherOrders, require('./ceo-dashboard/orders').gatherOrders);
});

test('a quiet slice with no orders does not fail the run; no orders at all does', async () => {
  const input = fixture();
  let calls = 0;
  const report = await build({ ...input, fetchRange: async () => (calls++ ? [] : [order()]) });
  assert.equal(report.totalActions, 1);
  await assert.rejects(build({ ...input, fetchRange: async () => [] }));
});

test('the Android Google app counts as Google', () => {
  assert.match(query({ start, end }), /OR ref='com\.google\.android\.googlequicksearchbox'/);
});
