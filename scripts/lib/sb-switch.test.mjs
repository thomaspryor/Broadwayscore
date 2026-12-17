// BRO-8330/BRO-9399: the ONE global ScrapingBee switch, now permanently off.
// Behavior + class guards. Real functions are require()d (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
process.env.SCRAPER_SPEND_LEDGER_PATH = path.join(os.tmpdir(), `sb-switch-test-ledger-${process.pid}.jsonl`);

const sw = require('./sb-switch.js');

// BRO-9399: ScrapingBee is PERMANENTLY off. The old env switch was fail-open (an environment
// with the key but without SCRAPINGBEE_DISABLED=1 kept spending: the claude.ai cloud env burned
// ~70k credits Dec 10-12 2026). These tests fail if any env value can turn ScrapingBee back on.
const ENVS = [{}, { SCRAPINGBEE_API_KEY: 'k' }, { SCRAPINGBEE_DISABLED: '0', SCRAPINGBEE_API_KEY: 'k' },
  { SCRAPINGBEE_DISABLED: '', SCRAPINGBEE_API_KEY: 'k' }, { SCRAPINGBEE_DISABLED: '1', SCRAPINGBEE_API_KEY: 'k' }];

test('isScrapingBeeOff: true for every env, including key set and no off flag (BRO-9399)', () => {
  for (const e of ENVS) assert.equal(sw.isScrapingBeeOff(e), true, JSON.stringify(e));
  assert.equal(sw.isScrapingBeeOff(), true);
});

test('scrapingBeeKey: always empty, even with a key in env or a candidate key (BRO-9399)', () => {
  for (const e of ENVS) assert.equal(sw.scrapingBeeKey(e, 'cand'), '', JSON.stringify(e));
});

test('scrubEnvIfOff always removes the key (BRO-9399)', () => {
  for (const e of ENVS) {
    const env = { ...e };
    assert.equal(sw.scrubEnvIfOff(env), true);
    assert.equal(env.SCRAPINGBEE_API_KEY, undefined);
  }
});

test('workflow expression semantics: blanks the key on 1, keeps it otherwise (empty-string trap)', () => {
  // Mirror of: vars.D != '1' && secrets.K || ''  (GitHub Actions && / || return operands)
  const expr = (d, k) => (d !== '1' && k) || '';
  assert.equal(expr('1', 'secret'), '');
  assert.equal(expr('', 'secret'), 'secret');
  assert.equal(expr(undefined, 'secret'), 'secret');
  assert.equal(expr('0', 'secret'), 'secret');
  // the trap the reviewer caught: `d == '1' && '' || k` always yields k
  assert.equal(((('1' === '1') && '') || 'secret'), 'secret');
});

test('key set and NO off flag: scraper.js still gets no key (BRO-9399 fail-closed)', () => {
  const saved = { k: process.env.SCRAPINGBEE_API_KEY, d: process.env.SCRAPINGBEE_DISABLED };
  process.env.SCRAPINGBEE_API_KEY = 'test-key';
  delete process.env.SCRAPINGBEE_DISABLED;
  try {
    delete require.cache[require.resolve('./sb-switch.js')];
    delete require.cache[require.resolve('./scraper.js')];
    const scraper = require('./scraper.js');
    assert.equal(process.env.SCRAPINGBEE_API_KEY, undefined, 'env scrubbed on require');
    return scraper.fetchWithScrapingBee('https://example.com/x').then((r) => {
      assert.equal(r, null, 'fetchWithScrapingBee returns null without any request');
    });
  } finally {
    if (saved.k === undefined) delete process.env.SCRAPINGBEE_API_KEY; else process.env.SCRAPINGBEE_API_KEY = saved.k;
    if (saved.d === undefined) delete process.env.SCRAPINGBEE_DISABLED; else process.env.SCRAPINGBEE_DISABLED = saved.d;
  }
});

