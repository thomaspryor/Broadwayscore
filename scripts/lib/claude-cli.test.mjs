// Sprint 0 (task #713/#721): resolvePassAuth is the pure decision extracted
// from opening-night-monitor-launch.js's original auth-fallback logic, now
// generalized into claude-cli.js so notion-action-poll.js can share it.
// require()d directly per CLAUDE.md rule 15 — never re-implemented here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolvePassAuth, authPingArgs } from './claude-cli.js';

// BRO-4141: with hooks on, the global Stop hook's claude-sync push (~200s)
// kept the ping process alive past its 120s timeout, so the opening-night
// monitor paged "auth preflight failed" while auth worked.
test('authPingArgs: the auth ping runs with every hook disabled', () => {
  const args = authPingArgs();
  const i = args.indexOf('--settings');
  assert.ok(i >= 0, 'ping must pass --settings');
  assert.equal(JSON.parse(args[i + 1]).disableAllHooks, true);
  assert.ok(args.includes('-p'));
});

// BRO-4141 prevention: the hooks-off fix above never reached
// opening-night-monitor-launch.js because it carried a forked ping. Every
// file that spawns its own pong ping must pass AUTH_PING_SETTINGS; the
// preferred shape is calling preflightAuth()/authPing() from this module.
test('no script forks a hooks-on auth ping', async () => {
  const { readdirSync, readFileSync, statSync } = await import('node:fs');
  const { join } = await import('node:path');
  const root = new URL('../', import.meta.url).pathname;
  const offenders = [];
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (name === 'node_modules' || name.startsWith('.')) continue;
      if (statSync(p).isDirectory()) { walk(p); continue; }
      if (!/\.(c|m)?js$/.test(name) || /\.test\./.test(name) || p.endsWith('lib/claude-cli.js')) continue;
      const src = readFileSync(p, 'utf8');
      if (src.includes('Reply with exactly: pong') && !src.includes('AUTH_PING_SETTINGS')) offenders.push(p.slice(root.length));
    }
  };
  walk(root);
  assert.deepEqual(offenders, [], `forked auth ping without AUTH_PING_SETTINGS: ${offenders.join(', ')}`);
});

test('resolvePassAuth: stored login OK wins regardless of API key state', () => {
  assert.deepEqual(
    resolvePassAuth({ storedLoginOk: true, apiKeyPresent: true, apiKeyPingOk: false }),
    { mode: 'oauth' }
  );
  assert.deepEqual(
    resolvePassAuth({ storedLoginOk: true, apiKeyPresent: false, apiKeyPingOk: false }),
    { mode: 'oauth' }
  );
});

test('resolvePassAuth: falls back to api-key only when the key is present AND pings ok', () => {
  assert.deepEqual(
    resolvePassAuth({ storedLoginOk: false, apiKeyPresent: true, apiKeyPingOk: true }),
    { mode: 'api-key' }
  );
});

test('resolvePassAuth: fails closed when stored login is down and the key is absent or unpingable', () => {
  assert.deepEqual(
    resolvePassAuth({ storedLoginOk: false, apiKeyPresent: false, apiKeyPingOk: false }),
    { mode: 'fail' }
  );
  assert.deepEqual(
    resolvePassAuth({ storedLoginOk: false, apiKeyPresent: true, apiKeyPingOk: false }),
    { mode: 'fail' }
  );
});

// ---------------------------------------------------------------------------
// Task #713 auth containment (2026-08-01). Two bugs guarded here:
//
// 1. The ORIGINAL #713 bug: under launchd, process.env carries only the plist's
//    EnvironmentVariables block, so neither auth key was set, nothing was
//    forwarded, and every headless dispatch died exit-1 with the envelope
//    result "Not logged in · Please run /login".
// 2. The FIX'S OWN P0 (Codex review of commit fc4999cfc71): the first attempt
//    called loadEnv(), which publishes ALL 75 .env keys to the global
//    process.env — so Resend/Notion/scraper secrets would leak into any later
//    non-stripped spawn in the same process, defeating the containment
//    strippedEnv exists to provide. The replacement reads ONLY the two auth
//    keys into a LOCAL object and never writes process.env.
// ---------------------------------------------------------------------------
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { strippedEnv, resolveAuthEnv, AUTH_KEYS } from './claude-cli.js';
import { createRequire as _cr } from 'node:module';
const _require = _cr(import.meta.url);
// require() the REAL reader — never a copy of its logic (CLAUDE.md rule 15).
const { readEnvKeys, parseEnvFile } = _require('./load-env.js');

function tmpEnv(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-cli-auth-'));
  fs.writeFileSync(path.join(dir, '.env'), contents);
  return dir;
}

test('parseEnvFile: handles export prefix, quotes, comments and BOM', () => {
  const parsed = parseEnvFile('﻿# comment\nexport A=1\nB="two"\nC=\'three\'\n\nD\nE=\n');
  assert.equal(parsed.A, '1');
  assert.equal(parsed.B, 'two');
  assert.equal(parsed.C, 'three');
  assert.equal(parsed.E, '');
  assert.ok(!('D' in parsed), 'a line with no = is not a key');
  assert.ok(!('# comment' in parsed));
});

