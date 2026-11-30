/**
 * Preload for read-only acceptance checks (BRO-8548).
 *
 * WHY: a card's VERIFY command used to be accepted only if its script basename was hand-listed in
 * check-paths.js, because "is this script read-only" cannot be proven by scanning source (a script's
 * require graph holds appends and `git` spawns that are unreachable from the check path). The property is
 * decidable at RUN time, so the runner enforces it instead of the list guessing it:
 *
 *   node --permission --allow-fs-read=* --allow-fs-write=<scratch> --allow-child-process \
 *        --require scripts/lib/readonly-check-guard.js <script> <flags>
 *
 *   - filesystem: Node's permission model denies every write outside <scratch> (ERR_ACCESS_DENIED).
 *   - network: net/dns/fetch/http(s) are replaced here with throwers.
 *   - processes: only read-only `git` subcommands may be spawned; everything else (git push, gh, curl, rm,
 *     node, a shell) throws. Dispatch and spend both go through a spawn or a socket, so both are closed.
 *   - runtime: bounded by the runner's own timeout (CHECK_TIMEOUT_MS), not here.
 *
 * A check that needs any of the above fails (exit non-zero or "unverifiable"); it never mutates.
 * Pinned by scripts/lib/readonly-check-sandbox.test.mjs.
 */
'use strict';

const cp = require('child_process');
const fs = require('fs');
const os = require('os');

const READONLY_GIT = new Set([
  'rev-parse', 'log', 'show', 'ls-files', 'status', 'diff', 'cat-file', 'ls-tree', 'rev-list', 'show-ref', 'merge-base',
]);
// Global git options that carry an argument (git -C <dir> log ...). Anything else before the subcommand is refused.
const GIT_PRE = new Set(['-C', '--no-pager', '--no-optional-locks']);

// A refusal the check swallows (try/catch, "git unavailable means no violations") must still not read as a pass:
// any refusal sets a flag and the process exits 97, which the runner maps to unverifiable.
let refused = false;
const REFUSED_EXIT = 97;

function refuse(what) {
  refused = true;
  const e = new Error(`read-only check sandbox refused: ${what}`);
  e.code = 'ERR_READONLY_SANDBOX';
  return e;
}

/** PURE. Is this `git` argv a read-only subcommand? Exported for the test. */
function gitArgvIsReadOnly(args) {
  const a = Array.isArray(args) ? args.map(String) : [];
  let i = 0;
  while (i < a.length && a[i].startsWith('-')) {
    if (!GIT_PRE.has(a[i])) return false;
    i += a[i] === '-C' ? 2 : 1;
  }
  const sub = a[i];
  if (!READONLY_GIT.has(sub)) return false;
  // Options that write a file or run a program: --output, -c <config> (core.pager, diff.external), --ext-diff, --textconv,
  // --exec-path, --upload-pack, --git-dir/--work-tree redirection. Refused anywhere in the argv.
  return !a.slice(i + 1).some((x) => /^(?:-c\b|--output|--ext-diff|--textconv|--exec-path|--config|--upload-pack|--receive-pack|--git-dir|--work-tree|--open-files-in-pager)/.test(x));
}

function gitEnv() {
  const keep = {};
  for (const k of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR']) if (process.env[k] !== undefined) keep[k] = process.env[k];
  return { ...keep, GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0' };
}

// git's own index refresh and external-diff hooks must not run either.
process.env.GIT_OPTIONAL_LOCKS = '0';
delete process.env.GIT_EXTERNAL_DIFF;

function spawnAllowed(file, args) {
  return String(file) === 'git' && gitArgvIsReadOnly(args);
}

for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
  const orig = cp[name];
  cp[name] = function guarded(file, args, ...rest) {
    const argv = Array.isArray(args) ? args : [];
    if (!spawnAllowed(file, argv)) throw refuse(`${name}(${String(file).slice(0, 40)} ${argv.slice(0, 3).join(' ')})`);
    // git runs under --allow-child-process, outside the permission model, so the caller may not steer it: no shell, and
    // an env rebuilt from scratch (GIT_CONFIG_*, GIT_EXTERNAL_DIFF and friends are how a git spawn runs a program).
    const opts = rest[0] && typeof rest[0] === 'object' && !Array.isArray(rest[0]) ? rest[0] : null;
    const cleaned = { ...(opts || {}), shell: false, env: gitEnv() };
    return orig.call(this, file, args, ...(opts ? [cleaned, ...rest.slice(1)] : [cleaned, ...rest]));
  };
}
for (const name of ['exec', 'execSync', 'fork']) {
  cp[name] = function refused() { throw refuse(`${name}()`); };
}

// Network: nothing reaches a socket. Closing net covers http(s), tls and most clients; dns and fetch are closed too.
const net = require('net');
net.Socket.prototype.connect = function refusedConnect() { throw refuse('network connect'); };
net.connect = net.createConnection = function refusedNet() { throw refuse('network connect'); };
const dns = require('dns');
for (const k of ['lookup', 'resolve', 'resolve4', 'resolve6']) dns[k] = function refusedDns() { throw refuse(`dns.${k}`); };
if (typeof globalThis.fetch === 'function') globalThis.fetch = function refusedFetch() { throw refuse('fetch'); };
for (const mod of ['http', 'https']) {
  const m = require(mod);
  m.request = m.get = function refusedHttp() { throw refuse(`${mod} request`); };
}

// node:sqlite opens and writes files the permission model does not cover (Node 22.x). Not offered to a read-only check.
const Module = require('module');
const origLoad = Module._load;
Module._load = function guardedLoad(request, ...rest) {
  if (/^(?:node:)?sqlite$/.test(String(request))) throw refuse('node:sqlite');
  return origLoad.call(this, request, ...rest);
};

// Scratch space: tests and checkers that make temp files get the one writable directory.
// The runner passes it as the one --allow-fs-write directory (argv is the only channel cardCheckArgv owns).
const scratchArg = process.execArgv.find((a) => a.startsWith('--allow-fs-write='));
const scratch = scratchArg ? scratchArg.slice('--allow-fs-write='.length) : null;
if (scratch) {
  process.env.TMPDIR = scratch;
  os.tmpdir = () => scratch;
  process.on('exit', () => { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ } });
}

process.on('exit', () => { if (refused) process.exitCode = REFUSED_EXIT; });

module.exports = { REFUSED_EXIT, gitArgvIsReadOnly, spawnAllowed, READONLY_GIT };
