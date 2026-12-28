// BRO-9566: the Codex runner's read-only look-up helper.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const L = require(path.join(ROOT, 'scripts/lib/codex-lookup.js'));
const Q = require(path.join(ROOT, 'scripts/lib/codex-lookup-queue.js'));
const H = require(path.join(ROOT, 'scripts/lib/codex-lookup-handlers.js'));
const R = require(path.join(ROOT, 'scripts/lib/codex-runner.js'));

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lookup-test-'));
const ENV = { LINEAR_API_KEY: 'lin_api_' + 'x'.repeat(30), POSTHOG_PERSONAL_API_KEY: 'phx_' + 'y'.repeat(30), SENTRY_AUTH_TOKEN: 's'.repeat(40), SENTRY_ORG: 'org', GH_TOKEN: 'g'.repeat(40) };

test('parseRequest accepts the verb table and refuses everything else', () => {
  assert.equal(L.parseRequest(['linear', 'issue', 'BRO-9221']).ok, true);
  assert.deepEqual(L.parseRequest(['linear', 'comments', 'BRO-1', '--limit', '5']).flags, { limit: '5' });
  for (const bad of [
    ['curl', 'https://example.com'],
    ['linear', 'issue', 'BRO-1 } mutation { issueDelete'],
    ['linear', 'issue', '../../etc/passwd'],
    ['linear', 'comments', 'BRO-1', '--limit', '999'],
    ['linear', 'comments', 'BRO-1', '--url', 'https://x'],
    ['gh', 'runs', '--workflow', '../secrets'],
    ['sentry', 'issue', 'abc'],
    ['gh', 'log', '1', '2'],
    'not an array',
  ]) assert.equal(L.parseRequest(bad).ok, false, JSON.stringify(bad));
});

test('a refused request never echoes its argument values', () => {
  const r = L.parseRequest(['linear', 'issue', 'SECRET-VALUE-123']);
  assert.equal(r.ok, false);
  assert.ok(!r.error.includes('SECRET-VALUE'));
});

test('guardHogQL allows read-only aggregate queries and blocks writes and reader PII', () => {
  const ok = L.guardHogQL("SELECT count() FROM events WHERE event = 'biz_page_view'");
  assert.equal(ok.ok, true);
  assert.match(ok.query, /LIMIT 200$/);
  assert.equal(L.guardHogQL('SELECT event FROM events LIMIT 50').query, 'SELECT event FROM events LIMIT 50');
  for (const bad of [
    'DELETE FROM events',
    'INSERT INTO x VALUES (1)',
    'SELECT 1; DROP TABLE events',
    'SELECT properties.email FROM events',
    'SELECT person.properties FROM events',
    'SELECT distinct_id FROM events',
    "SELECT properties.$ip FROM events",
    'SELECT * FROM persons',
    'SELECT * FROM session_replay_events',
    "SELECT * FROM url('http://x', CSV)",
    'SELECT 1 FROM events LIMIT 5000',
    '/* hide */ DELETE FROM events',
    'SELECT person_id, distinct_id FROM person_distinct_id_overrides',
    'SELECT * FROM events',
    'SELECT properties FROM events',
    "SELECT properties['email'] FROM events",
    "SELECT JSONExtractString(properties, concat('em', 'ail')) FROM events",
    "SELECT count() FROM events WHERE event = 'x' -- tail",
  ]) assert.equal(L.guardHogQL(bad).ok, false, bad);
  for (const good of [
    'SELECT count(*) FROM events',
    "SELECT count() FROM events WHERE event = 'email_captured'",
    "SELECT count()\nFROM events\n\tWHERE event = 'x'",
    "SELECT count() FROM events WHERE event = '$pageview' AND properties.$pathname LIKE '/biz%'",
    'SELECT event, count() FROM events GROUP BY event ORDER BY count() DESC LIMIT 20',
  ]) assert.equal(L.guardHogQL(good).ok, true, good);
});

test('redactOutput removes keys, emails and IPs', () => {
  const out = L.redactOutput(`key ${ENV.LINEAR_API_KEY} mail a.reader@example.com from 203.0.113.9 tok phc_${'z'.repeat(30)} sntrys_${'q'.repeat(30)}`, ENV, R.redactSecrets);
  assert.ok(!out.includes('lin_api_'));
  assert.ok(!out.includes('a.reader@example.com'));
  assert.ok(!out.includes('203.0.113.9'));
  assert.ok(!out.includes('phc_'));
  assert.ok(!out.includes('sntrys_'));
});

