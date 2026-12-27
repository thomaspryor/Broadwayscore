import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { summarizeSurfaces, fetchSurfaceBreakdown, formatSurfaceText } = require('./affiliate-surfaces');
const { getAffiliateStats } = require('./affiliate-stats');
const { buildAffiliateReportHtml, formatUsd } = require('./affiliate-email');

const action = (extra = {}) => ({ SubId1: 'visitor-a', CampaignName: 'TodayTix',
  ReferringDate: '2026-12-02T12:00:00Z', EventDate: '2026-12-08T12:00:00Z',
  State: 'APPROVED', Amount: '100.00', Payout: '5.00', ...extra });
const click = (extra = {}) => ({ distinct_id: 'visitor-a', platform: 'TodayTix',
  timestamp: '2026-12-02T12:00:00Z', page_type: 'showtimes', ...extra });
const bucket = (result, surface) => result.rows.find(r => r.surface === surface);

// RULE21: import the production join, transport, orchestrator and renderers.
test('last same-visitor, same-platform click at or before referral wins, not purchase time', () => {
  const result = summarizeSurfaces([action()], [
    click({ timestamp: '2026-12-01T12:00:00Z', page_type: 'guide' }),
    click({ timestamp: '2026-12-03T12:00:00Z', page_type: 'show' }),
    click({ platform: 'Ticketmaster', page_type: 'browse' }),
    click({ distinct_id: 'someone-else', page_type: 'comparison' }),
    click({ timestamp: '2026-12-02T04:00:00-08:00' }),
  ]);
  assert.equal(bucket(result, 'showtimes').commission, 5);
  assert.equal(bucket(result, 'showtimes').commissionShare, 1);
  assert.equal(bucket(result, 'show').conversions, 0);
  assert.equal(bucket(result, 'guide').conversions, 0);
});

test('each order has its own referral cutoff; zero payout sales count; reversals do not', () => {
  const result = summarizeSurfaces([
    action({ ReferringDate: '2026-12-01T12:00:00Z' }), action(),
    action({ State: 'PENDING', Payout: '0' }),
    action({ State: 'REVERSED', Amount: '900', Payout: '-45' }),
  ], [click(), click({ timestamp: '2026-11-30T10:00:00Z', page_type: 'guide' })]);
  assert.equal(bucket(result, 'guide').conversions, 1);
  assert.equal(bucket(result, 'showtimes').conversions, 2);
  assert.equal(bucket(result, 'showtimes').revenue, 200);
  assert.equal(result.excludedReversed, 1);
  assert.equal(result.rows.reduce((sum, r) => sum + r.commission, 0), 10);
  assert.equal(result.rows.reduce((sum, r) => sum + r.revenue, 0), 300);
  assert.equal(result.rows.reduce((sum, r) => sum + r.commissionShare, 0), 1);
});

test('missing ID, unmatched, absent referral and unknown page types stay distinct', () => {
  const result = summarizeSurfaces([
    action({ SubId1: '' }), action({ SubId1: 'missing' }),
    action({ ReferringDate: null }), action({ ReferringDate: 'invalid' }),
    action({ CampaignName: 'Different platform' }), action(),
  ], [click({ page_type: '' }), click({ timestamp: '2026-12-01T00:00:00Z', page_type: 'guide' })]);
  assert.equal(bucket(result, 'no_visitor_id').conversions, 1);
  assert.equal(bucket(result, 'unmatched').conversions, 4);
  assert.equal(bucket(result, 'unknown_page_type').conversions, 1);
  assert.equal(bucket(result, 'app').conversions, 0);
  assert.equal(bucket(result, 'guide').conversions, 0, 'do not fall back to an older known surface');
  assert.ok(!JSON.stringify(result).includes('visitor-a'), 'no raw identifiers in report');
});

