// BRO-7735 / Sentry 7870466408 "UGC auth.email_send_code failed (otp_send)": a real Supabase email-send 500 (provider
// side, 1 user, 2026-11-27). It stays visible in Sentry exactly once: the caller's report, not the fetch layer's duplicate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('tsx/cjs/api').register();
const { sentryWorthy } = require('../../src/lib/ugc-analytics.ts');

test('auth.email_send_code 500 stays Sentry-worthy', () => {
  assert.equal(sentryWorthy('auth.email_send_code', { message: 'Error sending magic link email', code: 'otp_send', status: 500 }), true);
});
