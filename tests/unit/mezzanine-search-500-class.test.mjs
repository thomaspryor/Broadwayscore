// BRO-8972 class guard: "UgcError: UGC functions mezzanine-search failed (500)"
// came back three times (BRO-7733, BRO-8297, BRO-8961). Each fix covered one
// upstream failure; the 500s kept coming from paths that were still our-bug
// 500s with no cause on the Sentry event. Guards: (1) an expired Parse session
// (HTTP 400 code 209) is the handled upstream_auth answer, (2) null pointers in
// a Parse result cannot throw, (3) every remaining 500 carries `details` so the
// next Sentry event names its cause, (4) index.ts has no bare 500.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { findProductionsForShow, getShow, errorOutcome } from '../../supabase/functions/mezzanine-search/parse-client.mjs';
import { productionToCandidate } from '../../supabase/functions/mezzanine-search/classify.mjs';

async function caught(t, res, call) {
  t.mock.method(globalThis, 'fetch', async () => res());
  try { await call(); } catch (e) { return e; } finally { t.mock.restoreAll(); }
  assert.fail('expected throw');
}
const calls = [() => findProductionsForShow('abc', 'app', 'tok'), () => getShow('abc', 'app', 'tok')];

test('expired Parse session (HTTP 400, code 209) is upstream_auth, not a 500', async t => {
  for (const call of calls) {
    const err = await caught(t, () => new Response('{"code":209,"error":"invalid session token"}', { status: 400 }), call);
    assert.deepEqual(errorOutcome(err), { status: 200, body: { ok: false, error: 'upstream_auth' } });
  }
});

test('an unexplained Parse 4xx stays a 500 but says what Parse answered', async t => {
  for (const call of calls) {
    const err = await caught(t, () => new Response('{"code":102,"error":"Invalid key"}', { status: 400 }), call);
    const out = errorOutcome(err);
    assert.equal(out.status, 500);
    assert.match(out.body.details, /HTTP 400 code 102: Invalid key/);
  }
});

test('null show/theater pointers in a Parse result do not throw', () => {
  const c = productionToCandidate({ objectId: 'p1', show: { name: 'X', objectId: 's1' }, theater: null });
  assert.equal(c.title, 'X');
  assert.equal(productionToCandidate({ objectId: 'p2', show: null, theater: null }), null);
});

test('every 500 names its cause in details', () => {
  const out = errorOutcome(new TypeError("Cannot read properties of null (reading 'name')"));
  assert.equal(out.status, 500);
  assert.match(out.body.details, /^TypeError: Cannot read properties of null/);
  assert.match(errorOutcome('boom').body.details, /boom/);
});

test('index.ts never answers a bare 500 without details', () => {
  const src = fs.readFileSync(new URL('../../supabase/functions/mezzanine-search/index.ts', import.meta.url), 'utf8');
  for (const m of src.matchAll(/json\(req, (\{[^}]*\}), 500\)/g)) assert.match(m[1], /details/, m[0]);
});

test('every edge function that answers a 500 with error internal also carries details (BRO-8972 cousin sweep)', () => {
  const dir = new URL('../../supabase/functions/', import.meta.url);
  let seen = 0;
  for (const name of fs.readdirSync(dir)) {
    const f = new URL(`${name}/index.ts`, dir);
    if (!fs.existsSync(f)) continue;
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/json\(req, (\{[^\n]*error: 'internal'[^\n]*\}), 500\)/g)) {
      seen++;
      assert.match(m[1], /details/, `${name}: ${m[0]}`);
    }
  }
  assert.ok(seen >= 3, `expected to see the 500 sites, saw ${seen}`);
});