test('readEnvKeys returns ONLY the requested keys — never the rest of .env', () => {
  const dir = tmpEnv('ANTHROPIC_API_KEY=sk-ant-test\nRESEND_API_KEY=re_secret\nNOTION_TOKEN=ntn_secret\n');
  delete process.env.ANTHROPIC_API_KEY;

  const got = readEnvKeys(['ANTHROPIC_API_KEY'], dir);

  assert.deepEqual(Object.keys(got), ['ANTHROPIC_API_KEY']);
  assert.equal(got.ANTHROPIC_API_KEY, 'sk-ant-test');
  assert.ok(!('RESEND_API_KEY' in got));
  assert.ok(!('NOTION_TOKEN' in got));
});

test('readEnvKeys NEVER mutates process.env (the loadEnv leak this replaced)', () => {
  const dir = tmpEnv('ANTHROPIC_API_KEY=sk-ant-test\nRESEND_API_KEY=re_secret\nNOTION_TOKEN=ntn_secret\n');
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.RESEND_API_KEY;
  delete process.env.NOTION_TOKEN;

  readEnvKeys(['ANTHROPIC_API_KEY'], dir);

  assert.equal(process.env.ANTHROPIC_API_KEY, undefined, 'must not publish even the key it read');
  assert.equal(process.env.RESEND_API_KEY, undefined, 'must not publish unrelated secrets');
  assert.equal(process.env.NOTION_TOKEN, undefined, 'must not publish unrelated secrets');
});

test('readEnvKeys: a non-empty process.env value wins, an EMPTY one is topped up', () => {
  const dir = tmpEnv('ANTHROPIC_API_KEY=from-dotenv\nCLAUDE_CODE_OAUTH_TOKEN=tok-from-dotenv\n');
  process.env.ANTHROPIC_API_KEY = 'from-real-env'; // CI injects real secrets via env:
  process.env.CLAUDE_CODE_OAUTH_TOKEN = '';        // launchd/CI can export FOO= blank

  const got = readEnvKeys(AUTH_KEYS, dir);

  assert.ok(!('ANTHROPIC_API_KEY' in got), 'a real env secret must never be shadowed by .env');
  assert.equal(got.CLAUDE_CODE_OAUTH_TOKEN, 'tok-from-dotenv', 'blank counts as absent');
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
});

test('strippedEnv forwards ONLY the allow-list — no .env key can widen it', () => {
  const allowed = new Set(['PATH', 'HOME', 'TERM', 'LANG', 'LC_ALL', ...AUTH_KEYS]);
  const leaked = Object.keys(strippedEnv()).filter((k) => !allowed.has(k));
  assert.deepEqual(leaked, [], `strippedEnv leaked non-allow-listed vars: ${leaked.join(', ')}`);
});

test('strippedEnv: caller `extra` still beats the .env top-up (preflight oauth shape)', () => {
  // preflightAuth proves the oauth path by spawning with ANTHROPIC_API_KEY:'',
  // and the real spawn must be able to reproduce that exact shape — a .env
  // value re-populating it would make the probe prove nothing.
  assert.equal(strippedEnv({ ANTHROPIC_API_KEY: '' }).ANTHROPIC_API_KEY, '');
});

test('strippedEnv: forwards the resolved claude binary\'s directory on PATH so a nested spawn resolves too', () => {
  const bin = resolveClaudeBin(process.env);
  if (!path.isAbsolute(bin)) return; // nothing resolved on this machine — augmentation is a no-op, nothing to assert
  const dir = path.dirname(bin);
  const savedPath = process.env.PATH;
  try {
    process.env.PATH = '/usr/bin:/bin';
    const parts = strippedEnv().PATH.split(path.delimiter);
    assert.ok(parts.includes(dir), `strippedEnv().PATH must include ${dir}: got ${strippedEnv().PATH}`);
    assert.deepEqual(parts, [dir, '/usr/bin', '/bin'], 'resolved dir is prepended, original PATH order preserved');

    // Already present: must not duplicate.
    process.env.PATH = `${dir}:/usr/bin`;
    const parts2 = strippedEnv().PATH.split(path.delimiter);
    assert.equal(parts2.filter((p) => p === dir).length, 1, 'must not duplicate an already-present dir');
  } finally {
    process.env.PATH = savedPath;
  }
});

test('resolveAuthEnv returns only auth keys and leaves process.env alone', () => {
  const before = { ...process.env };
  const got = resolveAuthEnv();
  for (const k of Object.keys(got)) assert.ok(AUTH_KEYS.includes(k), `unexpected key ${k}`);
  assert.deepEqual(Object.keys(process.env).sort(), Object.keys(before).sort());
});

