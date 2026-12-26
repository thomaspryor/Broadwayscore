// BRO-9228: a transient internal database error should not lose a welcome pick.
import test from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('tsx/cjs/api').register();

for (const { table, code, fails, expectedCalls } of [
  { table: 'seen_unrated', code: 'XX000', fails: false, expectedCalls: 2 },
  { table: 'seen_unrated', code: 'XX000', fails: true, expectedCalls: 2 },
  { table: 'seen_unrated', code: '42501', fails: false, expectedCalls: 1 },
  { table: 'watchlist', code: 'XX000', fails: false, expectedCalls: 1 },
]) test(`${table} ${code}: retry only the intended failure and at most once (persistent=${fails})`, async t => {
  const calls = [];
  const reports = [];
  const client = { auth: {
    getUser: async () => ({ data: { user: { id: 'test-user' } }, error: null }),
    getSession: async () => ({ data: { session: { access_token: 'token' } } }),
  } };
  for (const [key, value] of Object.entries({
    window: { location: { pathname: '/' }, posthog: { capture() {} }, Sentry: { captureException: (...args) => reports.push(args) } },
    fetch: async (_url, init) => {
      calls.push(JSON.parse(init.body));
      return calls.length === 1 || fails
        ? new Response(JSON.stringify({ code, message: 'internal error' }), { status: 500 })
        : new Response(JSON.stringify([{ show_id: 'hamilton-2015' }]), { status: 201 });
    },
  })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
  }
  const originalLoad = Module._load;
  const loader = t.mock.method(Module, '_load', function (name, ...args) {
    if (name === './supabase') return { getSupabaseClient: async () => client };
    return originalLoad.call(this, name, ...args);
  });
  for (const file of ['supabase-rest', 'ugc-analytics']) delete require.cache[require.resolve(`../../src/lib/${file}.ts`)];
  const restPath = '../../src/lib/supabase-rest.ts';
  const rest = require(restPath);
  loader.mock.restore();
  const row = { user_id: 'test-user', show_id: 'hamilton-2015' };
  const result = await rest.supabaseRestInsert(table, row);
  if (expectedCalls === 2 && !fails) assert.deepEqual(result, { data: { show_id: 'hamilton-2015' }, error: null });
  else assert.equal(result.error.code, code);
  assert.deepEqual(calls, Array(expectedCalls).fill(row));
  assert.equal(reports.length, 1);
});