test('key set and NO off flag: no SB request is made by any entry point (https + axios spy)', async () => {
  const https = require('node:https');
  const origReq = https.request, origGet = https.get;
  const hits = [];
  const spy = (orig) => function (u, ...rest) {
    const s = typeof u === 'string' ? u : (u && (u.href || u.hostname || u.host)) || '';
    if (/scrapingbee/i.test(String(s))) { hits.push(String(s)); throw new Error('scrapingbee request blocked in test'); }
    return orig.call(this, u, ...rest);
  };
  https.request = spy(origReq); https.get = spy(origGet);
  const origFetch = globalThis.fetch;
  globalThis.fetch = function (u, ...rest) {
    const s = String(u && (u.url || u.href) || u);
    if (/scrapingbee/i.test(s) && !/\/api\/v1\/usage/.test(s)) { hits.push(s); return Promise.reject(new Error('blocked in test')); }
    return origFetch.call(this, u, ...rest);
  };
  const axios = require('axios');
  const origAxGet = axios.get;
  axios.get = function (u, ...rest) {
    if (/scrapingbee/i.test(String(u))) { hits.push(String(u)); return Promise.reject(new Error('blocked in test')); }
    return origAxGet.call(this, u, ...rest);
  };
  const saved = { k: process.env.SCRAPINGBEE_API_KEY, d: process.env.SCRAPINGBEE_DISABLED };
  process.env.SCRAPINGBEE_API_KEY = 'test-key';
  delete process.env.SCRAPINGBEE_DISABLED;
  try {
    for (const m of ['./scraper.js', './url-discovery.js', './site-search-discovery.js', './reddit-api.js', './check-sb-credits.js', './credit-preflight.js']) {
      delete require.cache[require.resolve(m)];
    }
    const scraper = require('./scraper.js');
    await scraper.fetchWithScrapingBee('https://example.com/a');
    const sbc = require('./check-sb-credits.js');
    const st = await sbc.fetchSBCreditStatus();
    assert.equal(st.ok, true); assert.equal(st.skipped, true);
    const pre = require('./credit-preflight.js');
    assert.ok(pre, 'credit-preflight loads');
    const { sbCreditVerdict } = require('./sb-credit-verdict.js');
    assert.equal(sbCreditVerdict(st).level, 'pass', 'off is healthy, not a warning');
    // SERP chain with an explicit key passed by the caller (callers like gap-url-find.js pass
    // process.env.SCRAPINGBEE_API_KEY straight through): the SB tier must still make no request.
    const ud = require('./url-discovery.js');
    const sdK = process.env.SCRAPINGDOG_API_KEY, bdK = process.env.BRIGHTDATA_TOKEN;
    delete process.env.SCRAPINGDOG_API_KEY; delete process.env.BRIGHTDATA_TOKEN;
    try { await ud._serpWithChainForTests('"sb-switch test" broadway', 'explicit-key', '', () => {}); } catch (e) {
      // "no provider left" is fine; a programming error is not.
      assert.ok(!(e instanceof TypeError || e instanceof ReferenceError), `SERP chain threw a programming error: ${e && e.stack}`);
    }
    finally { if (sdK !== undefined) process.env.SCRAPINGDOG_API_KEY = sdK; if (bdK !== undefined) process.env.BRIGHTDATA_TOKEN = bdK; }
    assert.deepEqual(hits, [], 'no request touched scrapingbee');
  } finally {
    axios.get = origAxGet;
    globalThis.fetch = origFetch;
    https.request = origReq; https.get = origGet;
    if (saved.k === undefined) delete process.env.SCRAPINGBEE_API_KEY; else process.env.SCRAPINGBEE_API_KEY = saved.k;
    if (saved.d === undefined) delete process.env.SCRAPINGBEE_DISABLED; else process.env.SCRAPINGBEE_DISABLED = saved.d;
  }
});

// ---- class guards (fail if a future caller ignores the switch) ----

function listFiles(dir, exts, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(p, exts, out);
    else if (exts.some((x) => e.name.endsWith(x))) out.push(p);
  }
  return out;
}

test('class guard: every non-test script that calls app.scrapingbee.com or reads the key requires sb-switch', () => {
  const offenders = [];
  for (const f of listFiles(path.join(ROOT, 'scripts'), ['.js', '.mjs', '.cjs'])) {
    const rel = path.relative(ROOT, f);
    if (/\.test\.|\/test-|__tests__|sb-switch\.js$/.test(rel)) continue;
    const src = fs.readFileSync(f, 'utf8');
    const callsSb = /app\.scrapingbee\.com/.test(src);
    if (!callsSb) continue;
    if (!/sb-switch/.test(src)) offenders.push(rel);
  }
  const allowed = new Set(['scripts/lib/provider-billing.js', 'scripts/lib/cloud-proxy.js', 'scripts/lib/direct-provider-detector.js']);
  const bad = offenders.filter((o) => !allowed.has(o));
  assert.deepEqual(bad, [], `these files call ScrapingBee without honoring SCRAPINGBEE_DISABLED (require ./lib/sb-switch): ${bad.join(', ')}`);
});

