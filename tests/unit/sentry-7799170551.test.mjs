import test from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('tsx/cjs/api').register();

test('watchlist user foreign key failure recovers the stale session', async t => {
  const calls = { signOut: [], cleared: 0, events: [] };
  const client = { auth: {
    getUser: async () => ({ data: { user: { id: 'deleted-user' } }, error: null }),
    getSession: async () => ({ data: { session: { access_token: `x.${Buffer.from(JSON.stringify({ sub: 'deleted-user' })).toString('base64url')}.y` } } }),
    signOut: async options => calls.signOut.push(options),
  } };
  const previousWindow = globalThis.window;
  globalThis.window = { dispatchEvent: event => calls.events.push(event.type) };
  t.after(() => { if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow; });
  const originalLoad = Module._load;
  const loader = t.mock.method(Module, '_load', function (name, ...args) {
    if (name === './supabase') return { getSupabaseClient: async () => client };
    if (name === './deferred-auth') return { clearPendingAction: () => calls.cleared++ };
    if (name === './ugc-analytics') return {
      // BRO-8031: the missing-profile repair of a deleted auth user fails on profiles_id_fkey, which signs the user out.
      instrumentedFetch: async (url) => new Response(JSON.stringify(String(url).includes('/rest/v1/profiles') ? {
        code: '23503',
        message: 'insert or update on table "profiles" violates foreign key constraint "profiles_id_fkey"',
        details: 'Key (id)=(deleted-user) is not present in table "users".',
      } : {
        code: '23503',
        message: 'insert or update on table "watchlist" violates foreign key constraint "watchlist_user_id_fkey"',
        details: 'Key (user_id)=(deleted-user) is not present in table "profiles".',
      }), { status: 409 }),
      reportUgcError: () => {},
    };
    return originalLoad.call(this, name, ...args);
  });
  const path = require.resolve('../../src/lib/supabase-rest.ts');
  delete require.cache[path];
  const rest = require(path);
  loader.mock.restore();

  const result = await rest.supabaseRestInsert('watchlist', { user_id: 'deleted-user', show_id: 'hamilton-2015' });
  assert.equal(result.error.code, 'account_gone');
  assert.deepEqual(calls.signOut, [{ scope: 'local' }]);
  assert.equal(calls.cleared, 1);
  assert.deepEqual(calls.events, [rest.ACCOUNT_GONE_EVENT]);
});

