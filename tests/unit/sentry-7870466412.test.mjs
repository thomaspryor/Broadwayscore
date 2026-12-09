// BRO-7735 / Sentry 7870466412 "UgcError: UGC auth otp failed (unexpected_failure)": the fetch layer's report of
// the same Supabase 500 that AuthContext reports as auth.email_send_code (Sentry 7870466408, same trace, same second).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('tsx/cjs/api').register();
const { sentryWorthy } = require('../../src/lib/ugc-analytics.ts');

test('fetch-layer "auth otp" 500 is not sent to Sentry (the caller reports it)', () => {
  assert.equal(sentryWorthy('auth otp', { message: 'Error sending magic link email', code: 'unexpected_failure', status: 500 }), false);
});
test('other raw auth 5xx still reach Sentry', () => {
  assert.equal(sentryWorthy('auth token', { message: 'boom', code: 'unexpected_failure', status: 500 }), true);
});
