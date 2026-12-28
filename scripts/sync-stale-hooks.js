#!/usr/bin/env node
/**
 * sync-stale-hooks.js (BRO-8077): carry a newer repo hook to its ~/.claude/hooks master.
 *
 *   node scripts/sync-stale-hooks.js            report which masters are strictly behind
 *   node scripts/sync-stale-hooks.js --apply    test each candidate, then write and commit it in ~/.claude
 *
 * Why: cloud sessions can only edit the repo copy, and nothing carried those edits to the Mac, so the two
 * drifted for weeks. Same rule as scripts/lib/sync-stale-commands.sh (BRO-7887): a master is replaced only when
 * it is an OLDER origin/main version of the repo file, so an edit made on the Mac is never lost; anything else
 * is a hand merge. Hooks are executable and run in every project on the Mac, so unlike commands this is never
 * automatic: a session runs --apply, and each candidate must pass its own suite in a throwaway HOME first.
 * Afterwards run `claude-sync push` (it runs every hook suite again).
 *
 * Exit 0 nothing behind, or all applied; 1 behind (report mode) or a file needs a hand merge; 2 error.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { hasHelpFlag } = require('./lib/cli-help');
const { parseManifest, normalize, compareManifest, GUARD_RE } = require('./lib/cloud-parity');

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.stdout || '', err: r.stderr || '' };
};

/** Every drifted hook, with `next` (the text to write) when its master is strictly behind, else `reason`. */
function planSync({ repoRoot, claudeHome, manifest }) {
  if (!/thomaspryor\/broadwayscore/i.test(git(repoRoot, 'remote', 'get-url', 'origin').out)) throw new Error(`${repoRoot} is not a Broadwayscore checkout`);
  const pairs = manifest.pairs.filter((p) => p.globalDir === 'hooks' || p.globalDir.startsWith('hooks/'));
  const { drifted } = compareManifest({ pairs }, { repoRoot, claudeHome });
  return drifted.map((rel) => {
    const pair = pairs.find((p) => p.repoDir === path.posix.dirname(rel) && rel.endsWith(p.pattern.slice(1)));
    const name = path.posix.basename(rel);
    const masterRel = `${pair.globalDir}/${name}`;
    const entry = { rel, name, masterRel };
    const main = git(repoRoot, 'show', `origin/main:${rel}`);
    if (!main.ok || main.out !== fs.readFileSync(path.join(repoRoot, rel), 'utf8')) return { ...entry, reason: 'the repo file is not what is on origin/main (land or pull first)' };
    if (!git(claudeHome, 'ls-files', '--error-unmatch', '--', masterRel).ok) return { ...entry, reason: 'the master is not tracked in ~/.claude' };
    if (!git(claudeHome, 'diff', '--quiet', 'HEAD', '--', masterRel).ok) return { ...entry, reason: 'the master has uncommitted edits' };
    const before = fs.readFileSync(path.join(claudeHome, masterRel), 'utf8');
    const have = normalize(before, pair.mode);
    const commits = git(repoRoot, 'log', 'origin/main', '--format=%H', '-n', '200', '--', rel).out.split('\n').filter(Boolean);
    const older = commits.some((c) => normalize(git(repoRoot, 'show', `${c}:${rel}`).out, pair.mode) === have);
    if (!older) return { ...entry, reason: 'both sides changed: merge by hand, land the repo side, then copy it' };
    const next = normalize(main.out, pair.mode);
    // A guard that survives stripping would make the master exit 0 on every call: every check in it silently off.
    if (pair.mode === 'strip-self-skip' && next.split('\n').some((l) => GUARD_RE.test(l))) return { ...entry, reason: 'its self-skip guard could not be removed' };
    return { ...entry, before, next };
  });
}

