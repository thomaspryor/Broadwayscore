#!/usr/bin/env node
'use strict';

// Claude: you plan and review; Codex writes code on the owner's ChatGPT plan,
// so the typing costs no Claude tokens.
// Use for a code change of roughly 40+ lines described as files, behaviour and a test.
// Don't use for visual/UI work the owner must see, workflow files, urgent fixes,
// or anything needing live keys.
// Write a brief file, commit or stash first, then run with --card BRO-N.
// Read the whole diff yourself and run the tests; you remain accountable for what lands.
// Exit codes: 0 changed, 2 no change, 3 refused/setup error, 4 run error/timeout.
// CODEX_DELEGATE_DISABLED=1 turns this off; CODEX_DELEGATE_MAX_WEEKLY_PCT sets the cap.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { hasHelpFlag } = require('../lib/cli-help.js');
const { weeklyPctFromSessions, scrubEnv } = require('../lib/codex-runner.js');
const PF = require('../lib/codex-sandbox-preflight.js');
const D = require('../lib/codex-delegate.js');

const ROOT = path.resolve(__dirname, '../..');
const USAGE = 'Usage: node scripts/codex/delegate.js --brief <file> [--cwd <dir>] [--minutes <n>] [--card BRO-<n>] [--effort low|medium|high] [--allow-dirty] [--dry-run]';
const run = (cmd, args, options = {}) => spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
const output = (r) => `${r.stdout || ''}${r.stderr || ''}`;

function main() {
  const argv = process.argv.slice(2);
  if (hasHelpFlag(argv)) { console.log(USAGE); return 0; }
  let args;
  try { args = D.parseArgs(argv); } catch (err) { console.error(`${err.message}\n${USAGE}`); return 3; }
  let briefText;
  try { briefText = fs.readFileSync(args.brief, 'utf8'); } catch (err) { console.error(`CODEX-DELEGATE: ${err.message}`); return 3; }
  const git = (...a) => run('git', ['-C', args.cwd, ...a]);
  const inside = git('rev-parse', '--is-inside-work-tree');
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') { console.error('CODEX-DELEGATE: not inside a Git work tree'); return 3; }
  const status = git('status', '--porcelain', '--untracked-files=all');
  if (status.status !== 0) { console.error(`CODEX-DELEGATE: ${output(status).trim()}`); return 3; }
  const weeklyPct = weeklyPctFromSessions(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  const cap = process.env.CODEX_DELEGATE_MAX_WEEKLY_PCT === undefined ? 60 : Number(process.env.CODEX_DELEGATE_MAX_WEEKLY_PCT);
  if (!Number.isFinite(cap) || cap < 0 || cap > 100) { console.error('CODEX-DELEGATE: invalid CODEX_DELEGATE_MAX_WEEKLY_PCT'); return 3; }
  const reason = D.refusal({ disabled: process.env.CODEX_DELEGATE_DISABLED === '1', weeklyPct, maxWeeklyPct: cap, dirty: !!status.stdout, allowDirty: args.allowDirty, briefText });
  if (reason) { console.error(`CODEX-DELEGATE: refused: ${reason}`); return 3; }
  const prompt = D.delegatePrompt(briefText);
  if (args.dryRun) { console.log(prompt); return 0; }
  const ensure = path.join(ROOT, 'scripts/codex/ensure-cli.sh');
  const ready = run('bash', [ensure], { cwd: ROOT });
  if (ready.status !== 0 || (ready.stdout || '').trimEnd().split(/\r?\n/).pop() !== 'READY') {
    console.error(`CODEX-DELEGATE: CLI unavailable: ${output(ready).trim()}`); return 3;
  }
  const choice = PF.chooseSandbox(PF.probeNamespaceSandbox((cmd, a) => {
    const r = run(cmd, a, { timeout: 30_000 });
    return { code: r.status == null ? -1 : r.status, out: output(r) };
  }));
  if (!choice.ok) { console.error(`CODEX-DELEGATE: ${choice.reason}`); return 3; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-delegate-'));
  const last = path.join(dir, 'last-message.txt');
  const log = path.join(dir, 'codex.log');
  const startedMs = Date.now();
  let result;
  try {
    result = run('codex', ['exec', '--dangerously-bypass-hook-trust', '--sandbox', choice.mode, '--color', 'never', '-c', `model_reasoning_effort=${args.effort}`, '-o', last, '-C', args.cwd, prompt], {
      input: '', env: scrubEnv(process.env), timeout: args.minutes * 60_000,
    });
  } finally {
    run('bash', [ensure, '--save'], { cwd: ROOT });
  }
  const endedMs = Date.now();
  fs.writeFileSync(log, output(result) + (result.error ? `\n${result.error.message}\n` : ''));
  console.log(`CODEX-DELEGATE: log: ${log}`);
  if (fs.existsSync(last)) console.log(fs.readFileSync(last, 'utf8'));
  const after = git('status', '--porcelain', '--untracked-files=all');
  const afterPaths = git('status', '--porcelain', '-z', '--untracked-files=all');
  const stat = git('diff', '--stat');
  const numstat = git('diff', '--numstat');
  let untrackedAdded = 0;
  const entries = (afterPaths.stdout || '').split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.startsWith('?? ')) {
      try {
        const file = path.resolve(args.cwd, entry.slice(3));
        const info = fs.statSync(file);
        if (!info.isFile() || info.size > 1_000_000) continue;
        const contents = fs.readFileSync(file);
        if (contents.length <= 1_000_000 && !contents.includes(0)) untrackedAdded += D.countLines(contents.toString('utf8'));
      } catch (err) {
        console.error(`CODEX-DELEGATE: warning: cannot count untracked file: ${err.message}`);
      }
    } else if (/[RC]/.test(entry.slice(0, 2))) i++;
  }
  process.stdout.write(after.stdout || '');
  process.stdout.write(stat.stdout || '');
  const exitCode = result.status == null || after.status !== 0 || afterPaths.status !== 0 || stat.status !== 0 || numstat.status !== 0 ? 1 : result.status;
  const afterWeeklyPct = weeklyPctFromSessions(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  const summary = D.summarize({ porcelain: after.stdout || '', numstat: numstat.stdout || '', untrackedAdded, startedMs, endedMs, weeklyPct: afterWeeklyPct ?? weeklyPct, exitCode, timedOut: result.error && result.error.code === 'ETIMEDOUT' });
  console.log(`CODEX-DELEGATE: ${JSON.stringify(summary)}`);
  if (args.card && process.env.LINEAR_API_KEY) {
    const posted = run(process.execPath, [path.join(ROOT, 'scripts/linear-brain.js'), 'update', args.card, '--comment', D.noteLine(summary)], { cwd: ROOT, timeout: 300_000 });
    if (posted.status !== 0 && posted.status !== 5) console.error(`CODEX-DELEGATE: warning: comment failed: ${output(posted).trim() || (posted.error && posted.error.message) || 'unknown error'}`);
  }
  return summary.outcome === 'changed' ? 0 : summary.outcome === 'no-change' ? 2 : 4;
}

if (require.main === module) {
  try { process.exitCode = main(); } catch (err) { console.error(`CODEX-DELEGATE: ${err.message}`); process.exitCode = 3; }
}