test('class guard: every credit-spending ScrapingBee call site checks isScrapingBeeOff() right before it (BRO-9399)', () => {
  // Spending endpoints are everything under /api/v1 except the free /usage meter, plus a bare host
  // literal (a split URL: const SB = 'https://app.scrapingbee.com'; SB + '/api/v1/?...').
  // Requiring sb-switch somewhere in the file is not enough (BRO-8330 callers that only read
  // scrapingBeeKey() still spent when a caller passed a key in): each site needs its own check
  // within the 40 lines above it. Scans every code dir, not only scripts/.
  const spend = /scrapingbee\.com\/api\/v1(?!\/usage)|['"`]https?:\/\/app\.scrapingbee\.com\/?['"`]/;
  const bad = [];
  const dirs = ['scripts', 'src', 'supabase', '.github', path.join('.claude', 'hooks')].map((d) => path.join(ROOT, d)).filter((d) => fs.existsSync(d));
  const files = [];
  for (const d of dirs) {
    if (d.endsWith(`${path.sep}.github`) || d.endsWith('hooks')) {
      const walk = (x) => { for (const e of fs.readdirSync(x, { withFileTypes: true })) { const p = path.join(x, e.name); if (e.isDirectory()) walk(p); else if (/\.(js|mjs|cjs|ts|sh|yml|yaml|py)$/.test(e.name)) files.push(p); } };
      walk(d);
    } else listFiles(d, ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.sh', '.py'], files);
  }
  for (const f of files) {
    const rel = path.relative(ROOT, f);
    if (/\.test\.|\/test-|__tests__|sb-switch\.js$|direct-provider-detector\.js$/.test(rel)) continue;
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!spend.test(line) || /^\s*(\/\/|\*|#)/.test(line)) return;
      const above = lines.slice(Math.max(0, i - 40), i + 1).join('\n');
      if (!/isScrapingBeeOff\(/.test(above)) bad.push(`${rel}:${i + 1}`);
    });
  }
  assert.deepEqual(bad, [], `credit-spending ScrapingBee calls with no isScrapingBeeOff() check in the 40 lines above: ${bad.join(', ')}`);
});

test('usage meter key survives the scrub (BRO-9399: the weekly cost email must still see new usage)', async () => {
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, ['-e', `const s=require(${JSON.stringify(path.join(HERE, 'sb-switch.js'))});console.log(JSON.stringify({k:process.env.SCRAPINGBEE_API_KEY||'',m:s.usageMeterKey(),f:s.scrapingBeeKey()}))`],
    { env: { PATH: process.env.PATH, SCRAPINGBEE_API_KEY: 'live-key' }, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(r.stdout.trim()), { k: '', m: 'live-key', f: '' });
});

test('class guard: only the usage meter reads usageMeterKey() (BRO-9399)', () => {
  const bad = [];
  for (const f of listFiles(path.join(ROOT, 'scripts'), ['.js', '.mjs', '.cjs'])) {
    const rel = path.relative(ROOT, f);
    if (/\.test\.|sb-switch\.js$/.test(rel)) continue;
    if (/usageMeterKey\(/.test(fs.readFileSync(f, 'utf8')) && rel !== 'scripts/check-provider-spend.js') bad.push(rel);
  }
  assert.deepEqual(bad, [], `usageMeterKey() is for the free /usage meter only: ${bad.join(', ')}`);
});

test('class guard: only test files may turn ScrapingBee back on (BRO-9399)', () => {
  const bad = [];
  const codeDirs = ['scripts', 'src', 'supabase', 'tests', 'app'].map((d) => path.join(ROOT, d)).filter((d) => fs.existsSync(d));
  const files = [];
  for (const d of codeDirs) listFiles(d, ['.js', '.mjs', '.cjs', '.ts', '.tsx'], files);
  for (const f of files) {
    const rel = path.relative(ROOT, f);
    if (/\.test\.|\/test-|__tests__|scripts\/lib\/sb-switch\.js$/.test(rel)) continue;
    const src = fs.readFileSync(f, 'utf8');
    if (/bro9399\.scrapingBeeEnabledForTests|_enableScrapingBeeForTests/.test(src)) bad.push(rel);
  }
  assert.deepEqual(bad, [], `non-test files that switch ScrapingBee back on: ${bad.join(', ')}`);
});

test('class guard: every workflow SB key line is blanked by the switch and followed by the passthrough', () => {
  const wfDir = path.join(ROOT, '.github', 'workflows');
  const bad = [];
  for (const f of fs.readdirSync(wfDir).filter((n) => n.endsWith('.yml'))) {
    const lines = fs.readFileSync(path.join(wfDir, f), 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!/^\s*SCRAPINGBEE_API_KEY:/.test(line)) return;
      if (/^\s*SCRAPINGBEE_API_KEY:\s*(''|"")?\s*$/.test(line)) return; // literal empty (test.yml)
      const guarded = /vars\.SCRAPINGBEE_DISABLED != '1' && secrets\.SCRAPINGBEE_API_KEY \|\| ''/.test(line);
      const next = lines[i + 1] || '';
      const pass = /^\s*SCRAPINGBEE_DISABLED: \$\{\{ vars\.SCRAPINGBEE_DISABLED \}\}/.test(next);
      if (!guarded || !pass) bad.push(`${f}:${i + 1}`);
    });
  }
  assert.deepEqual(bad, [], `unguarded SB key lines: ${bad.slice(0, 10).join(', ')}`);
});

test('class guard: a caller that restricts fetchPage to the scrapingbee tier must have an answer for the switch being on (BRO-8330)', () => {
  // `tiers: ['scrapingbee']` returns "All scraping methods failed" when SB is off, so each
  // such caller either reads isScrapingBeeOff/sb-switch and widens its chain, or is listed
  // here with the reason its miss is already safe.
  const allowed = {
    // A miss falls through to Playwright, then Bright Data (fetchWithFallback).
    'scripts/scrape-show-score-audience.js': 'miss falls through to Playwright',
  };
  const bad = [];
  for (const f of listFiles(path.join(ROOT, 'scripts'), ['.js', '.mjs', '.cjs'])) {
    const rel = path.relative(ROOT, f);
    if (/\.test\.|\/test-|__tests__/.test(rel)) continue;
    const src = fs.readFileSync(f, 'utf8');
    if (!/tiers:[^\n;]*['"`]scrapingbee['"`]/.test(src)) continue;
    if (/isScrapingBeeOff\(|scrapingBeeKey\(/.test(src)) continue;
    if (allowed[rel]) continue;
    bad.push(rel);
  }
  assert.deepEqual(bad, [], `SB-only fetchPage callers with no off-switch answer: ${bad.join(', ')}`);
});

test('sweep render fallback: always the default chain, never SB-only, whatever key exists (BRO-9399)', async () => {
  const { spawnSync } = await import('node:child_process');
  const sweep = path.join(HERE, '..', 'sweep-we-aggregators.js');
  const probe = (env) => {
    const r = spawnSync(process.execPath, ['-e',
      `const m=require(${JSON.stringify(sweep)});console.log(JSON.stringify({c:m.CAN_RENDER,t:m.RENDER_TIERS||null}))`],
      { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
    return JSON.parse(r.stdout.trim().split('\n').pop());
  };
  assert.deepEqual(probe({ SCRAPINGBEE_DISABLED: '1' }), { c: true, t: null });
  assert.deepEqual(probe({ SCRAPINGBEE_API_KEY: 'k' }), { c: true, t: null });
  assert.deepEqual(probe({}), { c: true, t: null });
});

// BRO-9492: the owner's shell exports SCRAPINGBEE_DISABLED=1 (.env); legacy SB tests that enable SB for
// their own process must not inherit it, while an explicitly passed env still decides.
test('test mode ignores the inherited process.env off flag, honors an explicit env (BRO-9492)', () => {
  const saved = process.env.SCRAPINGBEE_DISABLED;
  const flag = Symbol.for('bro9399.scrapingBeeEnabledForTests');
  const prev = globalThis[flag];
  try {
    process.env.SCRAPINGBEE_DISABLED = '1';
    sw._enableScrapingBeeForTests(true);
    assert.equal(sw.isScrapingBeeOff(), false);
    assert.equal(sw.isScrapingBeeOff({ SCRAPINGBEE_DISABLED: '1' }), true);
    assert.equal(sw.isScrapingBeeOff({}), false);
    sw._enableScrapingBeeForTests(false);
    assert.equal(sw.isScrapingBeeOff(), true, 'flag off: permanent off');
  } finally {
    globalThis[flag] = prev;
    if (saved === undefined) delete process.env.SCRAPINGBEE_DISABLED; else process.env.SCRAPINGBEE_DISABLED = saved;
  }
});
