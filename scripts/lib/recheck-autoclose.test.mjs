// BRO-9059: the cached nightly pass came from a WEB checkout, so an app-routed check
// must bypass it and reach the real verifier with its options intact.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { makeCachedVerifier } = require('./recheck-autoclose.js');

test('BRO-9059: makeCachedVerifier forwards the app hint and never serves the web cache for it', () => {
  const calls = [];
  const v = makeCachedVerifier({ cmd: 'node --test a.test.mjs', sha: 'abc', fallback: (c, o) => { calls.push([c, o && o.repo]); return { allowed: false, verdict: 'x' }; } });
  assert.equal(v('node --test a.test.mjs').allowed, true);
  assert.equal(v('node --test a.test.mjs', { repo: 'app' }).allowed, false);
  assert.deepEqual(calls, [['node --test a.test.mjs', 'app']]);
});
