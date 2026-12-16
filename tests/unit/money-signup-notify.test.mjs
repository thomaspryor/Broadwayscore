import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { planNotifications, buildSignupEmail, buildDigestEmail, rowKey } = require('../../scripts/lib/money-signup-notify.js');

const NOW = new Date('2026-11-02T12:00:00Z');
const row = (email, iso, extra = {}) => ({ email, created_at: iso, role: 'fan', first_page: 'biz-season:/biz/season', signup_count: 1, ...extra });
const seed = '2026-11-01T00:00:00Z';

test('only rows after seed and inside the window are sent', () => {
  const rows = [row('old@x.com', '2026-10-30T00:00:00Z'), row('beforeseed@x.com', '2026-10-31T23:00:00Z'),
    row('new@x.com', '2026-11-02T11:00:00Z')];
  const p = planNotifications(rows, { now: NOW, seed });
  assert.deepEqual(p.send.map(s => s.row.email), ['new@x.com']);
  assert.equal(p.send[0].ordinal, 3);
});
test('window excludes rows older than 20h even when after seed', () => {
  const p = planNotifications([row('a@x.com', '2026-11-01T10:00:00Z')], { now: NOW, seed });
  assert.equal(p.send.length, 0);
});
test('owner test addresses are skipped and do not count in the total', () => {
  const rows = [row('thomas.pryor@gmail.com', '2026-11-02T10:00:00Z'), row('a@x.com', '2026-11-02T11:00:00Z')];
  const p = planNotifications(rows, { now: NOW, seed });
  assert.equal(p.send.length, 1);
  assert.equal(p.send[0].ordinal, 1);
});
test('ties on created_at break by email and ordinals stay distinct', () => {
  const t = '2026-11-02T11:00:00Z';
  const p = planNotifications([row('b@x.com', t), row('a@x.com', t)], { now: NOW, seed });
  assert.deepEqual(p.send.map(s => [s.row.email, s.ordinal]), [['a@x.com', 1], ['b@x.com', 2]]);
});
test('a burst over the cap becomes one digest with a set-stable key', () => {
  const rows = Array.from({ length: 8 }, (_, i) => row(`u${i}@x.com`, `2026-11-02T11:1${i}:00Z`));
  const p = planNotifications(rows, { now: NOW, seed, cap: 5 });
  assert.equal(p.send.length, 0);
  assert.equal(p.digest.items.length, 8);
  assert.equal(planNotifications(rows, { now: NOW, seed, cap: 5 }).digest.key, p.digest.key);
  const more = planNotifications([...rows, row('u9@x.com', '2026-11-02T11:19:00Z')], { now: NOW, seed, cap: 5 });
  assert.notEqual(more.digest.key, p.digest.key);
  assert.ok(buildDigestEmail(p.digest, 50).html.includes('u0@x.com'));
});
test('key is stable, hides the address, and changes per row', () => {
  const r = row('a@x.com', '2026-11-02T11:00:00Z');
  assert.equal(rowKey(r, 's'), rowKey({ ...r, role: 'press', signup_count: 2 }, 's'));
  assert.ok(!rowKey(r, 's').includes('a@x.com'));
  assert.notEqual(rowKey(r, 's'), rowKey(row('b@x.com', '2026-11-02T11:00:00Z'), 's'));
});
test('email body has every requested field and escapes HTML', () => {
  const { subject, html } = buildSignupEmail({ row: row('<b>@x.com', '2026-11-02T11:00:00Z', { role: null }), ordinal: 45 });
  assert.match(subject, /#45/);
  for (const f of ['Email', 'Role', 'First page', 'Sign-up count', 'Signed up', 'Total sign-ups']) assert.ok(html.includes(f));
  // BRO-9481: one total only; "45 (47 now)" read as two conflicting counts.
  assert.ok(!/now\)/.test(html), 'no second "(N now)" total');
  assert.ok(html.includes('&lt;b&gt;') && !html.includes('<b>@'));
});

// BRO-9481: every sign-up now starts its own run within seconds. A normal busy day (more than `cap`
// sign-ups spread over hours) must keep getting one email each, never a growing digest that re-sends
// rows already emailed. Only many sign-ups inside one hour count as a burst.
test('a busy day spread over hours stays one email per sign-up, run after run', () => {
  const rows = Array.from({ length: 12 }, (_, i) => row(`d${i}@x.com`, new Date(Date.parse(NOW) - (12 - i) * 70 * 60000).toISOString()));
  for (let n = 1; n <= rows.length; n++) {
    const at = new Date(Date.parse(rows[n - 1].created_at) + 5000);
    const p = planNotifications(rows.slice(0, n), { now: at, seed, cap: 5 });
    assert.equal(p.digest, null, `run after sign-up ${n} must not digest`);
    assert.equal(p.send.length, n);
  }
});
test('a burst inside an hour digests only the burst rows; older rows still go one each', () => {
  const old = [row('o1@x.com', '2026-11-02T06:00:00Z'), row('o2@x.com', '2026-11-02T07:00:00Z')];
  const burst = Array.from({ length: 7 }, (_, i) => row(`b${i}@x.com`, `2026-11-02T11:1${i}:00Z`));
  const p = planNotifications([...old, ...burst], { now: '2026-11-02T11:30:00Z', seed, cap: 5 });
  assert.deepEqual(p.send.map(s => s.row.email), ['o1@x.com', 'o2@x.com']);
  assert.equal(p.digest.items.length, 7);
});

// BRO-9481 class guard: the owner notice must never depend on GitHub's throttled cron alone.
test('owner notice is started by both sign-up wake routes and its cron has a re-dispatch backstop', async () => {
  const fs = await import('node:fs');
  for (const r of ['money-welcome-wake', 'money-welcome-kick']) {
    const src = fs.readFileSync(new URL(`../../src/app/api/${r}/route.ts`, import.meta.url), 'utf8');
    assert.match(src, /kickOwnerNotify\(/, `${r} must start money-signup-notify.yml`);
  }
  const lib = fs.readFileSync(new URL('../../src/lib/money-welcome-wake.js', import.meta.url), 'utf8');
  assert.match(lib, /'money-signup-notify\.yml'/);
  const wf = fs.readFileSync(new URL('../../.github/workflows/money-signup-notify.yml', import.meta.url), 'utf8');
  assert.match(wf, /^\s+redispatched\s*:\s*$/m);
  assert.match(wf, /#\s*redispatch-after-hours:\s*1\b/);
  const health = fs.readFileSync(new URL('../../.github/workflows/check-cron-health.yml', import.meta.url), 'utf8');
  assert.match(health, /"money-signup-notify\.yml\|\d+\|/);
});

// BRO-9481 review: a digested burst must never come back as one email per row once it ages past the hour.
test('burst rows stay in the digest as time passes, never re-sent one by one', () => {
  const burst = Array.from({ length: 7 }, (_, i) => row(`b${i}@x.com`, `2026-11-02T11:1${i}:00Z`));
  const later = row('l@x.com', '2026-11-02T15:00:00Z');
  const keys = new Set();
  for (const at of ['2026-11-02T11:30:00Z', '2026-11-02T12:30:00Z', '2026-11-02T16:00:00Z', '2026-11-03T06:00:00Z']) {
    const p = planNotifications([...burst, later].filter(r => Date.parse(r.created_at) <= Date.parse(at)), { now: at, seed, cap: 5 });
    assert.ok(!p.send.some(s => s.row.email.startsWith('b')), `no burst row sent alone at ${at}`);
    if (p.digest) keys.add(p.digest.key);
  }
  assert.equal(keys.size, 1, 'the same digest key every run, so Resend dedupes it');
});