// BRO-9927: a dispatcher started before the key was replaced must not hand the
// old one to new jobs. Booleans, not assert.equal, so a failure never prints a key.
function withAuthVars(vars, fn) {
  const names = ['GITHUB_ACTIONS', ...AUTH_KEYS];
  const saved = Object.fromEntries(names.map((k) => [k, process.env[k]]));
  try {
    for (const k of names) { if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k]; }
    return fn();
  } finally {
    for (const k of names) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

test('resolveAuthEnv: the saved OAuth key beats a stale inherited one, the API key rule is unchanged', () => {
  const dir = tmpEnv('ANTHROPIC_API_KEY=api-saved\nCLAUDE_CODE_OAUTH_TOKEN=tok-new\n');
  const got = withAuthVars({ CLAUDE_CODE_OAUTH_TOKEN: 'tok-old', ANTHROPIC_API_KEY: 'api-env' }, () => resolveAuthEnv(dir));
  assert.ok(got.CLAUDE_CODE_OAUTH_TOKEN === 'tok-new', 'a replaced key must reach jobs started by an older process');
  assert.ok(!('ANTHROPIC_API_KEY' in got), 'an inherited API key still wins');
});

test('resolveAuthEnv: an injected secret wins in GitHub Actions; no .env leaves the inherited key alone', () => {
  const dir = tmpEnv('CLAUDE_CODE_OAUTH_TOKEN=tok-saved\n');
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-cli-noenv-'));
  const inherited = { CLAUDE_CODE_OAUTH_TOKEN: 'tok-injected', ANTHROPIC_API_KEY: 'api-env' };
  assert.deepEqual(Object.keys(withAuthVars({ ...inherited, GITHUB_ACTIONS: 'true' }, () => resolveAuthEnv(dir))), []);
  assert.deepEqual(Object.keys(withAuthVars(inherited, () => resolveAuthEnv(empty))), []);
});

test('strippedEnv: a job spawned by a process holding the old key gets the saved one', () => {
  const dir = tmpEnv('CLAUDE_CODE_OAUTH_TOKEN=tok-new\n');
  const env = { ...process.env, BSC_REPO_ROOT: dir, CLAUDE_CODE_OAUTH_TOKEN: 'tok-old', ANTHROPIC_API_KEY: 'api-fake' };
  delete env.GITHUB_ACTIONS;
  const code = `process.exit(require(${JSON.stringify(_require.resolve('./claude-cli.js'))}).strippedEnv().CLAUDE_CODE_OAUTH_TOKEN === 'tok-new' ? 0 : 9)`;
  assert.equal(spawnSync(process.execPath, ['-e', code], { env }).status, 0);
});

// ---------------------------------------------------------------------------
// Task #1184 S1: stream-json parsing + killed-session cost estimation.
// `--output-format json` only emitted its envelope on a CLEAN exit, so every
// timed-out fix session left no session id (unresumable) and no cost (spend
// breaker read $0). These pure helpers are what runClaudeCli now folds the
// stream through; event shapes verified against the real CLI 2026-08-10.
// ---------------------------------------------------------------------------
import { parseStreamLine, addUsage, estimateCostUSD } from './claude-cli.js';
import models from './models.js';
const { DISPATCH_OPUS } = models;

test('parseStreamLine: captures session_id from ANY event (it arrives on the first one)', () => {
  const ev = parseStreamLine('{"type":"system","subtype":"init","session_id":"abc-123"}');
  assert.equal(ev.sessionId, 'abc-123');
  assert.equal(ev.result, null);
});

test('parseStreamLine: assistant events carry per-message usage', () => {
  const ev = parseStreamLine(JSON.stringify({
    type: 'assistant', session_id: 's', message: { usage: { input_tokens: 10, output_tokens: 4 } },
  }));
  assert.deepEqual(ev.usage, { input_tokens: 10, output_tokens: 4 });
});

test('parseStreamLine: result event maps to the old envelope fields', () => {
  const ev = parseStreamLine(JSON.stringify({
    type: 'result', subtype: 'success', session_id: 's1', result: 'pong',
    total_cost_usd: 0.05, usage: { output_tokens: 42 },
  }));
  assert.equal(ev.result.resultText, 'pong');
  assert.equal(ev.result.sessionId, 's1');
  assert.equal(ev.result.costUSD, 0.05);
});

test('parseStreamLine: corrupt/blank lines return null (SIGKILL can sever the last line)', () => {
  assert.equal(parseStreamLine(''), null);
  assert.equal(parseStreamLine('{"type":"resu'), null);
});

test('parseStreamLine: legacy typeless single-envelope (old --output-format json / fake-claude test binaries) parses as a result event', () => {
  // P0 task #1231: the stream-json switch made this shape a parse-error and
  // broke runMonitorPass against its fake claude on main.
  const ev = parseStreamLine(JSON.stringify({
    is_error: false, result: 'pass complete', session_id: 'fake-session-123',
    total_cost_usd: 0.0123, usage: { input_tokens: 10, output_tokens: 5 },
  }));
  assert.equal(ev.result.resultText, 'pass complete');
  assert.equal(ev.result.sessionId, 'fake-session-123');
  assert.equal(ev.result.costUSD, 0.0123);
  assert.equal(ev.sessionId, 'fake-session-123');
});

test('addUsage accumulates across assistant events, starting from null', () => {
  let t = addUsage(null, { input_tokens: 10, output_tokens: 5 });
  t = addUsage(t, { input_tokens: 20, output_tokens: 7, cache_read_input_tokens: 100 });
  assert.equal(t.input_tokens, 30);
  assert.equal(t.output_tokens, 12);
  assert.equal(t.cache_read_input_tokens, 100);
});

test('addUsage accumulates the nested cache_creation ephemeral 1h/5m split (BRO-3100)', () => {
  let t = addUsage(null, {
    input_tokens: 1, cache_creation_input_tokens: 300,
    cache_creation: { ephemeral_1h_input_tokens: 200, ephemeral_5m_input_tokens: 100 },
  });
  t = addUsage(t, {
    input_tokens: 1, cache_creation_input_tokens: 30,
    cache_creation: { ephemeral_1h_input_tokens: 20, ephemeral_5m_input_tokens: 10 },
  });
  assert.equal(t.cache_creation_input_tokens, 330, 'flat sum still accumulates for older-transcript fallback');
  assert.equal(t.cache_creation.ephemeral_1h_input_tokens, 220);
  assert.equal(t.cache_creation.ephemeral_5m_input_tokens, 110);
});

test('addUsage + estimateCostUSD: flat-only events (no nested cache_creation ever seen) still price at 1.25x, not zero (BRO-3100 regression)', () => {
  // Second-opinion review caught this live: addUsage used to pre-seed an
  // all-zero `cache_creation` object on every total, which made
  // estimateCostUSD's "is the nested split present" check pass on the
  // zeros and silently price cache-write cost at 2*0+1.25*0=0 instead of
  // falling back to the flat field — the exact killed-session path the
  // spend circuit breaker relies on.
  const total = addUsage(null, { input_tokens: 100, cache_creation_input_tokens: 500_000 });
  assert.equal(total.cache_creation, undefined, 'no nested key should exist when no event ever supplied one');
  assert.equal(estimateCostUSD(total, 'claude-opus-5'), 9.3765);
});

test('addUsage: nested cache_creation created lazily still accumulates correctly when a later event supplies it (BRO-3100)', () => {
  // First event carries no cache_creation at all (older-shape event); a
  // later event in the same session does. The lazy `if (!t.cache_creation)`
  // guard must still create and accumulate it correctly, not drop it or
  // throw on the second call.
  let t = addUsage(null, { input_tokens: 1, cache_creation_input_tokens: 50 });
  assert.equal(t.cache_creation, undefined);
  t = addUsage(t, {
    input_tokens: 1, cache_creation_input_tokens: 300,
    cache_creation: { ephemeral_1h_input_tokens: 200, ephemeral_5m_input_tokens: 100 },
  });
  assert.equal(t.cache_creation_input_tokens, 350);
  assert.equal(t.cache_creation.ephemeral_1h_input_tokens, 200);
  assert.equal(t.cache_creation.ephemeral_5m_input_tokens, 100);
  // A third event without cache_creation must not reset what's already accumulated.
  t = addUsage(t, { input_tokens: 1, cache_creation_input_tokens: 10 });
  assert.equal(t.cache_creation_input_tokens, 360);
  assert.equal(t.cache_creation.ephemeral_1h_input_tokens, 200, 'third event without cache_creation must not reset it');
});

test('estimateCostUSD: null without usage; opus > sonnet; unknown model estimates as sonnet', () => {
  assert.equal(estimateCostUSD(null, 'sonnet'), null);
  const usage = { input_tokens: 1_000_000, output_tokens: 100_000 };
  const sonnet = estimateCostUSD(usage, 'sonnet');
  const opus = estimateCostUSD(usage, 'opus');
  assert.ok(sonnet > 0);
  assert.ok(opus > sonnet, 'opus rate must exceed sonnet');
  assert.equal(estimateCostUSD(usage, 'mystery-model'), sonnet, 'unknown model falls back to sonnet rates');
});

test('estimateCostUSD: current dispatch Opus and its CLI alias use 4/20 rates (BRO-4497)', () => {
  for (const model of [DISPATCH_OPUS, `${DISPATCH_OPUS}-20260922`, 'opus']) {
    assert.equal(estimateCostUSD({ input_tokens: 1_000_000, output_tokens: 1_000_000 }, model), 24, model);
    assert.equal(estimateCostUSD({ cache_creation_input_tokens: 1_000_000 }, model), 5, model);
    assert.equal(estimateCostUSD({
      cache_creation: { ephemeral_1h_input_tokens: 1_000_000, ephemeral_5m_input_tokens: 1_000_000 },
      cache_read_input_tokens: 1_000_000,
    }, model), 13.4, model);
  }
});

test('estimateCostUSD: historical Opus and other model families keep their estimates (BRO-4497)', () => {
  const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000 };
  assert.equal(estimateCostUSD(usage, 'claude-opus-5'), 90);
  assert.equal(estimateCostUSD(usage, 'claude-opus-4-7'), 90);
  assert.equal(estimateCostUSD(usage, 'sonnet'), 18);
  assert.equal(estimateCostUSD(usage, 'haiku'), 6);
  assert.equal(estimateCostUSD(usage, 'mystery-model'), 18);
});