// BRO-9247: the 2026-12-09 events came from a build that already had the
// BRO-8031 repair, yet one user's every "add to To See" failed. The repair was
// gated on the detail line naming "profiles"; a 23503 on watchlist_user_id_fkey
// (which references profiles(id) in prod) with no matching detail line skipped
// it. Such a failure must get the repair and the retry, and stay out of Sentry.
function loadRest(t, { responses, calls }) {
  const sub = 'live-user';
  const client = { auth: {
    getUser: async () => ({ data: { user: { id: sub } }, error: null }),
    getSession: async () => ({ data: { session: { user: { id: sub, user_metadata: {} }, access_token: `x.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.y` } } }),
    signOut: async options => calls.signOut.push(options),
  } };
  const previousWindow = globalThis.window;
  globalThis.window = { dispatchEvent: event => calls.events.push(event.type) };
  t.after(() => { if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow; });
  const originalLoad = Module._load;
  const loader = t.mock.method(Module, '_load', function (name, ...args) {
    if (name === './supabase') return { getSupabaseClient: async () => client };
    if (name === './deferred-auth') return { clearPendingAction: () => {} };
    if (name === './ugc-analytics') return {
      instrumentedFetch: async (url) => {
        const u = String(url);
        calls.urls.push(u.replace(/^.*\/rest\/v1\//, ''));
        const next = responses.shift();
        return next ? new Response(JSON.stringify(next.body), { status: next.status }) : new Response('[{"id":"w1"}]', { status: 201 });
      },
      reportUgcError: (op, info) => calls.reports.push(`${op}|${info.code}`),
    };
    return originalLoad.call(this, name, ...args);
  });
  const path = require.resolve('../../src/lib/supabase-rest.ts');
  delete require.cache[path];
  const rest = require(path);
  loader.mock.restore();
  return rest;
}

const WATCHLIST_FK = 'insert or update on table "watchlist" violates foreign key constraint "watchlist_user_id_fkey"';

for (const [label, details] of [['no detail line', undefined], ['null detail', null], ['generic RLS detail', 'Key is not present in table "profiles".']]) {
  test(`watchlist 23503 with ${label} repairs the profile and the retry saves (BRO-9247)`, async t => {
    const calls = { signOut: [], events: [], urls: [], reports: [] };
    const body = details === undefined ? { code: '23503', message: WATCHLIST_FK } : { code: '23503', message: WATCHLIST_FK, details };
    const rest = loadRest(t, { responses: [{ status: 409, body }], calls });
    const result = await rest.supabaseRestInsert('watchlist', { user_id: 'live-user', show_id: 'hamilton-2015' });
    assert.equal(result.error, null, 'the retry after the repair saved the show');
    assert.deepEqual(calls.urls, ['watchlist', 'profiles?on_conflict=id', 'watchlist']);
    assert.deepEqual(calls.signOut, [], 'a live user is not signed out');
  });
}

test('watchlist 23503 whose detail names another table is not treated as a missing profile (BRO-8031 exclusion kept)', async t => {
  const calls = { signOut: [], events: [], urls: [], reports: [] };
  const rest = loadRest(t, { responses: [{ status: 409, body: { code: '23503', message: WATCHLIST_FK, details: 'Key (user_id)=(live-user) is not present in table "users".' } }], calls });
  const result = await rest.supabaseRestInsert('watchlist', { user_id: 'live-user', show_id: 'hamilton-2015' });
  assert.equal(result.error.code, '23503');
  assert.deepEqual(calls.urls, ['watchlist'], 'no profile repair attempted');
});

test('the Dec 9 shape stays out of Sentry and records the referenced table (BRO-9247)', async () => {
  const { sentryWorthy } = require('../../src/lib/ugc-analytics.ts');
  const { fkReferencedTable } = require('../../src/lib/missing-profile.ts');
  assert.equal(sentryWorthy('insert watchlist', { code: '23503', message: WATCHLIST_FK, status: 409, details: null }), false);
  assert.equal(sentryWorthy('insert watchlist', { code: '23503', message: WATCHLIST_FK, status: 409, details: 'Key (user_id)=(u) is not present in table "users".' }), true);
  assert.equal(sentryWorthy('insert watchlist', { code: '23503', message: 'insert or update on table "watchlist" violates foreign key constraint "watchlist_show_id_fkey"', status: 409, details: null }), true, 'non-user FKs stay visible');
  assert.equal(fkReferencedTable('Key (user_id)=(3f2b) is not present in table "profiles".'), 'profiles');
  assert.equal(fkReferencedTable(null), null);
});

test('detail-less 23503 on an auth.users FK or the delete direction is not a missing profile (BRO-9247 review)', () => {
  const { isMissingProfileFk, fkReferencedTable } = require('../../src/lib/missing-profile.ts');
  assert.equal(isMissingProfileFk({ code: '23503', message: 'insert or update on table "score_calls" violates foreign key constraint "score_calls_user_id_fkey"', details: null }), false);
  assert.equal(isMissingProfileFk({ code: '23503', message: 'update or delete on table "profiles" violates foreign key constraint "watchlist_user_id_fkey" on table "watchlist"', details: null }), false);
  assert.equal(isMissingProfileFk({ code: '23503', message: WATCHLIST_FK, details: 'Key (user_id)=(u) is not present in table "profiles".' }), true);
  // A key value containing the phrase cannot spoof the table: the match is anchored to the line end.
  assert.equal(fkReferencedTable('Key (note)=(is not present in table "profiles") is not present in table "users".'), 'users');
});

test('a retry that still fails reports profile_heal_failed with the server message and returns profile_missing (BRO-9247 review)', async t => {
  const calls = { signOut: [], events: [], urls: [], reports: [] };
  const body = { code: '23503', message: WATCHLIST_FK };
  const rest = loadRest(t, { responses: [{ status: 409, body }, { status: 201, body: {} }, { status: 409, body }], calls });
  const result = await rest.supabaseRestInsert('watchlist', { user_id: 'live-user', show_id: 'hamilton-2015' });
  assert.equal(result.error.code, 'profile_missing');
  assert.deepEqual(calls.urls, ['watchlist', 'profiles?on_conflict=id', 'watchlist'], 'one repair, one retry, no loop');
  assert.deepEqual(calls.reports, ['insert watchlist|profile_heal_failed']);
});
