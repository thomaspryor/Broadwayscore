// BRO-7735 / Sentry 7810618279 "UGC auth.callback failed (timeout)": the OAuth callback waited 15s + 5s for a session
// and found none (1 event, 1 user, 2026-10-24; slow network or blocked storage). A failed sign-in is user-visible, so it
// stays in Sentry (throttled 60s per op+code) and PostHog; this pins that decision. No code change for this id.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('tsx/cjs/api').register();
const { sentryWorthy } = require('../../src/lib/ugc-analytics.ts');

test('auth.callback timeout stays Sentry-worthy (real failed sign-in)', () => {
  assert.equal(sentryWorthy('auth.callback', { message: 'Timed out waiting for session (hash present: true)', code: 'timeout' }), true);
});