test('every supported surface, platform casing and unsuffixed UTC timestamps', () => {
  for (const page_type of ['show', 'showtimes', 'guide', 'app', 'comparison', 'browse', 'lottery', 'rush', 'discount-tickets']) {
    const result = summarizeSurfaces([action({ CampaignName: 'TODAYTIX' })], [click({ page_type, timestamp: '2026-12-02 12:00:00' })]);
    assert.equal(bucket(result, page_type).conversions, 1);
  }
  const empty = summarizeSurfaces([], []);
  assert.equal(bucket(empty, 'no_visitor_id').conversions, 0);
  assert.ok(empty.rows.every(r => r.commissionShare === null));
});

function credentials(t) {
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  process.env.POSTHOG_PERSONAL_API_KEY = 'test';
  process.env.POSTHOG_PROJECT_ID = 'test';
}
const response = (results, more = {}) => ({ ok: true, status: 200, data: { results, ...more } });

test('fetch covers history before report window, escapes IDs and pages to completion', async t => {
  credentials(t);
  const id = "visitor'\\test";
  const queries = [];
  const result = await fetchSurfaceBreakdown([action({ SubId1: id })], async (url, opts) => {
    const query = JSON.parse(opts.body).query.query;
    queries.push(query);
    assert.match(query, /event = 'ticket_click'/);
    assert.match(query, /LIMIT 1000/);
    assert.doesNotMatch(query, /OFFSET/); // PostHog rejects OFFSET with a personal key (HTTP 400)
    assert.ok(query.includes("visitor\\'\\\\test"));
    assert.match(query, /timestamp <= toDateTime64\('2026-12-02T12:00:00.999Z', 6, 'UTC'\)/);
    assert.doesNotMatch(query, /timestamp >=|REAL_USERS/);
    if (queries.length === 1) return response(Array.from({ length: 1000 }, (_, i) => [id, 'Ticketmaster', '2026-12-02T12:00:00Z', 'show', `u-${String(i).padStart(4, '0')}`]));
    return response([[id, 'TodayTix', '2026-10-01T00:00:00Z', 'guide', 'u-x']]);
  });
  assert.equal(queries.length, 2);
  assert.match(queries[1], /timestamp < toDateTime64\('2026-12-02T12:00:00Z', 6, 'UTC'\) OR \(timestamp = toDateTime64\('2026-12-02T12:00:00Z', 6, 'UTC'\) AND toString\(uuid\) < 'u-0999'\)/);
  assert.equal(bucket(result, 'guide').conversions, 1);
});

test('missing IDs and reversed-only orders require no PostHog request', async () => {
  const result = await fetchSurfaceBreakdown([action({ SubId1: '' }), action({ State: 'REVERSED' })], () => assert.fail('unexpected fetch'));
  assert.equal(bucket(result, 'no_visitor_id').conversions, 1);
  assert.equal(result.excludedReversed, 1);
});

test('failed, malformed, asynchronous and truncated queries fail visibly', async t => {
  credentials(t);
  for (const bad of [
    { ok: false, status: 503 }, response(null), response([['bad']]), response([['a', 'b', 'c', 'd']]),
    response([], { error: 'bad' }),
    response([], { is_cached: false, query_status: { complete: false } }),
    response([], { query_status: { complete: false } }),
  ]) await assert.rejects(fetchSurfaceBreakdown([action()], async () => bad), /PostHog surface attribution/);
  let calls = 0;
  await assert.rejects(fetchSurfaceBreakdown([action()], async () => { calls++; return response(Array.from({ length: 1000 }, (_, i) => ['v', 'TodayTix', '2026-01-01T00:00:00Z', 'show', `u${i}`])); }), /pagination limit/);
  assert.equal(calls, 20);
});