test('capText cuts at the byte cap and says so', () => {
  const r = L.capText('a'.repeat(30000), 1000);
  assert.equal(r.truncated, true);
  assert.match(r.text, /truncated/);
  assert.equal(L.capText('short', 1000).truncated, false);
});

test('serverEnv keeps only the read keys and plumbing', () => {
  const e = L.serverEnv({ ...ENV, PATH: '/bin', ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o', RESEND_API_KEY: 'r', BRIGHTDATA_TOKEN: 'b' });
  assert.equal(e.LINEAR_API_KEY, ENV.LINEAR_API_KEY);
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'RESEND_API_KEY', 'BRIGHTDATA_TOKEN']) assert.equal(e[k], undefined, k);
});

const handlers = {
  linear: async (req) => `card ${req.positional[0]} owner a.reader@example.com`,
  posthog: async (req, ctx) => `ran ${ctx.hogql}`,
  sentry: async () => { throw new Error('Sentry API 500'); },
  github: async () => 'runs',
};

test('handleRequest: answers, refuses, reports a missing key as UNAVAILABLE and enforces caps', async () => {
  const state = { counts: {} };
  const ask = (argv, env = ENV) => Q.handleRequest(JSON.stringify({ argv }), { handlers, env, state, redactSecrets: R.redactSecrets });
  let r = await ask(['linear', 'issue', 'BRO-1']);
  assert.equal(r.response.ok, true);
  assert.match(r.response.text, /\[email\]/);
  assert.equal(r.entry.call, 'linear issue "BRO-1"');
  r = await ask(['posthog', 'sql', 'SELECT count() FROM events']);
  assert.match(r.response.text, /LIMIT 200/);
  r = await ask(['sentry', 'issue', '123']);
  assert.equal(r.response.ok, false);
  assert.match(r.response.error, /Sentry API 500/);
  r = await ask(['posthog', 'sql', 'SELECT 1'], { LINEAR_API_KEY: 'x' });
  assert.match(r.response.error, /^UNAVAILABLE/);
  const capped = { counts: { total: L.CALL_CAPS.total } };
  r = await Q.handleRequest(JSON.stringify({ argv: ['gh', 'runs'] }), { handlers, env: ENV, state: capped, redactSecrets: R.redactSecrets });
  assert.match(r.response.error, /limit reached/);
});

test('handleRequest times out a hung handler', async () => {
  const r = await Q.handleRequest(JSON.stringify({ argv: ['gh', 'runs'] }), { handlers: { github: () => new Promise(() => {}) }, env: ENV, state: { counts: {} }, timeoutMs: 50 });
  assert.equal(r.response.ok, false);
  assert.match(r.response.error, /timed out/);
});

