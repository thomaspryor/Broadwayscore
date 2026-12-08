// BRO-8864 class guard: a replay whose adapters could not load a dependency fails with its own message, not as a lane regression.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { moduleLoadProblems, assertReplayEnvironment } = require('../../scripts/lib/lane-replay-env.js');

const MISSING = { adapter: 'playbill-verdict', error: "Cannot find module 'cheerio'\nRequire stack:\n- /x/playbill-verdict-discover.js" };

test('a swallowed module-load error is reported with the fix', () => {
  assert.deepEqual(moduleLoadProblems([MISSING, { adapter: 'dtli', error: '404 not found: https://didtheylikeit.com/' }]), ["playbill-verdict: Cannot find module 'cheerio'"]);
  assert.throws(() => assertReplayEnvironment({ errors: [MISSING, { ...MISSING, adapter: 'google-news' }] }), /npm ci/);
});

test('a source 404 (normal before reviews drop) is not an environment problem', () => {
  const run = { errors: [{ adapter: 'dtli', error: '404 not found: https://didtheylikeit.com/' }] };
  assert.equal(assertReplayEnvironment(run), run);
});

test('an ESM package-not-found message and a result with no errors list are both caught', () => {
  assert.equal(moduleLoadProblems([{ adapter: 'x', error: "Cannot find package 'cheerio' imported from /a/b.mjs" }]).length, 1);
  assert.throws(() => assertReplayEnvironment({}), /no errors list/);
});
