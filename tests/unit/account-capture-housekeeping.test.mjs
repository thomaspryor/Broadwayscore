// BRO-7696 items 1 and 2: requires the real functions (CLAUDE.md s15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { signInStartedProps, signInCompletedProps } = require('../../src/lib/sign-in-event-props.js');

test('sign_in_started carries the opener as both context and source', () => {
  assert.deepEqual(signInStartedProps('google', 'show_rate_link'),
    { provider: 'google', context: 'show_rate_link', source: 'show_rate_link' });
});

test('sign_in_completed carries both names, from the pending marker', () => {
  const now = Date.parse('2026-12-12T12:00:30Z');
  const p = signInCompletedProps({ provider: 'email', context: 'header', ts: now - 30000 },
    { app_metadata: { provider: 'google' }, created_at: '2026-12-12T11:59:00Z' }, now);
  assert.equal(p.context, 'header');
  assert.equal(p.source, 'header');
  assert.equal(p.provider, 'google');
  assert.equal(p.is_new_user, true);
  assert.equal(p.seconds_to_complete, 30);
});

test('sign_in_completed with no opener or created_at gives nulls, not undefined', () => {
  const p = signInCompletedProps({ ts: 1000 }, {}, 2000);
  assert.equal(p.context, null);
  assert.equal(p.source, null);
  assert.equal(p.is_new_user, null);
  assert.equal(p.provider, null);
});

test('sign_in_completed falls back to a source-only pending marker', () => {
  const p = signInCompletedProps({ source: 'menu', ts: 1000 }, {}, 2000);
  assert.equal(p.context, 'menu');
  assert.equal(p.source, 'menu');
});

test('class guard: every sign-in event emitter writes both context and source', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync('src/lib/ugc-analytics.ts', 'utf8');
  assert.match(src, /trackUgc\('sign_in_failed', \{[^}]*context: ctx, source: ctx/);
  assert.match(src, /trackUgc\('sign_in_started', signInStartedProps\(/);
  assert.match(src, /trackUgc\('sign_in_completed', signInCompletedProps\(/);
});

test('account-metrics: the funnel opener is chosen per event (prompt = source; start/complete = source then context)', async () => {
  const fs = await import('node:fs');
  const sql = fs.readFileSync('scripts/lib/account-metrics.js', 'utf8');
  assert.match(sql, /if\(event = 'sign_in_prompt_shown', toString\(properties\.source\), coalesce\(nullIf\(toString\(properties\.source\), ''\), nullIf\(toString\(properties\.context\), ''\)\)\)/);
});

test('class guard: ShowFollowBanner never renders for a signed-in member (BRO-7696 item 1)', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync('src/components/ShowFollowBanner.tsx', 'utf8');
  assert.match(src, /const \{ isAuthenticated, loading: authLoading \} = useAuth\(\)/);
  assert.match(src, /if \(isAuthenticated \|\|[^\n]*\) return null;/);
});