test('queue: a symlinked request is never read, and the server transcript records every call', async () => {
  const dir = tmp();
  const transcript = path.join(tmp(), 't.jsonl');
  const secret = path.join(tmp(), 'secret.txt');
  fs.writeFileSync(secret, '{"argv":["linear","issue","BRO-7"]} TOPSECRET');
  fs.symlinkSync(secret, path.join(dir, 'req-aaaaaaaa1.json'));
  Q.writeExclusive(dir, 'req-bbbbbbbb2.json', JSON.stringify({ argv: ['linear', 'issue', 'BRO-2'] }));
  const n = await Q.serveOnce({ dir, transcript, handlers, env: ENV, state: { counts: {} }, redactSecrets: R.redactSecrets });
  assert.equal(n, 2);
  const linkRes = JSON.parse(fs.readFileSync(path.join(dir, 'res-aaaaaaaa1.json'), 'utf8'));
  assert.equal(linkRes.ok, false);
  assert.ok(!JSON.stringify(linkRes).includes('TOPSECRET'));
  const okRes = JSON.parse(fs.readFileSync(path.join(dir, 'res-bbbbbbbb2.json'), 'utf8'));
  assert.equal(okRes.ok, true);
  const lines = fs.readFileSync(transcript, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.ok(fs.readFileSync(secret, 'utf8').includes('TOPSECRET'), 'the link target is untouched');
});

test('writeExclusive will not write through a planted symlink', () => {
  const dir = tmp();
  const target = path.join(tmp(), 'victim.txt');
  fs.writeFileSync(target, 'keep');
  fs.symlinkSync(target, path.join(dir, 'res-cccccccc3.json'));
  Q.writeExclusive(dir, 'res-cccccccc3.json', '{"ok":true}');
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep');
});

test('serve + ask: end to end through the file queue, and ask says unavailable without a server', async () => {
  const dir = tmp();
  const transcript = path.join(tmp(), 't.jsonl');
  assert.deepEqual(await Q.ask(dir, ['gh', 'runs']), { unavailable: true });
  let stop = false;
  const serving = Q.serve({ dir, transcript, ttlMs: 20_000, parentPid: process.pid, pollMs: 20, handlers, env: ENV, redactSecrets: R.redactSecrets, shouldStop: () => stop });
  await new Promise((r) => setTimeout(r, 60));
  const r = await Q.ask(dir, ['gh', 'runs'], { pollMs: 20 });
  assert.equal(r.ok, true);
  assert.equal(r.text, 'runs');
  stop = true;
  assert.equal(await serving, 'stopped');
  const ev = L.transcriptForCheck(fs.readFileSync(transcript, 'utf8'));
  assert.equal(ev.count, 1);
  assert.match(ev.text, /gh runs/);
  assert.match(L.transcriptSummaryLine(fs.readFileSync(transcript, 'utf8')), /^Live look-ups: 1/);
});

const DEAD_PID = 2 ** 22 + 12345;
const age = (file, ms) => { const t = new Date(Date.now() - ms); fs.utimesSync(file, t, t); };

test('ask treats a ready file left by a dead server as unavailable', async () => {
  const dir = tmp();
  const ready = path.join(dir, Q.READY_FILE);
  fs.writeFileSync(ready, JSON.stringify({ pid: DEAD_PID }));
  age(ready, 5 * 60_000); // no heartbeat since the server died
  assert.deepEqual(await Q.ask(dir, ['gh', 'runs']), { unavailable: true });
  // A link or a directory under the ready name is never a live server, however fresh.
  fs.unlinkSync(ready);
  fs.symlinkSync(path.join(tmp(), 'nowhere'), ready);
  assert.equal(Q.serverLive(dir), false);
});

test('serverLive: a beat from the future is not a beat, and a server older than the heartbeat is found by its pid', () => {
  const dir = tmp();
  const ready = path.join(dir, Q.READY_FILE);
  fs.writeFileSync(ready, JSON.stringify({ pid: DEAD_PID }));
  assert.equal(Q.serverLive(dir), true, 'a ready file just written is a live server');
  // Codex can write this directory: a `touch -d tomorrow` must not read as live for ever.
  const future = new Date(Date.now() + 24 * 3600_000);
  fs.utimesSync(ready, future, future);
  assert.equal(Q.serverLive(dir), false);
  // A server from before the heartbeat never bumps the file; outside a sandbox its pid still answers.
  fs.writeFileSync(ready, JSON.stringify({ pid: process.pid }));
  age(ready, 5 * 60_000);
  assert.equal(Q.serverLive(dir), true);
  fs.writeFileSync(ready, 'not json');
  age(ready, 5 * 60_000);
  assert.equal(Q.serverLive(dir), false);
});

test('ask gives up as soon as the server is gone, not after the whole timeout', async () => {
  const dir = tmp();
  const ready = path.join(dir, Q.READY_FILE);
  fs.writeFileSync(ready, JSON.stringify({ pid: DEAD_PID })); // fresh: live when the request is sent
  const t0 = Date.now();
  setTimeout(() => age(ready, 5 * 60_000), 150); // the server dies: no more beats
  assert.deepEqual(await Q.ask(dir, ['gh', 'runs'], { timeoutMs: 20_000, pollMs: 20 }), { unavailable: true });
  assert.ok(Date.now() - t0 < 5_000, 'well inside the 20 s timeout');
  // The narrow race: the server writes the answer and stops between ask's look for it and its liveness check.
  // The answer wins. `live` is ask's own seam for this: the second call is the in-loop check.
  const dir2 = tmp();
  fs.writeFileSync(path.join(dir2, Q.READY_FILE), JSON.stringify({ pid: DEAD_PID }));
  let calls = 0;
  const live = (d) => {
    calls += 1;
    if (calls === 1) return Q.serverLive(d);
    const req = fs.readdirSync(d).find((n) => n.startsWith('req-'));
    fs.writeFileSync(path.join(d, req.replace('req-', 'res-')), JSON.stringify({ ok: true, text: 'late but there' }));
    return false;
  };
  assert.deepEqual(await Q.ask(dir2, ['gh', 'runs'], { timeoutMs: 20_000, pollMs: 20, live }), { ok: true, text: 'late but there' });
  assert.equal(calls, 2);
});

// BRO-9921: Codex's sandbox (bubblewrap) has its own pid namespace, so the server's pid never exists for the client.
// Every look-up of the helper's first week answered "not running" because ask() asked the kernel about that pid.
test('ask reaches a server whose pid it cannot see: the heartbeat, not the pid, says the server is running', async () => {
  const dir = tmp();
  const ready = path.join(dir, Q.READY_FILE);
  let stop = false;
  const serving = Q.serve({ dir, transcript: path.join(tmp(), 't.jsonl'), ttlMs: 20_000, parentPid: process.pid, pollMs: 20, heartbeatMs: 20, handlers, env: ENV, redactSecrets: R.redactSecrets, shouldStop: () => stop });
  // What the client sees from inside the sandbox: a pid that is not there. Aged, so only a beating server makes it live.
  fs.writeFileSync(ready, JSON.stringify({ pid: DEAD_PID }));
  age(ready, 5 * 60_000);
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(Date.now() - fs.statSync(ready).mtimeMs < 5_000, 'the server keeps the ready file fresh');
  const r = await Q.ask(dir, ['gh', 'runs'], { pollMs: 20 });
  assert.equal(r.ok, true);
  assert.equal(r.text, 'runs');
  stop = true;
  assert.equal(await serving, 'stopped');
  assert.equal(fs.existsSync(ready), false, 'a stopped server removes its ready file');
  assert.ok(Q.HEARTBEAT_STALE_MS >= 5 * Q.HEARTBEAT_MS, 'a few missed beats never read as a dead server');
});

test('the real client answers from inside a pid namespace of its own (what the Codex sandbox is)', async (t) => {
  const { spawn, spawnSync } = require('node:child_process');
  const probe = spawnSync('unshare', ['-U', '-r', '-p', '-f', 'true'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    t.skip(`unshare cannot create a user and pid namespace here: ${String((probe.error && probe.error.message) || probe.stderr || `exit ${probe.status}`).trim().slice(0, 160)}`);
    return;
  }
  const dir = tmp();
  const transcript = path.join(tmp(), 't.jsonl');
  // A server process of its own (as the runner starts one), with a stub handler in place of the real GitHub read.
  const server = spawn(process.execPath, ['-e', `
    const Q = require(${JSON.stringify(path.join(ROOT, 'scripts/lib/codex-lookup-queue.js'))});
    Q.serve({ dir: ${JSON.stringify(dir)}, transcript: ${JSON.stringify(transcript)}, ttlMs: 30000, pollMs: 20, env: ${JSON.stringify(ENV)},
      handlers: { github: async () => 'answered across the namespace' } }).then(() => process.exit(0));
  `], { stdio: 'ignore' });
  try {
    const until = Date.now() + 10_000;
    while (!fs.existsSync(path.join(dir, Q.READY_FILE)) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    assert.ok(fs.existsSync(path.join(dir, Q.READY_FILE)), 'the server started');
    const seen = spawnSync('unshare', ['-U', '-r', '-p', '-f', 'sh', '-c', `kill -0 ${server.pid} 2>/dev/null && echo visible || echo hidden`], { encoding: 'utf8' });
    assert.equal(seen.stdout.trim(), 'hidden', 'the namespace really hides the server pid, or this test proves nothing');
    const r = await new Promise((resolve) => {
      const c = spawn('unshare', ['-U', '-r', '-p', '-f', process.execPath, path.join(ROOT, 'scripts/codex/lookup.js'), 'gh', 'runs'], { env: { ...process.env, CODEX_LOOKUP_DIR: dir } });
      let out = '';
      c.stdout.on('data', (d) => { out += d; });
      c.stderr.on('data', (d) => { out += d; });
      c.on('close', (code) => resolve({ code, out }));
    });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /answered across the namespace/);
    assert.match(L.transcriptSummaryLine(fs.readFileSync(transcript, 'utf8')), /^Live look-ups: 1/);
  } finally {
    server.kill('SIGKILL');
  }
});

test('a loop of refused requests runs out of budget too', async () => {
  const state = { counts: {} };
  let last;
  for (let i = 0; i <= L.CALL_CAPS.total * 2; i++) last = await Q.handleRequest(JSON.stringify({ argv: ['nope', 'nope'] }), { handlers, env: ENV, state });
  assert.match(last.response.error, /request budget/);
});

test('serve stops when the queue directory is swapped out', async () => {
  const dir = tmp();
  const why = Q.serve({ dir, transcript: path.join(tmp(), 't.jsonl'), ttlMs: 20_000, parentPid: process.pid, pollMs: 20, handlers, env: ENV });
  await new Promise((r) => setTimeout(r, 60));
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir);
  assert.match(await why, /dir-(swapped|gone)/);
});

test('linear search sends its filter as a variable and flags a partial page', async () => {
  let seen;
  const graphql = async (q, vars) => { seen = { q, vars }; return { issues: { nodes: [{ identifier: 'BRO-1', title: 't', createdAt: '2026-12-08', state: { name: 'Todo' }, labels: { nodes: [] } }], pageInfo: { hasNextPage: true } } }; };
  const out = await H.linear({ verb: 'linear search', positional: [], flags: { text: '"} mutation {', 'created-after': '2026-12-07' } }, { graphql });
  assert.ok(!seen.q.includes('mutation'), 'user text never reaches the query string');
  assert.equal(seen.vars.filter.or[0].title.containsIgnoreCase, '"} mutation {');
  assert.match(out, /MORE EXIST/);
});

test('sentryEventSummary drops user, request and breadcrumbs and strips URL queries', () => {
  const s = H.sentryEventSummary({
    eventID: 'e1', dateCreated: '2026-12-09', user: { email: 'a@b.com', ip_address: '1.2.3.4' },
    tags: [{ key: 'release', value: 'abc' }, { key: 'url', value: 'https://x.com/p?token=secret' }, { key: 'user.email', value: 'a@b.com' }],
    entries: [{ type: 'request', data: { headers: [['Cookie', 'sess']] } }, { type: 'breadcrumbs', data: {} },
      { type: 'exception', data: { values: [{ type: 'E', value: 'boom', stacktrace: { frames: [{ function: 'f', filename: '/a.js?v=1', lineNo: 3, inApp: true }] } }] } }],
  });
  assert.match(s, /release abc/);
  assert.ok(!s.includes('a@b.com') && !s.includes('1.2.3.4') && !s.includes('token=secret') && !s.includes('Cookie'));
  assert.match(s, /at f \(\/a\.js:3\)/);
});

test('sentryEventSummary gives the column of a minified frame, how many frames were cut, and breadcrumb counts without their text', () => {
  const frames = Array.from({ length: 20 }, (_, i) => ({ function: `f${i}`, filename: '/chunk.js', lineNo: 1, colNo: 100 + i, inApp: false }));
  const s = H.sentryEventSummary({
    eventID: 'e1', dateCreated: '2026-12-26', tags: [],
    entries: [{ type: 'breadcrumbs', data: { values: [{ category: 'ui.click', message: 'typed a@b.com' }, { category: 'ui.click' }, { category: 'a@b.com' }] } },
      { type: 'exception', data: { values: [{ type: 'NotFoundError', value: 'removeChild', stacktrace: { frames } }] } }],
  });
  assert.match(s, /at f19 \(\/chunk\.js:1:119\)/);
  assert.match(s, /12 of 20 frames shown, 0 in our own code/);
  assert.match(s, /breadcrumbs \(counts only\): ui\.click 2, other 1/);
  assert.ok(!s.includes('a@b.com'));
});

test('gh log returns the tail of the job log', async () => {
  const doFetch = async () => ({ ok: true, text: async () => Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n') });
  const out = await H.github({ verb: 'gh log', positional: ['1'], flags: { tail: '3' } }, { env: ENV, doFetch });
  assert.match(out, /last 3 of 50/);
  assert.match(out, /line 49$/);
});

test('runner wiring: codex gets the queue dir, the check gets the transcript, the prompt names the helper', () => {
  const runner = fs.readFileSync(path.join(ROOT, 'scripts/codex/daily-runner.js'), 'utf8');
  assert.match(runner, /'--add-dir', srv\.dir/);
  assert.match(runner, /CODEX_LOOKUP_DIR: srv\.dir/);
  assert.match(runner, /LK\.transcriptForCheck\(lookupTranscripts\[card\.identifier\]/);
  assert.match(runner, /stopLookupServer\(id, srv\)/);
  assert.match(runner, /path\.join\(ROOT, 'scripts\/codex\/lookup-server\.js'\)/, 'the server runs from ROOT, never the worktree');
  const prompt = fs.readFileSync(path.join(ROOT, 'scripts/codex/runner-prompt.md'), 'utf8');
  assert.match(prompt, /node scripts\/codex\/lookup\.js/);
  assert.match(fs.readFileSync(path.join(ROOT, 'scripts/codex/check-prompt.md'), 'utf8'), /Live look-ups Codex ran/);
  // The env var survives scrubEnv, so Codex's shell can find the queue.
  assert.equal(R.scrubEnv({ CODEX_LOOKUP_DIR: '/tmp/q', LINEAR_API_KEY: 'k' }).CODEX_LOOKUP_DIR, '/tmp/q');
});
