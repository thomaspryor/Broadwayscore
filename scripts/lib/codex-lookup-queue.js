'use strict';
// BRO-9566: the file queue between the keyless Codex client (scripts/codex/lookup.js) and the
// look-up server (scripts/codex/lookup-server.js). Codex can write this directory, so every read
// refuses links and non-files, every write refuses to follow or replace an existing name, and the
// evidence the Claude check reads is the server's own transcript (outside this directory).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const L = require('./codex-lookup.js');

const READY_FILE = 'server.json';
const ID_RE = /^[A-Za-z0-9]{8,40}$/;
const REQ_RE = /^req-([A-Za-z0-9]{8,40})\.json$/;
const C = fs.constants;

const newId = () => crypto.randomBytes(12).toString('hex');

/** Read and remove one request file; null when it is not a small regular file (a link, a FIFO, too big). */
function takeRequest(dir, name) {
  const p = path.join(dir, name);
  let fd;
  try {
    fd = fs.openSync(p, C.O_RDONLY | C.O_NOFOLLOW | (C.O_NONBLOCK || 0));
  } catch { try { fs.unlinkSync(p); } catch { /* gone */ } return null; }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > L.MAX_REQUEST_BYTES || st.nlink > 1) return null;
    const buf = Buffer.alloc(st.size);
    fs.readSync(fd, buf, 0, st.size, 0);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
    try { fs.unlinkSync(p); } catch { /* already gone */ }
  }
}

/** Write a file the reader can trust was ours: O_EXCL on a temp name, then an atomic rename. */
function writeExclusive(dir, name, text) {
  const tmp = path.join(dir, `.${name}.${newId()}.tmp`);
  const fd = fs.openSync(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o644);
  try { fs.writeSync(fd, text); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, path.join(dir, name));
}

function dirIdentity(dir) {
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error('queue path is not a directory');
  return `${st.dev}:${st.ino}`;
}

function withTimeout(promise, ms) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`timed out after ${Math.round(ms / 1000)} s`)), ms); })]).finally(() => clearTimeout(t));
}

/**
 * One request body (the client's JSON) -> { response, entry }. `handlers` maps service -> async
 * (req, ctx) => text; `state.counts` carries the per-exec budget. Pure apart from the handler call.
 */
async function handleRequest(body, { handlers, env, state, redactSecrets, timeoutMs = 50_000, now = () => Date.now() }) {
  const t0 = now();
  let argv = null;
  try { argv = JSON.parse(body).argv; } catch { /* below */ }
  const finish = (ok, call, text, error) => {
    const capped = ok ? L.capText(L.redactOutput(text, env, redactSecrets)) : { text: '', truncated: false };
    const err = ok ? null : L.redactOutput(error, env, redactSecrets).slice(0, 400);
    state.n = (state.n || 0) + 1;
    return {
      response: { ok, text: capped.text, truncated: capped.truncated, error: err },
      entry: { n: state.n, ts: new Date(t0).toISOString(), call, ok, ms: now() - t0, bytes: Buffer.byteLength(capped.text), output: capped.text, error: err },
    };
  };
  // Every request counts toward a wider budget, so a loop of refused requests stops too.
  state.requests = (state.requests || 0) + 1;
  if (state.requests > L.CALL_CAPS.total * 2) return finish(false, '(over the request budget)', '', `request budget used up (${L.CALL_CAPS.total * 2} per Codex run)`);
  const req = L.parseRequest(argv);
  if (!req.ok) return finish(false, '(refused request)', '', req.error);
  let call = L.callLabel(req);
  const capped = L.overCap(state.counts, req.service);
  if (capped) return finish(false, call, '', capped);
  const missing = L.missingKeys(req.service, env);
  if (missing.length) return finish(false, call, '', `UNAVAILABLE: ${req.service} look-ups are not set up in this runner lane (no ${missing.join(', ')}). Report this step as REMAINING.`);
  let ctx = { env };
  if (req.service === 'posthog') {
    const g = L.guardHogQL(req.positional[0]);
    if (!g.ok) return finish(false, call, '', g.error);
    ctx = { ...ctx, hogql: g.query };
    call = `posthog sql ${JSON.stringify(g.query)}`; // the query as it ran (LIMIT added)
  }
  state.counts.total = (state.counts.total || 0) + 1;
  state.counts[req.service] = (state.counts[req.service] || 0) + 1;
  try {
    const text = await withTimeout(Promise.resolve().then(() => handlers[req.service](req, ctx)), timeoutMs);
    return finish(true, call, text, null);
  } catch (e) {
    return finish(false, call, '', `${req.service} read failed: ${String(e && e.message || e).split('\n')[0]}`);
  }
}