test('runClaudeCli: interrupted Opus estimates use current rates and preserve reported costs (BRO-4497)', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { runClaudeCli } = await import('./claude-cli.js');
  const dir = mkdtempSync(join(tmpdir(), 'claude-cli-opus-cost-'));
  try {
    const bin = join(dir, 'claude');
    for (const reportedCost of [null, 1.23, 0]) {
      const events = [{
        type: 'assistant', message: { usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 } },
      }];
      if (reportedCost !== null) events.push({ type: 'result', total_cost_usd: reportedCost });
      const output = events.map(event => `echo '${JSON.stringify(event)}'`).join('\n');
      writeFileSync(bin, `#!/bin/sh\n${output}\nkill -KILL $$\n`, { mode: 0o755 });
      const result = await runClaudeCli({
        prompt: 'noop', cwd: dir, model: DISPATCH_OPUS, env: { CLAUDE_BIN: bin }, timeoutMs: 60000,
      });
      assert.equal(result.exitSignal, 'SIGKILL');
      assert.equal(result.costUSD, reportedCost ?? 24);
      assert.equal(result.costEstimated, reportedCost === null);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('estimateCostUSD: 1h cache writes price at 2x, 5m at 1.25x, flat fallback unchanged (BRO-3100)', () => {
  // Acceptance case from the Linear issue: flat-only field is unaffected.
  assert.equal(estimateCostUSD({ cache_creation_input_tokens: 1_000_000 }, 'claude-opus-5'), 18.75);
  // Same 1M tokens, but supplied as a 1h-TTL write via the nested breakdown: 2x not 1.25x.
  assert.equal(
    estimateCostUSD({ cache_creation: { ephemeral_1h_input_tokens: 1_000_000 } }, 'claude-opus-5'),
    30,
  );
  // 5m-TTL writes keep the 1.25x rate.
  assert.equal(
    estimateCostUSD({ cache_creation: { ephemeral_5m_input_tokens: 1_000_000 } }, 'claude-opus-5'),
    18.75,
  );
  // Mixed split prices each duration separately, not just the larger one.
  assert.equal(
    estimateCostUSD(
      { cache_creation: { ephemeral_1h_input_tokens: 1_000_000, ephemeral_5m_input_tokens: 1_000_000 } },
      'claude-opus-5',
    ),
    48.75,
  );
});

// ---------------------------------------------------------------------------
// Task #1768: spawn('claude', ...) resolved the binary by bare name through
// PATH, and launchd-parented plists carry a minimal PATH with no
// ~/.local/bin — 9 ENOENT spawn failures across 8 days. resolveClaudeBin()
// replaces PATH lookup with explicit resolution. These tests build FAKE
// candidate locations under a tmpdir (never assert against this machine's
// real ~/.local/bin/claude) so they hold on CI runners too, where no
// `claude` binary is installed at all.
// ---------------------------------------------------------------------------
import { resolveClaudeBin } from './claude-cli.js';

function fakeExecutable(dir, relPath) {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, '#!/bin/sh\necho fake\n');
  fs.chmodSync(full, 0o755);
  return full;
}

test('resolveClaudeBin: returns an absolute, existing, executable path under a minimal-PATH env with only ~/.local/bin/claude present', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-bin-'));
  const expected = fakeExecutable(home, '.local/bin/claude');

  const got = resolveClaudeBin({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home });

  assert.equal(got, expected);
  assert.ok(path.isAbsolute(got), 'must be an absolute path, not a bare name');
  assert.ok(fs.existsSync(got));
  assert.doesNotThrow(() => fs.accessSync(got, fs.constants.X_OK));
});