/** Run the candidates in a throwaway HOME. Returns {name: error} for the ones that must not be installed. */
function testCandidates(entries, { claudeHome, repoRoot }) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hook-candidate-')));
  const bad = {};
  // The suites enforce against the owner's main checkout; repoRoot is usually a worktree of it.
  const mainCheckout = path.dirname(git(repoRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir').out.trim());
  try {
    const hooks = path.join(home, '.claude', 'hooks');
    fs.cpSync(path.join(claudeHome, 'hooks'), hooks, { recursive: true, verbatimSymlinks: true });
    for (const e of entries) fs.writeFileSync(path.join(home, '.claude', e.masterRel), e.next);
    // session-start.sh calls this lib, which repairs /opt/homebrew/bin/git whatever HOME says: never from a test.
    fs.rmSync(path.join(hooks, 'lib', 'xcode-toolchain-guard.js'), { force: true });
    const env = { ...process.env, HOME: home, BROADWAYSCORE_REPO: mainCheckout, BSC_REPO: repoRoot, REVIEW_GATE_LIBS_FROM: repoRoot, CLAUDE_LOG_DIR: path.join(home, 'logs') };
    // This session's own settings must not steer the candidate.
    for (const k of ['CLAUDE_PROJECT_DIR', 'CLAUDE_CODE_REMOTE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_ENV_FILE', 'VE_ONLY_CODES', 'CODEX_HOOK_ADAPTER']) delete env[k];
    fs.mkdirSync(env.CLAUDE_LOG_DIR);
    const run = (cmd, args, input) => spawnSync(cmd, args, { cwd: home, env, input, encoding: 'utf8', timeout: 300000 });
    for (const e of entries) {
      const file = path.join(home, '.claude', e.masterRel);
      // Both shells: launchd and GUI sessions can resolve `bash` to macOS's 3.2, which rejects some valid newer text.
      const checks = e.name.endsWith('.js') ? [['node', ['--check', file]]] : ['bash', '/bin/bash'].map((b) => [b, ['-n', file]]);
      const syntax = checks.map((c) => run(...c)).find((r) => r.status !== 0);
      if (syntax) { bad[e.name] = `syntax: ${String(syntax.stderr).trim().slice(0, 300)}`; continue; }
      if (path.dirname(e.masterRel) !== 'hooks') continue;
      const smoke = run('bash', [file], '{}');
      if (smoke.status !== 0) { bad[e.name] = `smoke run on empty input exited ${smoke.status}: ${smoke.stderr.trim().slice(0, 300)}`; continue; }
      const suiteDir = path.join(hooks, 'tests', e.name.replace(/\.sh$/, ''));
      for (const s of fs.existsSync(suiteDir) ? fs.readdirSync(suiteDir).filter((f) => /^run.*\.sh$/.test(f)) : []) {
        const t = run('bash', [path.join(suiteDir, s)]);
        if (t.status !== 0) { bad[e.name] = `its suite failed: ${(t.stdout + t.stderr).split('\n').filter((l) => /FAIL/.test(l)).slice(0, 4).join(' | ')}`; break; }
      }
    }
  } finally { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  return bad;
}

/** Write and commit in ~/.claude; put every old text back if anything fails. */
function install(entries, { claudeHome }) {
  const write = (e, text) => {
    const file = path.join(claudeHome, e.masterRel);
    const tmp = `${file}.sync.${process.pid}`;
    fs.writeFileSync(tmp, text, { mode: fs.statSync(file).mode });
    fs.renameSync(tmp, file);
  };
  // The suites take a while: another session may have edited a master since it was read.
  const moved = entries.filter((e) => fs.readFileSync(path.join(claudeHome, e.masterRel), 'utf8') !== e.before);
  if (moved.length) throw new Error(`${moved.map((e) => e.name).join(', ')} changed during the tests, nothing installed: run again`);
  const restore = () => entries.forEach((e) => write(e, e.before));
  try { entries.forEach((e) => write(e, e.next)); } catch (err) { restore(); throw err; }
  const paths = entries.map((e) => e.masterRel);
  const r = git(claudeHome, 'commit', '-q', '-m', `hooks: sync ${entries.map((e) => e.name).join(', ')} from Broadwayscore (master was strictly behind; BRO-8077)`, '--', ...paths);
  if (!r.ok) {
    restore();
    throw new Error(`commit in ~/.claude failed, masters restored: ${r.err.trim().slice(0, 300)}`);
  }
}

function run({ repoRoot, claudeHome, apply = false, log = console.log }) {
  if (!fs.existsSync(path.join(claudeHome, 'hooks'))) { log('[sync-hooks] no ~/.claude/hooks here, nothing to do'); return 0; }
  const manifest = parseManifest(fs.readFileSync(path.join(repoRoot, '.claude', 'cloud-parity.json'), 'utf8'));
  const plan = planSync({ repoRoot, claudeHome, manifest });
  const behind = plan.filter((e) => e.next);
  const left = plan.length - behind.length;
  for (const e of plan) log(`  ${e.next ? 'BEHIND' : 'SKIP  '} ${e.rel}${e.reason ? `: ${e.reason}` : ''}`);
  if (apply && behind.length) {
    const bad = testCandidates(behind, { claudeHome, repoRoot });
    for (const [n, why] of Object.entries(bad)) log(`  REFUSED ${n}: ${why}`);
    // They were tested together, so they are installed together or not at all.
    if (Object.keys(bad).length) { log('[sync-hooks] nothing installed'); return 1; }
    install(behind, { claudeHome });
    log(`[sync-hooks] installed ${behind.map((e) => e.name).join(', ')}; now run: claude-sync push`);
    return left ? 1 : 0;
  }
  log(`[sync-hooks] ${behind.length} behind${behind.length ? ' (run with --apply)' : ''}, ${left} need a hand merge`);
  return plan.length ? 1 : 0;
}

module.exports = { planSync, testCandidates, install, run };

if (require.main === module) {
  const args = process.argv.slice(2);
  if (hasHelpFlag(args)) {
    console.log('sync-stale-hooks.js [--apply]  update ~/.claude/hooks masters that are older versions of the repo hooks');
    process.exit(0);
  }
  try {
    process.exitCode = run({ repoRoot: path.join(__dirname, '..'), claudeHome: process.env.CLAUDE_HOME || path.join(os.homedir(), '.claude'), apply: args.includes('--apply') });
  } catch (e) { console.error(e.message); process.exitCode = 2; }
}
