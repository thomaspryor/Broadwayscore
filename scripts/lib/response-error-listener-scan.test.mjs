// BRO-10403: a response body reader with no 'error' listener never settles when the
// server drops the connection, and the script exits 0 half-done. This walks all of scripts/.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { scanSource, scanTree } = require('./response-error-listener-scan.js');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const count = (src, file) => scanSource(src, file).length;

test('flags a reader that only waits for end, whatever the response is called', () => {
  for (const src of [
    "https.get(u, (res) => { res.on('data', f); res.on('end', () => ok()); }).on('error', no);",
    "const q = https.request(o, r => { r.resume(); r.once(\"end\", ok); }); q.on('error', no);",
    "(s ? https : http).get(u, (res) => { res.on('data', f).on('end', ok); });",
    "const q = http.request(o); q.on('response', (answer) => { answer.on('end', ok); });",
    "function readBody(res) { return new Promise((ok) => { res.on('end', ok); }); }",
    "https.get(u, (res) => { res.pipe(ws); ws.on('finish', ok); });",
    "https.get(u, (res) => { res.on('data', f).pipe(ws); });",
    "function readBody(res, limit) { res.on('end', ok); }",
    "function onAnswer(r) { r.on('end', ok); } https.get(u, onAnswer);",
    "const onAnswer = (r) => { r.on('end', ok); }; https.get(u, onAnswer);",
    "async function f() { const res = await open(); res.on('end', ok); }",
    "function read({ res }) { res.on('end', ok); }",
    "https.get(u, (res) => { if (a) { res.on('error', no); } else { res.on('end', ok); } });",
    "https.get(u, (res) => { if (a) res.on('error', no); else res.on('end', ok); });",
    "function readBody(res, onErr) { if (onErr) res.on('error', onErr); res.on('end', ok); }",
    "function readBody(res, onErr) { onErr && res.on('error', onErr); res.on('end', ok); }",
    "https.get(u, (res) => { a ? res.on('error', no) : res.on('end', ok); });",
    "https.get(u, (res) => { switch (x) { case 1: res.on('error', no); break; default: res.on('end', ok); } });",
    "https.get(u, (res) => { if (a) { res.on('close', finish); } else { res.on('end', finish); } });",
  ]) assert.equal(count(src), 1, src);
  assert.equal(count("https.get(u, (res: IncomingMessage) => { res.on('end', ok); });", 'a.ts'), 1);
});

test('an error listener must be on the SAME response', () => {
  assert.equal(count("https.get(u, (res) => { res.on('error', no); res.on('end', ok); });"), 0);
  assert.equal(count("https.get(u, (res) => { res.on('data', f).on('error', no).on('end', ok); });"), 0);
  // one guarded reader does not cover its neighbour, nor an outer one a redirect's inner one
  assert.equal(count("https.get(u, (res) => { res.on('error', no); res.on('end', ok); }); https.get(v, (res) => { res.on('end', ok); });"), 1);
  assert.equal(count("https.get(u, (res) => { res.on('error', no); https.get(v, (res) => { res.on('end', ok); }); });"), 1);
});

test('accepts the other ways a drop is noticed', () => {
  assert.equal(count("https.get(u, (res) => { res.on('end', finish); res.on('close', finish); });"), 0);
  assert.equal(count("https.get(u, (res) => { res.on('end', finish); res.on('close', () => clearTimeout(t)); });"), 1);
  assert.equal(count("https.get(u, (res) => { res.on('end', finish); res.on('close', finish); res.pipe(ws); });"), 1, 'the pipe is still unguarded');
  assert.equal(count("https.get(u, (res) => { res.on('error', no); if (a) res.on('end', ok); else res.pipe(ws); });"), 0);
  assert.equal(count("https.get(u, (res) => { res.pipe(a); pipeline(res, ws, cb); });"), 0);
  assert.equal(count("https.get(u, (res) => {\n// response-error-ok: observer only\nres.on('end', ok); });"), 0);
  assert.equal(count("https.get(u, (res) => {\n// response-error-ok:\nres.on('end', ok); });"), 1, 'an exemption needs a reason');
});