test('resolveClaudeBin: env.CLAUDE_BIN wins over the candidate list when executable', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-bin-'));
  fakeExecutable(home, '.local/bin/claude'); // present but should be skipped
  const override = fakeExecutable(home, 'custom/claude');

  const got = resolveClaudeBin({ HOME: home, CLAUDE_BIN: override });

  assert.equal(got, override);
});

test('resolveClaudeBin: a stale/garbage CLAUDE_BIN fails open — falls through to the candidate list', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-bin-'));
  const expected = fakeExecutable(home, '.local/bin/claude');

  const got = resolveClaudeBin({ HOME: home, CLAUDE_BIN: '/no/such/binary' });

  assert.equal(got, expected);
});

test('resolveClaudeBin: falls back to the bare string "claude" when nothing resolves (never regress a working PATH)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-bin-empty-'));

  // Empty candidate list injected explicitly — this machine's real global
  // candidates (e.g. /Applications/cmux.app/.../claude) would otherwise
  // resolve and make this "nothing found" case untestable in dev.
  const got = resolveClaudeBin({ HOME: home }, []);

  assert.equal(got, 'claude');
});

test('resolveClaudeBin: a DIRECTORY named claude never shadows a real binary later in the list', () => {
  // fs.accessSync(dir, X_OK) succeeds on any directory with search permission,
  // so an accessSync-only check selects the directory and then dies EACCES at
  // spawn — pointing at the wrong cause. Verified 2026-08-18; regression guard
  // for the ship-check finding on task #1768.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-bin-dir-'));
  const decoy = path.join(dir, 'claude');
  fs.mkdirSync(decoy);                       // a DIRECTORY, not a file
  const real = path.join(dir, 'real-claude');
  fs.writeFileSync(real, '#!/bin/sh\necho ok\n');
  fs.chmodSync(real, 0o755);

  // Decoy first in preference order — it must be skipped, not selected.
  const got = resolveClaudeBin({ HOME: dir }, [decoy, real]);

  assert.equal(got, real, 'directory candidate must be skipped in favour of the real executable');
});

test('resolveClaudeBin: HOME missing from env still resolves (same os.homedir() fallback as strippedEnv)', () => {
  const got = resolveClaudeBin({});
  assert.ok(typeof got === 'string' && got.length > 0);
});

