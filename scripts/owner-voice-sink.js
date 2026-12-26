#!/usr/bin/env node
'use strict';
require('./lib/cli-help').exitOnHelp(module);
const { exitFlushed } = require('./lib/exit-flushed.js');
/**
 * BRO-9032: move spooled owner messages into the PRIVATE repo thomaspryor/broadway-scorecard-data
 * (owner-voice/YYYY-MM.jsonl). Never touches the public repo. Clone route = scripts/lib/private-repo-clone.js.
 *   node scripts/owner-voice-sink.js [--if-due] [--dry-run]
 * --if-due: no-op unless the spool has rows and the last attempt was over 2 min ago; with --wait it sleeps out the window (the hook spawns it detached per prompt, there is no SessionEnd hook).
 * Exit 0 always except on a real push failure (1) so wrap-up can see it; rows stay in the spool until pushed.
 */
const DUE_MS = 2 * 60e3;
const fs = require('fs');
const os = require('os');
const path = require('path');
const { clonePrivateRepo } = require('./lib/private-repo-clone.js');
const { spoolDir } = require('./owner-voice-capture.js');
const OV = require('./lib/owner-voice.js');
const OC = require('./lib/owner-corrections.js');

const REPO = 'thomaspryor/broadway-scorecard-data';
const redact = (s) => String(s || '').replace(/x-access-token:[^@\s]+@/g, 'x-access-token:***@');

/** PURE: merge new rows into existing month files text, dedupe by sessionId+at. -> {monthFile: text} */
function mergeRows(existingByFile, rows) {
  const out = {};
  for (const r of rows) {
    const f = `owner-voice/${String(r.at).slice(0, 7)}.jsonl`;
    const cur = out[f] !== undefined ? out[f] : (existingByFile[f] || '');
    const key = `"sessionId":${JSON.stringify(r.sessionId)},"at":${JSON.stringify(r.at)}`;
    if (cur.includes(key)) { out[f] = cur; continue; }
    // key order: put sessionId and at first so dedupe's substring check is stable
    const line = JSON.stringify({ v: r.v, sessionId: r.sessionId, at: r.at, surface: r.surface, label: r.label, theme: r.theme, text: r.text });
    out[f] = cur + line + '\n';
  }
  return out;
}

function authEnv(env = process.env) {
  const token = env.REVIEW_TEXTS_TOKEN || env.GH_TOKEN || '';
  const e = { ...env, GIT_TERMINAL_PROMPT: '0' };
  if (token) {
    // header via env so the token is never in argv or .git/config
    const b64 = Buffer.from(`x-access-token:${token}`).toString('base64');
    e.GIT_CONFIG_COUNT = '1'; e.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader'; e.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${b64}`;
  }
  return e;
}

function main(argv) {
  const dir = spoolDir();
  const spool = path.join(dir, 'spool.jsonl');
  const stamp = path.join(dir, 'last-sink');
  // finish a crashed run first: any leftover in-flight files are re-queued
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter((x) => /^spool\.\d+\.inflight$/.test(x)) : []) {
    const p = path.join(dir, f);
    if (Date.now() - fs.statSync(p).mtimeMs > 15 * 60e3) { fs.appendFileSync(spool, fs.readFileSync(p)); fs.rmSync(p); }
  }
  if (!fs.existsSync(spool) || !fs.statSync(spool).size) return 0;
  if (argv.includes('--if-due')) {
    // no SessionEnd hook: a prompt typed inside the window waits (detached, --wait) instead of being left for a next prompt that may never come
    let left = 0;
    try { left = DUE_MS - (Date.now() - fs.statSync(stamp).mtimeMs); } catch { /* never ran */ }
    if (left > 0) {
      if (!argv.includes('--wait')) return 0;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(left, DUE_MS));
    }
  }
  fs.writeFileSync(stamp, String(Date.now()));
  // claim the spool atomically so prompts typed during the push land in a fresh spool, never erased
  const inflight = path.join(dir, `spool.${process.pid}.inflight`);
  try { fs.renameSync(spool, inflight); } catch { return 0; } // another sink claimed it first
  const requeue = () => { try { fs.appendFileSync(spool, fs.readFileSync(inflight)); } catch (e) { if (e.code !== 'ENOENT') return; /* keep inflight for the stale-recovery path */ } fs.rmSync(inflight, { force: true }); };
  const rows = fs.readFileSync(inflight, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
    .map((r) => { const th = OC.classify(r.text); return { ...r, label: r.label || OV.keywordLabel(r.text), theme: r.theme || th || null }; });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-voice-'));
  const repo = path.join(tmp, 'data');
  try {
    const env = authEnv();
    // token via env header (never argv, never .git/config); no token: the shared helper (cloud proxy or gh)
    if (env.GIT_CONFIG_COUNT) require('./lib/git-proc-guard.js').runGitOrThrow(['clone', '--depth', '1', '-q', `https://github.com/${REPO}.git`, repo], { stdio: 'pipe', env, timeout: 90000 });
    else clonePrivateRepo(REPO, repo);
    const git = (...a) => require('./lib/git-proc-guard.js').runGitOrThrow(['-C', repo, ...a], { stdio: 'pipe', encoding: 'utf8', env, timeout: 60000 });
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) { git('fetch', '-q', 'origin'); git('reset', '-q', '--hard', '@{u}'); } // drop the failed local commit, rebuild on the new tip
      const existing = {};
      for (const r of rows) { const f = `owner-voice/${String(r.at).slice(0, 7)}.jsonl`; const p = path.join(repo, f); existing[f] = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''; }
      const merged = mergeRows(existing, rows);
      for (const [f, text] of Object.entries(merged)) { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), text); }
      git('add', 'owner-voice');
      if (!git('status', '--porcelain', 'owner-voice').trim()) break; // already in the private repo (dedupe)
      git('-c', 'user.name=owner-voice', '-c', 'user.email=owner-voice@users.noreply.github.com', 'commit', '-q', '-m', `owner-voice: ${rows.length} message(s)`);
      if (argv.includes('--dry-run')) { console.log(`dry-run: would push ${rows.length} row(s)`); requeue(); return 0; }
      try { git('push', '-q'); break; } catch (e) { if (attempt === 3) throw e; }
    }
    fs.rmSync(inflight, { force: true }); // only after a confirmed push or confirmed dedupe
    return 0;
  } catch (e) {
    console.error(`owner-voice-sink: ${redact(e.message)}`.slice(0, 400));
    requeue();
    return 1;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

if (require.main === module) exitFlushed(main(process.argv.slice(2)));
module.exports = { mergeRows, authEnv, main };