test('weekly stats wire attribution into both report formats without changing totals', async t => {
  credentials(t);
  process.env.IMPACT_ACCOUNT_SID = 'test';
  process.env.IMPACT_AUTH_TOKEN = 'test';
  delete process.env.PARTNERIZE_APP_KEY;
  const actions = [action(), action({ SubId1: '' }), action({ State: 'REVERSED', Payout: '-5' })];
  let surfaceCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    let data;
    if (String(url).includes('Actions.json')) data = { Actions: actions };
    else {
      const query = JSON.parse(opts.body).query.query;
      if (query.includes('properties.page_type')) {
        surfaceCalls++;
        data = { results: [['visitor-a', 'TodayTix', '2026-12-02T12:00:00Z', 'showtimes', 'u-1']] };
      } else data = { results: query.includes('GROUP BY platform') ? [['TodayTix', 20]] : [[100, 50, 20]] };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(data) };
  });
  const opts = { days: 7, now: new Date('2026-12-09T12:00:00Z') };
  const baseline = await getAffiliateStats(opts);
  assert.equal(surfaceCalls, 0);
  const stats = await getAffiliateStats({ ...opts, includeSurfaces: true });
  assert.equal(surfaceCalls, 1);
  assert.deepEqual(stats.totals, baseline.totals);
  assert.equal(bucket(stats.surfaceBreakdown, 'showtimes').commission, 5);
  const html = buildAffiliateReportHtml(stats);
  const text = formatSurfaceText(stats.surfaceBreakdown, formatUsd);
  for (const output of [html, text]) {
    assert.match(output, /By site surface/);
    assert.match(output, /Showtimes/);
    assert.match(output, /No visitor id/);
    assert.match(output, /50.0%/);
    assert.match(output, /Excluded reversed actions: 1/);
    assert.match(output, /Partnerize is not included/);
    assert.doesNotMatch(output, /visitor-a/);
  }
});

test('missing PostHog credentials marks attribution unavailable, not unmatched revenue', async t => {
  credentials(t);
  delete process.env.POSTHOG_PERSONAL_API_KEY;
  process.env.IMPACT_ACCOUNT_SID = 'test';
  process.env.IMPACT_AUTH_TOKEN = 'test';
  delete process.env.PARTNERIZE_APP_KEY;
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ Actions: [action()] }) }));
  const stats = await getAffiliateStats({ includeSurfaces: true });
  assert.deepEqual(stats.surfaceBreakdown, { unavailable: true });
  assert.equal(stats.errors[0].provider, 'posthog-surfaces');
  assert.equal(stats.totals.commission, 5);
  assert.match(buildAffiliateReportHtml(stats), /UNAVAILABLE/);
  assert.match(formatSurfaceText(stats.surfaceBreakdown, formatUsd), /UNAVAILABLE/);
});

test('click in the same second as a whole-second ReferringDate is matched (Impact truncates ms)', () => {
  const result = summarizeSurfaces(
    [action({ SubId1: 'v1', ReferringDate: '2026-10-14T10:50:20-07:00' })],
    [{ distinct_id: 'v1', platform: 'TodayTix', timestamp: '2026-10-14T17:50:20.776000Z', page_type: 'showtimes' }],
  );
  assert.equal(bucket(result, 'showtimes').conversions, 1);
  assert.equal(bucket(result, 'unmatched').conversions, 0);
});

test('click a full second after the referral is still not credited', () => {
  const result = summarizeSurfaces(
    [action({ SubId1: 'v1', ReferringDate: '2026-10-14T10:50:20-07:00' })],
    [{ distinct_id: 'v1', platform: 'TodayTix', timestamp: '2026-10-14T17:50:21.000000Z', page_type: 'showtimes' }],
  );
  assert.equal(bucket(result, 'unmatched').conversions, 1);
});

// BRO-9150: app-tagged actions get their own row and are never joined to web clicks.
test('subId3=ios-app actions land in iPhone app, not Unmatched', () => {
  const { summarizeSurfaces } = require('./affiliate-surfaces.js');
  const r = summarizeSurfaces([
    { CampaignName: 'TodayTix', SubId1: 'app-user', SubId3: 'ios-app', ReferringDate: '2026-12-10T10:00:00Z', Amount: '100', Payout: '5' },
    { CampaignName: 'TodayTix', SubId1: 'web-user', ReferringDate: '2026-12-10T10:00:00Z', Amount: '50', Payout: '2' },
  ], [{ distinct_id: 'app-user', platform: 'TodayTix', page_type: 'show', timestamp: '2026-12-10T09:00:00Z' }]);
  const row = k => r.rows.find(x => x.surface === k);
  assert.equal(row('ios_app').conversions, 1);
  assert.equal(row('show').conversions, 0, 'app action must not join a web click');
  assert.equal(row('unmatched').conversions, 1);
});