// ── task #1768 ship-check follow-ups (Codex + gpt-5.4-mini, 2026-08-18) ─────
import { pathWithClaudeBinDir } from './claude-cli.js';

test('resolveClaudeBin: a RELATIVE CLAUDE_BIN is rejected, not silently honoured', () => {
  // A relative pin resolves against the cwd, which differs per dispatch —
  // honouring it would run a different binary depending on where the job ran.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-bin-rel-'));
  const real = path.join(dir, 'claude');
  fs.writeFileSync(real, '#!/bin/sh\necho ok\n');
  fs.chmodSync(real, 0o755);

  const got = resolveClaudeBin({ HOME: dir, CLAUDE_BIN: './claude' }, [real]);

  assert.equal(got, real, 'relative CLAUDE_BIN must fall through to candidate probing');
});

test('resolveClaudeBin: an unusable CLAUDE_BIN pin still falls through (fail open, never fail closed)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-bin-stale-'));
  const real = path.join(dir, 'claude');
  fs.writeFileSync(real, '#!/bin/sh\necho ok\n');
  fs.chmodSync(real, 0o755);

  const got = resolveClaudeBin({ HOME: dir, CLAUDE_BIN: '/nonexistent/claude' }, [real]);

  assert.equal(got, real, 'a stale pin must not take the dispatcher down');
});

test('pathWithClaudeBinDir: prepends the resolved binary dir and never duplicates it', () => {
  const out = pathWithClaudeBinDir('/usr/bin:/bin');
  const parts = out.split(path.delimiter).filter(Boolean);

  assert.ok(parts.includes('/usr/bin'), 'existing PATH entries are preserved');
  assert.equal(parts.length, new Set(parts).size, 'no duplicate PATH entries');

  // Idempotent: feeding its own output back must not grow the PATH.
  assert.equal(pathWithClaudeBinDir(out), out, 'must be idempotent');
});

