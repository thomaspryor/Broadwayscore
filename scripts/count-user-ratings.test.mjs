// BRO-9518 acceptance command. Test the shared implementation, not a CLI copy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const { analyzeUserRatings, collectUserRatings, classifyShow } = require('./lib/count-user-ratings.js');
const NOW = Date.parse('2026-12-17T12:00:00Z');
const ago = (days) => new Date(NOW - days * 86400000).toISOString();
const ownerEmails = ['owner@broadwayscorecard.com'];
const users = [
  { id: 'member-a' }, { id: 'member-b', email: null },
  { id: 'owner', email: ownerEmails[0] },
  { id: 'internal', email: 'STAFF@BROADWAYSCORECARD.COM' },
  { id: 'test', email: 'qa@example.com' },
  { id: 'ci', email: 'roundtrip@broadwayscorecard-test.invalid' },
];
const shows = [
  { id: 'open', status: 'open', category: 'broadway' },
  { id: 'preview', status: 'previews', category: 'west-end' },
  { id: 'closed', status: 'closed', category: 'off-broadway' },
  { id: 'future', status: 'upcoming', category: 'tour' },
];
const diaryShows = [{ id: 'diary', status: 'closed' }, { id: 'open', status: 'closed' }];
const row = (id, user_id, show_id, rating, days = 1) => ({ id, user_id, show_id, rating, created_at: ago(days) });

test('counts stars, previews, closed and unmatched separately, with explicit exclusions', () => {
  const reviews = [
    row('r1', 'member-a', 'open', 4), row('r2', 'member-b', 'preview', 3, 8),
    row('r3', 'member-a', 'closed', 5, 31), row('r4', 'member-a', 'diary', 2, 30),
    row('r5', 'member-b', 'missing', 1, 0), row('r6', 'member-b', 'future', 4, 7),
    row('r7', 'member-a', 'open', 2), // multiple viewings are valid rows
    ...['owner', 'internal', 'test', 'ci', 'missing-account'].map((id) => row(id, id, 'open', 5)),
    row('unrated', 'member-a', 'open', 0), row('null', 'member-a', 'open', null),
    row('invalid', 'member-a', 'open', 6),
  ];
  const before = structuredClone({ reviews, users, shows, diaryShows });
  const out = analyzeUserRatings({ reviews, users, shows, diaryShows, ownerEmails, now: NOW });
  assert.equal(out.total.ratings, 7);
  assert.equal(out.total.raters, 2);
  assert.equal(out.total.shows, 6);
  assert.equal(out.total.averageStars, 3);
  assert.equal(out.total.last7Days, 4);
  assert.equal(out.total.last30Days, 6);
  assert.equal(out.total.uniqueUserShowPairs, 6);
  assert.equal(out.total.repeatViewingRatings, 1);
  assert.deepEqual(out.total.starDistribution, { 1: 1, 2: 2, 3: 1, 4: 2, 5: 1 });
  assert.deepEqual(Object.fromEntries(Object.entries(out.byStatus).map(([k, v]) => [k, v.ratings])), {
    open: 3, closed: 2, other: 1, unknown: 1,
  });
  assert.equal(out.byStatus.open.shows, 2, 'current catalog wins over diary catalog');
  assert.equal(out.byStatus.closed.averageStars, 3.5);
  assert.deepEqual(out.excludedRatings, { owner: 1, internal: 1, test: 1, 'ci-test': 1, unknownAccount: 1 });
  assert.equal(out.unratedRows, 2);
  assert.equal(out.invalidRatingRows, 1);
  assert.equal(out.byMarket['west-end'].ratings, 1);
  assert.deepEqual({ reviews, users, shows, diaryShows }, before, 'read-only inputs');
  const json = JSON.stringify(out);
  for (const user of users) {
    assert.ok(!json.includes(`:"${user.id}"`), 'no account identifiers in output');
    if (user.email) assert.ok(!json.includes(user.email), 'no email addresses in output');
  }
});

test('empty cohorts have no average, half stars survive and future dates do not count as recent', () => {
  const out = analyzeUserRatings({ reviews: [row('half', 'member-a', 'open', '0.5', -1)], users, shows, ownerEmails, now: NOW });
  assert.equal(out.total.averageStars, 0.5);
  assert.deepEqual(out.total.starDistribution, { '0.5': 1 });
  assert.equal(out.total.last7Days, 0);
  assert.equal(out.byStatus.closed.ratings, 0);
  assert.equal(out.byStatus.closed.averageStars, null);
  assert.equal(classifyShow({ status: 'announced' }), 'other');
  assert.equal(classifyShow(undefined), 'unknown');
});

test('requires an owner exclusion list and rejects duplicate review IDs', () => {
  assert.throws(() => analyzeUserRatings({ reviews: [], users, shows, ownerEmails: [] }), /owner/i);
  const r = row('same', 'member-a', 'open', 5);
  assert.throws(() => analyzeUserRatings({ reviews: [r, r], users, shows, ownerEmails }), /duplicate review/i);
});

