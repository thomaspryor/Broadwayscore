// BRO-8870: WSJ launch must not fall back past the renew lock; a logged-in
// renewal must count as fresh for the staleness check.
// Run: node --test scripts/lib/bro-8870-cookie-followups.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const req = createRequire(import.meta.url);
const { launchWsjContext } = req('./wsj-launch-context.js');
const { renewConfirmedUnix } = req('./cookie-renew.js');

const opts = { headless: false };
const quiet = () => {};

test('EPROFILEBUSY aborts: no launch at all, no unlocked fallback', async () => {
  const launches = [];
  const chromium = { launchPersistentContext: async (d, o) => { launches.push([d, o]); return {}; } };
  const busy = Object.assign(new Error('another browser run holds the wsj profile'), { code: 'EPROFILEBUSY' });
  await assert.rejects(launchWsjContext({ launch: (d, o) => chromium.launchPersistentContext(d, o), claim: () => { throw busy; }, launchOpts: opts, log: quiet }), { code: 'EPROFILEBUSY' });
  assert.equal(launches.length, 0);
});

test('Chrome launch error falls back to bundled chromium on the SAME claimed dir', async () => {
  const launches = [];
  const chromium = { launchPersistentContext: async (d, o) => { launches.push([d, o.channel]); if (o.channel === 'chrome') throw new Error('no chrome\nstack'); return { ok: 1 }; } };
  const ctx = await launchWsjContext({ launch: (d, o) => chromium.launchPersistentContext(d, o), claim: () => '/claimed/wsj', launchOpts: opts, log: quiet });
  assert.deepEqual(ctx, { ok: 1 });
  assert.deepEqual(launches, [['/claimed/wsj', 'chrome'], ['/claimed/wsj', undefined]]);
});

test('renewConfirmedUnix: newest lastSuccessAt for the outlet owning the file; pendingPush and missing ignored', () => {
  const t = '2026-12-07T10:00:00.000Z';
  assert.equal(renewConfirmedUnix('nytimes', { nyt: { lastSuccessAt: t }, nytimes: { lastSuccessAt: t } }), Date.parse(t) / 1000);
  assert.equal(renewConfirmedUnix('nytimes', { nyt: { lastSuccessAt: t, pendingPush: true }, nytimes: { lastSuccessAt: t, pendingPush: true } }), null);
  assert.equal(renewConfirmedUnix('nytimes', {}), null);
  assert.equal(renewConfirmedUnix('nytimes', null), null);
});

test('checkStaleness: 28d-old extraction passes when renewal confirmed logged-in yesterday; warns without it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b8870-'));
  const { RENEW_OUTLETS } = req('./cookie-renew.js');
  const [outlet, cfg] = Object.entries(RENEW_OUTLETS)[0];
  const old = new Date(Date.now() - 28 * 86400e3).toISOString();
  // child process: loadCookieMeta reads env, so give it a sidecar-free env var meta via the file tier
  const { spawnSync } = req('node:child_process');
  const script = `
    const m = require(${JSON.stringify(path.resolve('scripts/lib/cookie-loader.js'))});
    m.loadCookieMeta = () => ({ extractedAt: ${JSON.stringify(old)}, source: 'bundle' });
    const Module = require('module');
    const c = require(${JSON.stringify(path.resolve('scripts/check-cookie-health.js'))});
    console.log(JSON.stringify(c.checkStaleness(${JSON.stringify(cfg.fileKey)})));
  `;
  const run = (state) => {
    const sp = path.join(dir, 'state.json');
    if (state) fs.writeFileSync(sp, JSON.stringify(state)); else fs.rmSync(sp, { force: true });
    const r = spawnSync('node', ['-e', script], { env: { ...process.env, COOKIE_RENEW_STATE_PATH: sp }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim().split('\n').pop());
  };
  assert.equal(run(null).status, 'warn');
  const fresh = run({ [outlet]: { lastSuccessAt: new Date(Date.now() - 86400e3).toISOString() } });
  assert.equal(fresh.status, 'pass');
  assert.ok(fresh.staleDays <= 1.1);
});

test('wiring: wsj-otp-login.js launches only through launchWsjContext (no inline unlocked fallback)', () => {
  const src = fs.readFileSync(path.resolve('scripts/wsj-otp-login.js'), 'utf8');
  assert.match(src, /require\('\.\/lib\/wsj-launch-context'\)\.launchWsjContext\(/);
  assert.match(src, /launch: \(d, o\) => chromium\.launchPersistentContext\(d, o\)/);
  assert.doesNotMatch(src, /launchPersistentContext\(claimProfile/);
  assert.doesNotMatch(src, /\bPROFILE_DIR\b/);
});