test('buildBudgetPreamble warns against run_in_background for needed results (BRO-2741)', async () => {
  // Deliberately in the runner preamble, NOT in buildLinearSeed: the preamble
  // is prepended to every headless prompt regardless of dispatcher, so this
  // covers the bsc-next path too -- and the Linear seed is also used for
  // mode:'tab', where an interactive session does not teardown-kill and the
  // warning would simply be false.
  //
  // This is the ONLY surviving half of the original BRO-2741 change. The
  // mechanical detection that went with it was reverted: see the commit that
  // removed it. Empirically, 65 of 155 real job logs contain a killed-task row
  // and 64 of those recorded job-done, because the dominant killed command is
  // scripts/lib/wait-for-run.sh -- this repo's own documented CI-wait idiom.
  // Advisory guidance is safe; failing a job on that signal is not.
  const runner = await import('./bsc-runner.js');
  const { buildBudgetPreamble } = runner.default || runner;
  const preamble = buildBudgetPreamble(120 * 60 * 1000);

  // NOT /killed/ — the pre-existing "hard-killed after N minutes" sentence
  // already satisfies that, so it passed even with this whole guidance deleted
  // (adversarial review). Assert the specific clause instead.
  assert.match(
    preamble,
    /does not survive the end of your turn/,
    'must state that background work dies at end of turn'
  );
  assert.match(preamble, /turn-sized batches/, 'must give the worker somewhere to go instead');
  // Gate 6 (fix it, fix its cousins, fix the cause) is headless-exempt, so the
  // preamble is the only thing asking jobs for the record (BRO-4134).
  assert.match(preamble, /PREVENTION: <[^>]+> ; cousins: </, 'must ask headless jobs for the PREVENTION line');
  assert.match(preamble, /NO-PREVENTION: <reason>/, 'must name the non-fix escape');

  // The properties that actually matter are the two things it must NOT do, and
  // they are what a future edit is most likely to break.
  assert.doesNotMatch(
    preamble,
    /(do not|don't|never) use run_in_background/i,
    'a blanket ban would push CI waits (wait-for-run.sh) into the foreground and burn the time budget'
  );
  assert.doesNotMatch(
    preamble,
    /\b\d{2,}\s+items\b/,
    'no task-specific counts -- this text is prepended to every headless prompt regardless of task'
  );
});

// ── BRO-3053: an OS kill must be distinguishable from any other abrupt exit ──
//
// `child.on('close', (code) => …)` DROPPED the second argument, so a process
// killed by the kernel reported the same `exit null` as any other non-zero end.
// Two headless jobs died ~90s after spawn on 2026-09-08 with logs that simply
// stop mid-stream, and nothing in the pipeline could say whether the OS killed
// them — which is how a whole root-cause theory got built on host memory gauges
// that turned out to mean nothing. This test runs the REAL runClaudeCli against
// a stub binary that takes a genuine SIGKILL, so it fails if the argument is
// ever dropped again.
test('runClaudeCli: a SIGKILLed child reports exitSignal and says so in errorDetail (BRO-3053)', async () => {
  const { mkdtempSync, writeFileSync, chmodSync, readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { runClaudeCli, STAGES } = await import('./claude-cli.js');

  const dir = mkdtempSync(join(tmpdir(), 'claude-cli-sigkill-'));
  const bin = join(dir, 'claude');
  // Emits one stream line, then takes a real SIGKILL — the same shape Node sees
  // when the kernel kills a child (code=null, signal='SIGKILL'). Self-inflicted
  // only so the test is deterministic.
  writeFileSync(bin, '#!/bin/sh\necho \'{"type":"system","subtype":"init"}\'\nkill -KILL $$\nsleep 60\n');
  chmodSync(bin, 0o755);
  const logFile = join(dir, 'run.log');

  const r = await runClaudeCli({
    prompt: 'noop',
    cwd: dir,
    // CLAUDE_BIN is the documented operator pin and the only injection point
    // for the spawned binary (resolveClaudeBin reads it off the spawn env).
    env: { CLAUDE_BIN: bin },
    logFile,
    timeoutMs: 60000,
  });

  assert.equal(r.exitSignal, 'SIGKILL', 'the signal must survive into the result');
  assert.equal(r.exitCode, null, 'a signalled exit carries a null code');
  assert.match(String(r.errorDetail), /killed by SIGKILL/);
  // Deliberately still the existing stage, not a new spelling: classifyFailure
  // and the CONTENT_STAGES/INFRA_STAGES sets switch on these strings, so a new
  // value would silently fall out of both and change retry/breaker behaviour.
  assert.equal(r.stage, STAGES.ERROR);
  assert.match(readFileSync(logFile, 'utf8'), /signal=SIGKILL/, 'the run log must record it too');
});

// ── BRO-2971: spawn-level resource starvation must not read as auth revoked ──
//
// authPing()'s consumer (claude-auth-health.js) used to page the owner with
// "OAuth token revoked — run `claude auth login`" for a spawnSync that never
// even reached the auth handshake: ETIMEDOUT, ENOMEM, or an OS/jetsam signal
// kill (exit 143=SIGTERM, 137=SIGKILL). classifyAuthPingFailure is the pure
// decision that keeps those two shapes apart; these tests never spawn a real
// process, they build the spawnSync-result shape directly.
import { classifyAuthPingFailure, AUTH_PING_REASONS, worseAuthPingReason } from './claude-cli.js';

test('classifyAuthPingFailure: ETIMEDOUT and ENOMEM spawn errors classify as spawn-starved', () => {
  assert.equal(
    classifyAuthPingFailure({ error: Object.assign(new Error('spawnSync claude ETIMEDOUT'), { code: 'ETIMEDOUT' }) }),
    AUTH_PING_REASONS.SPAWN_STARVED
  );
  assert.equal(
    classifyAuthPingFailure({ error: Object.assign(new Error('spawnSync claude ENOMEM'), { code: 'ENOMEM' }) }),
    AUTH_PING_REASONS.SPAWN_STARVED
  );
});

test('classifyAuthPingFailure: a signal-based exit (143=SIGTERM, 137=SIGKILL) classifies as spawn-starved', () => {
  assert.equal(classifyAuthPingFailure({ status: 143, signal: null }), AUTH_PING_REASONS.SPAWN_STARVED);
  assert.equal(classifyAuthPingFailure({ status: 137, signal: null }), AUTH_PING_REASONS.SPAWN_STARVED);
  // spawnSync's own `signal` field set directly (no shell exit-code proxy needed).
  assert.equal(classifyAuthPingFailure({ status: null, signal: 'SIGTERM' }), AUTH_PING_REASONS.SPAWN_STARVED);
});

test('classifyAuthPingFailure: a clean non-zero exit (e.g. "Not logged in") classifies as auth-rejected, NOT spawn-starved', () => {
  assert.equal(classifyAuthPingFailure({ status: 1, signal: null }), AUTH_PING_REASONS.AUTH_REJECTED);
});

test('classifyAuthPingFailure: a spawn error whose code is not a starvation code (e.g. ENOENT) is spawn-error, distinct from BOTH other reasons', () => {
  const reason = classifyAuthPingFailure({ error: Object.assign(new Error('spawnSync claude ENOENT'), { code: 'ENOENT' }) });
  assert.equal(reason, AUTH_PING_REASONS.SPAWN_ERROR);
  assert.notEqual(reason, AUTH_PING_REASONS.SPAWN_STARVED);
  assert.notEqual(reason, AUTH_PING_REASONS.AUTH_REJECTED);
});

// Adversarial-review finding (BRO-2971): the original version treated ANY
// signal as spawn-starved, so a binary CRASH (SIGSEGV/SIGABRT) would have
// told on-call to free memory for what's actually a defect in the binary.
// Only SIGTERM/SIGKILL — the two an OS/jetsam resource kill or a wall-clock
// timeout kill actually sends — count as starvation; other signals are
// spawn-error, still distinct from an actual auth rejection.
test('classifyAuthPingFailure: a crash signal (SIGSEGV) is spawn-error, NOT spawn-starved', () => {
  assert.equal(classifyAuthPingFailure({ status: null, signal: 'SIGSEGV' }), AUTH_PING_REASONS.SPAWN_ERROR);
  assert.equal(classifyAuthPingFailure({ status: null, signal: 'SIGABRT' }), AUTH_PING_REASONS.SPAWN_ERROR);
});

// Adversarial-review finding (BRO-2971): preflightAuth's original merge of
// the two authPing() probe reasons collapsed 'spawn-error' straight into
// 'auth-rejected', so a missing/broken `claude` binary (ENOENT on BOTH
// probes) still produced the "re-run claude auth login" framing. Priority
// order matters: spawn-starved > spawn-error > auth-rejected.
test('worseAuthPingReason: spawn-starved outranks everything, spawn-error outranks auth-rejected, order-independent', () => {
  const { SPAWN_STARVED, SPAWN_ERROR, AUTH_REJECTED } = AUTH_PING_REASONS;
  assert.equal(worseAuthPingReason(SPAWN_STARVED, AUTH_REJECTED), SPAWN_STARVED);
  assert.equal(worseAuthPingReason(AUTH_REJECTED, SPAWN_STARVED), SPAWN_STARVED, 'must not depend on argument order');
  assert.equal(worseAuthPingReason(SPAWN_ERROR, AUTH_REJECTED), SPAWN_ERROR, 'spawn-error must NOT collapse into auth-rejected');
  assert.equal(worseAuthPingReason(AUTH_REJECTED, SPAWN_ERROR), SPAWN_ERROR);
  assert.equal(worseAuthPingReason(SPAWN_STARVED, SPAWN_ERROR), SPAWN_STARVED, 'spawn-starved outranks spawn-error too');
  assert.equal(worseAuthPingReason(AUTH_REJECTED, AUTH_REJECTED), AUTH_REJECTED, 'only wins when BOTH probes actually ran and said no');
});

test('authPing: maps a real spawnSync-shaped ETIMEDOUT failure and a clean "Not logged in" failure to DIFFERENT reasons', async () => {
  // Exercise the actual authPing() code path (not just the extracted
  // classifier) against two fake `claude` binaries, so the assertion holds
  // even if authPing's own wiring of classifyAuthPingFailure ever drifts.
  const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { authPing } = await import('./claude-cli.js');

  // A clean run that exits 0 but never produced a pong (the "Not logged in"
  // shape): valid JSON envelope, is_error:false, unrelated result text.
  const dir = mkdtempSync(join(tmpdir(), 'claude-cli-authping-'));
  const notLoggedIn = join(dir, 'claude');
  writeFileSync(notLoggedIn, `#!/bin/sh\necho '{"is_error":false,"result":"Not logged in - Please run /login"}'\n`);
  chmodSync(notLoggedIn, 0o755);

  const rejected = authPing({ CLAUDE_BIN: notLoggedIn });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, AUTH_PING_REASONS.AUTH_REJECTED);

  // A signal-killed run (the OS/jetsam resource-starvation shape): takes a
  // real SIGTERM before it can produce any output at all.
  const starved = join(dir, 'claude-starved');
  writeFileSync(starved, '#!/bin/sh\nkill -TERM $$\nsleep 5\n');
  chmodSync(starved, 0o755);

  const starvedResult = authPing({ CLAUDE_BIN: starved });
  assert.equal(starvedResult.ok, false);
  assert.equal(starvedResult.reason, AUTH_PING_REASONS.SPAWN_STARVED);

  assert.notEqual(rejected.reason, starvedResult.reason, 'spawn-level starvation must map to a DIFFERENT reason than a clean auth rejection');
});

test('runClaudeCli: every result carries exitSignal, present-and-null on ordinary exits (BRO-3053)', async () => {
  const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { runClaudeCli } = await import('./claude-cli.js');

  const dir = mkdtempSync(join(tmpdir(), 'claude-cli-exit3-'));
  const bin = join(dir, 'claude');
  writeFileSync(bin, '#!/bin/sh\nexit 3\n');
  chmodSync(bin, 0o755);

  const r = await runClaudeCli({ prompt: 'noop', cwd: dir, env: { CLAUDE_BIN: bin }, timeoutMs: 60000 });
  assert.equal(r.exitCode, 3);
  assert.equal(r.exitSignal, null, 'present and null, never undefined — consumers test === "SIGKILL"');
  assert.ok(!/killed by/.test(String(r.errorDetail)), 'an ordinary non-zero exit must not claim it was killed');
});

test('buildBudgetPreamble tells headless workers how to end, and its own closing scores clean (BRO-7664)', async () => {
  // Class guard: 14 of 23 stopped-short runs ended on the interactive
  // "Keep this tab open" closing. The preamble must ban it AND the closing it
  // recommends must classify clean, so the advice can never drift into
  // another stopped-short phrase.
  const runner = await import('./bsc-runner.js');
  const { buildBudgetPreamble } = runner.default || runner;
  const { classifyHeadlessResult } = (await import('./headless-result-classifier.js')).default
    ? (await import('./headless-result-classifier.js')).default
    : await import('./headless-result-classifier.js');
  const preamble = buildBudgetPreamble(120 * 60 * 1000);
  assert.match(preamble, /\[HEADLESS ENDING\]/);
  assert.match(preamble, /never end on "Keep this tab open"/);
  assert.match(preamble, /wait-for-run\.sh/);
  assert.equal(classifyHeadlessResult('Fix is on the land branch.\n\nNothing is running here; keep this tab only if you want to continue BRO-1.').outcome, 'clean');
  assert.equal(classifyHeadlessResult('Fix is on the land branch.\n\nKeep this tab open.').outcome, 'stopped-short');
});
