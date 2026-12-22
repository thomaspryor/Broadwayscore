#!/usr/bin/env node
'use strict';
/**
 * BRO-9032 UserPromptSubmit hook body: append each REAL owner message to a container-local spool
 * (default ~/.claude/owner-voice/spool.jsonl, outside any repo) and kick the private-repo sink in the background.
 * Fail-open and silent: never blocks or alters a prompt (exit 0 always, prints nothing).
 * OWNER_VOICE_SPOOL_DIR overrides the dir (tests); OWNER_VOICE_NO_SINK=1 skips the background push.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
require('./lib/cli-help').exitOnHelp(module);
const { exitFlushed } = require('./lib/exit-flushed.js');
const OV = require('./lib/owner-voice.js');

function spoolDir(env = process.env) { return env.OWNER_VOICE_SPOOL_DIR || path.join(os.homedir(), '.claude', 'owner-voice'); }

function run(stdinText, env = process.env) {
  let payload;
  try { payload = JSON.parse(stdinText); } catch { return null; }
  const dir = spoolDir(env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
  // Worker sessions have no human: the first prompt of a session decides (a brief or system notice = worker), once.
  // One tiny file per session: no shared read-modify-write, so concurrent sessions cannot overwrite each other's verdict.
  const sid = payload && payload.session_id;
  const vdir = path.join(dir, 'verdicts');
  const vf = sid && /^[A-Za-z0-9_-]{1,80}$/.test(String(sid)) ? path.join(vdir, String(sid)) : null;
  let verdict = null;
  if (vf) { try { verdict = fs.readFileSync(vf, 'utf8').trim(); } catch { /* none yet */ } }
  if (verdict === 'worker') return null;
  // A routine's first prompt is its stored instructions, never the owner typing; a later reply in that session may be.
  if (vf && !verdict && env.CLAUDE_CODE_ENTRYPOINT === 'remote_trigger') {
    try { fs.mkdirSync(vdir, { recursive: true, mode: 0o700 }); fs.writeFileSync(vf, 'routine', { mode: 0o600 }); } catch { /* best effort */ }
    return null;
  }
  const row = OV.captureTurn(payload, { env });
  if (vf && !verdict) {
    const v = row ? 'human' : (OV.looksLikeBrief(payload.prompt) ? 'worker' : 'unknown');
    if (v !== 'unknown') {
      try { fs.mkdirSync(vdir, { recursive: true, mode: 0o700 }); fs.writeFileSync(vf, v, { mode: 0o600 }); } catch { /* best effort */ }
    }
  }
  if (!row) return null;
  fs.appendFileSync(path.join(dir, 'spool.jsonl'), JSON.stringify(row) + '\n', { mode: 0o600 });
  if (env.OWNER_VOICE_NO_SINK !== '1') {
    try {
      const c = spawn(process.execPath, [path.join(__dirname, 'owner-voice-sink.js'), '--if-due', '--wait'], { detached: true, stdio: 'ignore', env: { ...env, OWNER_VOICE_SPOOL_DIR: dir } });
      c.unref();
    } catch { /* the next prompt or wrap-up retries */ }
  }
  return row;
}

if (require.main === module) {
  let buf = '';
  process.stdin.on('data', (d) => { buf += d; });
  process.stdin.on('end', () => { try { run(buf); } catch { /* record only */ } exitFlushed(0); });
  setTimeout(() => exitFlushed(0), 4000).unref();
}
module.exports = { run, spoolDir };