test('collector requests only needed columns, all pages, positive stars and a unique order', async () => {
  const calls = [];
  const batches = [[row('a', 'member-a', 'open', 4)], [row('b', 'member-b', 'closed', 2)], []];
  let page = 0;
  const get = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.startsWith('/auth/v1/admin/users?')) {
      const n = Number(new URL(url, 'https://supabase.invalid').searchParams.get('page'));
      return { users: n === 1 ? [users[0]] : n === 2 ? [users[1]] : [] };
    }
    assert.equal(url, '/rest/v1/reviews?select=id,user_id,show_id,rating,created_at&rating=gt.0&order=id');
    return batches[page++];
  };
  const out = await collectUserRatings({ get, shows, ownerEmails, now: NOW });
  assert.equal(out.total.ratings, 2, 'short pages are not treated as end of table');
  assert.equal(out.byStatus.closed.ratings, 1);
  assert.deepEqual(calls.filter((c) => c.url.startsWith('/rest/')).map((c) => c.options.range), ['0-999', '1-1000', '2-1001']);
  assert.equal(calls.length, 6);
  assert.ok(calls.every((c) => !c.options.body && !c.options.method), 'only the existing GET transport is used');
});

test('collector fails closed on failed, malformed or repeated pages', async () => {
  await assert.rejects(collectUserRatings({ get: async () => { throw new Error('HTTP 403'); }, shows, ownerEmails }), /403/);
  await assert.rejects(collectUserRatings({ get: async () => ({}), shows, ownerEmails }), /users.*array/i);
  await assert.rejects(collectUserRatings({ get: async () => ({ users: [users[0]] }), shows, ownerEmails }), /duplicate account/i);
  await assert.rejects(collectUserRatings({ get: async (url) => url.startsWith('/auth/') ? { users: [] } : {}, shows, ownerEmails }), /reviews.*array/i);
  await assert.rejects(collectUserRatings({ get: async (url) => url.startsWith('/auth/') ? { users: [] } : [row('same', 'member-a', 'open', 5)], shows, ownerEmails }), /duplicate review/i);
});

test('existing account-metrics CLI wires the analysis to GET requests without writes or alerts', async (t) => {
  const originalArgv = process.argv;
  const originalEnv = process.env;
  const originalRead = fs.readFileSync;
  const caller = require.resolve('./account-metrics.js');
  t.after(() => { process.argv = originalArgv; process.env = originalEnv; delete require.cache[caller]; });
  process.argv = [process.execPath, caller, '--user-ratings'];
  process.env = { ...originalEnv, NEXT_PUBLIC_SUPABASE_URL: 'https://supabase.invalid', SUPABASE_SERVICE_ROLE_KEY: 'fixture-only', OWNER_EMAIL: ownerEmails[0], OWNER_EMAILS_FILE: '' };
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (String(file).endsWith('/data/shows.json')) return JSON.stringify({ shows });
    if (String(file).endsWith('/data/diary-shows.json')) return JSON.stringify({ shows: diaryShows });
    if (String(file).endsWith('/analytics/owner-emails.json')) throw new Error('No private fixture');
    return originalRead(file, ...args);
  });
  for (const method of ['mkdirSync', 'writeFileSync', 'appendFileSync']) {
    t.mock.method(fs, method, () => { throw new Error('Read-only analysis must not write'); });
  }
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, method: options.method });
    assert.equal(options.method, 'GET');
    assert.ok(url.startsWith('https://supabase.invalid/'), 'no PostHog or alert requests');
    let data;
    if (url.includes('/auth/')) data = { users: url.includes('page=1&') ? users : [] };
    else {
      assert.ok(url.includes('/rest/v1/reviews?'));
      assert.ok(url.includes('rating=gt.0'));
      data = options.headers.Range === '0-999' ? [row('r1', 'member-a', 'open', 4)] : [];
    }
    return { ok: true, json: async () => data };
  });
  const logs = [];
  t.mock.method(console, 'log', (s) => logs.push(s));
  assert.equal(await require(caller).main(), 0);
  assert.equal(JSON.parse(logs[0]).total.ratings, 1);
  assert.equal(calls.length, 4);
});

test('normal dashboard requests rating values and keeps unrated members activated', async (t) => {
  const originalEnv = process.env;
  const originalRead = fs.readFileSync;
  const caller = require.resolve('./account-metrics.js');
  t.after(() => { process.env = originalEnv; delete require.cache[caller]; });
  process.env = { ...originalEnv, NEXT_PUBLIC_SUPABASE_URL: 'https://supabase.invalid', SUPABASE_SERVICE_ROLE_KEY: 'fixture-only', OWNER_EMAILS_FILE: '' };
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (String(file).endsWith('/analytics/owner-emails.json')) return '[]';
    return originalRead(file, ...args);
  });
  t.mock.method(console, 'log', () => {});
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, 'GET');
    let data = [];
    if (url.includes('/auth/')) {
      data = { users: url.includes('page=1&') ? [{ id: 'rated' }, { id: 'unrated' }] : [] };
    } else if (url.includes('/reviews?')) {
      assert.ok(url.includes('select=user_id,rating&'), 'the real dashboard query must fetch stars');
      data = [{ user_id: 'rated', rating: 4 }, { user_id: 'unrated', rating: 0 }];
    }
    return { ok: true, json: async () => data };
  });
  const out = await require(caller).collectAccounts();
  assert.equal(out.ratings, 1);
  assert.equal(out.withRating, 1);
  assert.equal(out.withSeen, 1);
  assert.equal(out.withAnything, 2);
});