test('ignores streams that are not responses', () => {
  for (const src of [
    "process.stdin.on('data', f).on('end', ok);",
    "http.createServer((req, res) => { req.on('end', ok); });",
    "app.get('/hook', (req, res) => { req.on('end', ok); });",
    "const child = spawn('x'); child.stdout.on('end', ok);",
  ]) assert.equal(count(src), 0, src);
});

test('scripts/ has no response reader that would hang on a dropped connection (CI gate)', () => {
  const bad = scanTree(ROOT).map((r) => `${r.file}:${r.line} ${r.name}.${r.how === 'pipe' ? 'pipe()' : "on('end')"}`);
  assert.deepEqual(bad, [], "add res.on('error', <what the request's own error handler does>) next to each");
});

test('the walk reaches nested folders and skips test files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resp-err-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'scripts/a/b'), { recursive: true });
  const bad = "https.get(u, (res) => { res.on('end', ok); });";
  fs.writeFileSync(path.join(dir, 'scripts/a/b/x.ts'), bad);
  fs.writeFileSync(path.join(dir, 'scripts/a/y.test.mjs'), bad);
  assert.deepEqual(scanTree(dir).map((r) => r.file), ['scripts/a/b/x.ts']);
});

// Real connections, dropped (or stalled) mid-body, in a child process: every https call goes to a local server.
const dropped = (body, env = {}, stall = false) => spawnSync(process.execPath, ['-e', `
  const http = require('http'), https = require('https');
  const server = http.createServer((q, r) => { r.writeHead(200, { 'content-length': 100000 }); r.write('{'); ${stall ? '' : 'setTimeout(() => { r.socket.destroy(); server.close(); }, 50);'} });
  server.listen(0, '127.0.0.1', async () => {
    const to = (...a) => http.request({ host: '127.0.0.1', port: server.address().port, timeout: ${stall ? 200 : 5000} }, a.find((x) => typeof x === 'function'));
    https.request = to; https.get = (...a) => { const q = to(...a); q.end(); return q; };
    ${body}
    console.log('SETTLED'); process.exit(0);
  });`], { encoding: 'utf8', timeout: 30000, cwd: ROOT, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } });

test('control: without the listener the script exits 0 and says nothing', () => {
  const r = dropped("await new Promise((ok, no) => { https.get('https://x.invalid', (res) => { res.on('data', () => {}); res.on('end', ok); }).on('error', no); }).catch(() => {});");
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.stdout, /SETTLED/);
});

test('a dropped image download rejects and leaves no partial file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resp-err-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const r = dropped(`const { downloadImage } = require('./scripts/enrich-west-end-shows');
    await downloadImage('https://x.invalid/a.jpg', ${JSON.stringify(path.join(dir, 'poster.jpg'))}).then(() => console.log('NO ERROR'), (e) => console.log('REJECTED ' + e.message));
    await new Promise((ok) => setTimeout(ok, 100));`);
  assert.match(r.stdout, /REJECTED aborted/, r.stderr.slice(-400));
  assert.match(r.stdout, /SETTLED/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

for (const stall of [false, true]) {
  test(`Scrapingdog: an answer ${stall ? 'stalled' : 'dropped'} mid-body rejects and books exactly one ledger row`, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resp-err-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const ledger = path.join(dir, 'ledger.jsonl'); // never the real spend ledger
    const r = dropped(`const { fetchViaScrapingDog } = require('./scripts/lib/reddit-api.js');
      await fetchViaScrapingDog('https://www.reddit.com/a.json').then(() => console.log('NO ERROR'), (e) => console.log('REJECTED ' + e.message));
      await new Promise((ok) => setTimeout(ok, 100));`, { SCRAPINGDOG_API_KEY: 'fake', SCRAPER_SPEND_LEDGER_PATH: ledger }, stall);
    assert.match(r.stdout, stall ? /REJECTED .*timeout/i : /REJECTED aborted/, r.stdout.slice(-300) + r.stderr.slice(-300));
    const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.provider === 'scrapingdog');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].success, false);
    if (!stall) assert.ok(rows[0].credits > 0, `a 200 that was answered is billed: ${JSON.stringify(rows[0])}`);
  });
}