/** Process every pending request once. Returns how many were handled. */
async function serveOnce({ dir, transcript, ...opts }) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => REQ_RE.test(n)).sort(); } catch { return 0; }
  let handled = 0;
  for (const name of names) {
    const id = name.match(REQ_RE)[1];
    const body = takeRequest(dir, name);
    const { response, entry } = body == null
      ? await handleRequest('{}', opts).then((r) => ({ ...r, response: { ...r.response, error: 'request file was not a plain file' } }))
      : await handleRequest(body, opts);
    fs.appendFileSync(transcript, `${JSON.stringify(entry)}\n`);
    try { writeExclusive(dir, `res-${id}.json`, JSON.stringify(response)); } catch { /* a planted name: the client times out */ }
    handled += 1;
  }
  return handled;
}

/**
 * Serve until the parent dies, the TTL passes, `stop()` is called or the queue directory is
 * swapped out. Writes READY_FILE first so the client can tell "not running" from "slow".
 */
async function serve({ dir, transcript, ttlMs, parentPid = process.ppid, pollMs = 150, ...opts }) {
  const ident = dirIdentity(dir);
  const state = opts.state || { counts: {} };
  writeExclusive(dir, READY_FILE, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), caps: L.CALL_CAPS }));
  try {
    return await serveLoop({ dir, transcript, ttlMs, parentPid, pollMs, ident, state, ...opts });
  } finally {
    try { fs.unlinkSync(path.join(dir, READY_FILE)); } catch { /* gone */ } // a stopped server never looks running
  }
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

async function serveLoop({ dir, transcript, ttlMs, parentPid, pollMs, ident, state, ...opts }) {
  const deadline = Date.now() + ttlMs;
  for (;;) {
    if (Date.now() > deadline) return 'ttl';
    if (parentPid && !alive(parentPid)) return 'parent-gone';
    try { if (dirIdentity(dir) !== ident) return 'dir-swapped'; } catch { return 'dir-gone'; }
    // A recreated directory can reuse the inode; our ready file going missing gives that away.
    if (!fs.existsSync(path.join(dir, READY_FILE))) return 'dir-swapped';
    if (opts.shouldStop && opts.shouldStop()) return 'stopped';
    await serveOnce({ dir, transcript, ...opts, state });
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** Client side: send argv, wait for the answer. -> { ok, text, error } or { unavailable: true }. */
async function ask(dir, argv, { timeoutMs = 100_000, pollMs = 200 } = {}) {
  if (!dir) return { unavailable: true };
  let ready = null;
  try { ready = JSON.parse(fs.readFileSync(path.join(dir, READY_FILE), 'utf8')); } catch { return { unavailable: true }; }
  if (!ready || !Number.isInteger(ready.pid) || !alive(ready.pid)) return { unavailable: true }; // a server that died left its file
  const id = newId();
  if (!ID_RE.test(id)) throw new Error('bad id');
  writeExclusive(dir, `req-${id}.json`, JSON.stringify({ argv }));
  const res = path.join(dir, `res-${id}.json`);
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fs.existsSync(res)) {
      const text = fs.readFileSync(res, 'utf8');
      try { fs.unlinkSync(res); } catch { /* ignore */ }
      try { return JSON.parse(text); } catch { return { ok: false, error: 'unreadable answer from the look-up server' }; }
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return { ok: false, error: `no answer from the look-up server in ${Math.round(timeoutMs / 1000)} s` };
}

module.exports = { READY_FILE, takeRequest, writeExclusive, handleRequest, serveOnce, serve, ask };
