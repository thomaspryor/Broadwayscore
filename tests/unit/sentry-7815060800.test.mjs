// BRO-7733 / Sentry 7815060800: "UgcError: UGC functions mezzanine-search failed (500)".
// The browser's instrumentedFetch reports every non-2xx Supabase functions
// response to Sentry. The mezzanine-search edge function answered 500 for any
// error from theaterdiary.com's Parse API (5xx, network failure), although its
// own error contract says handled failures are HTTP 200 {ok:false}. A
// third-party outage is handled: it must not be a 500.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findShowsByTitle,
  findProductionsForShow,
  getShow,
  errorOutcome,
} from '../../supabase/functions/mezzanine-search/parse-client.mjs';

async function caughtFrom(t, fetchImpl, call) {
  t.mock.method(globalThis, 'fetch', fetchImpl);
  try {
    await call();
  } catch (e) {
    return e;
  }
  assert.fail('expected the Parse call to throw');
}

const upstream500 = async () => new Response('{"error":"boom"}', { status: 500 });
const upstream503 = async () => new Response('Service Unavailable', { status: 503 });
const networkDown = async () => { throw new TypeError('error sending request for url'); };
const htmlBody = async () => new Response('<html>gateway</html>', { status: 200 });

for (const [name, impl] of [['HTTP 500', upstream500], ['HTTP 503', upstream503], ['network error', networkDown], ['non-JSON 200', htmlBody]]) {
  test(`upstream ${name} becomes a handled 200 {ok:false}, not a 500 that Sentry sees`, async t => {
    for (const call of [
      () => findShowsByTitle('hamilton', 'app', 'tok'),
      () => findProductionsForShow('abc123', 'app', 'tok'),
      () => getShow('abc123', 'app', 'tok'),
    ]) {
      const err = await caughtFrom(t, impl, call);
      t.mock.restoreAll();
      const outcome = errorOutcome(err);
      assert.equal(outcome.status, 200, `${name}: ${err.message}`);
      assert.deepEqual(outcome.body, { ok: false, error: 'upstream_unavailable' });
    }
  });
}

test('upstream auth failure keeps its upstream_auth answer', async t => {
  const err = await caughtFrom(t, async () => new Response('{}', { status: 401 }), () => findShowsByTitle('hamilton', 'app', 'tok'));
  assert.deepEqual(errorOutcome(err), { status: 200, body: { ok: false, error: 'upstream_auth' } });
});

test('our own bugs still answer 500 so they stay visible in Sentry', () => {
  assert.deepEqual(errorOutcome(new Error('rate-limit log insert failed: 500')), { status: 500, body: { ok: false, error: 'internal', details: 'Error: rate-limit log insert failed: 500' } });
  assert.deepEqual(errorOutcome(new TypeError("Cannot read properties of undefined (reading 'objectId')")).status, 500);
});

test('the client has user copy for the new upstream_unavailable code', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  require('tsx/cjs/api').register();
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function (name, ...args) {
    if (name === '@/lib/supabase') return { getSupabaseClient: async () => null };
    return originalLoad.call(this, name, ...args);
  };
  try {
    const { MEZZANINE_SEARCH_ERROR_COPY } = require('../../src/lib/mezzanine-search.ts');
    assert.match(MEZZANINE_SEARCH_ERROR_COPY.upstream_unavailable, /wider catalog/);
  } finally {
    Module._load = originalLoad;
  }
});

// Review follow-up: a Parse 4xx (other than 401/403/429) means OUR request was bad, so it stays a 500.
test('a Parse 400 is our bug and stays a 500; a 429 is an outage', async t => {
  const bad = await caughtFrom(t, async () => new Response('{"error":"bad"}', { status: 400 }), () => findShowsByTitle('x', 'app', 'tok'));
  t.mock.restoreAll();
  assert.equal(errorOutcome(bad).status, 500);
  const limited = await caughtFrom(t, async () => new Response('{}', { status: 429 }), () => findShowsByTitle('x', 'app', 'tok'));
  assert.equal(errorOutcome(limited).status, 200);
});

// BRO-7806: the handled-200 outage must still leave a countable trace (a PostHog event).
test('both search entry points count upstream outages, and only outages', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  require('tsx/cjs/api').register();
  const Module = require('node:module');
  const originalLoad = Module._load;
  let response;
  const events = [];
  Module._load = function (name, ...args) {
    if (name === '@/lib/supabase') return { getSupabaseClient: async () => ({ functions: { invoke: async () => ({ data: response, error: null }) } }) };
    if (name === '@/lib/ugc-analytics') return { trackUgc: (event, props) => events.push([event, props]) };
    return originalLoad.call(this, name, ...args);
  };
  try {
    // An earlier test loaded the module with a different mock set: load it fresh.
    delete require.cache[require.resolve('../../src/lib/mezzanine-search.ts')];
    const { searchMezzanineCatalog, resolveMezzanineShow } = require('../../src/lib/mezzanine-search.ts');
    for (const call of [() => searchMezzanineCatalog('hamilton'), () => resolveMezzanineShow('abc123')]) {
      for (const error of ['upstream_unavailable', 'upstream_auth']) {
        events.length = 0;
        response = { ok: false, error };
        await assert.rejects(call());
        assert.deepEqual(events, [['mezzanine_upstream_unavailable', { error }]]);
      }
      for (const error of ['rate_limited', 'invalid_query', 'internal']) {
        events.length = 0;
        response = { ok: false, error };
        await assert.rejects(call());
        assert.deepEqual(events, [], `${error} is not an upstream outage`);
      }
      events.length = 0;
      response = { ok: true, candidates: [] };
      assert.deepEqual(await call(), []);
      assert.deepEqual(events, []);
    }
  } finally {
    Module._load = originalLoad;
  }
});
