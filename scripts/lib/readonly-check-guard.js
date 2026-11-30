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

function refuse(what) {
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
    return orig.call(this, file, args, ...rest);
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

// Scratch space: tests and checkers that make temp files get the one writable directory.
// The runner passes it as the one --allow-fs-write directory (argv is the only channel cardCheckArgv owns).
const scratchArg = process.execArgv.find((a) => a.startsWith('--allow-fs-write='));
const scratch = scratchArg ? scratchArg.slice('--allow-fs-write='.length) : null;
if (scratch) {
  process.env.TMPDIR = scratch;
  os.tmpdir = () => scratch;
  process.on('exit', () => { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ } });
}

module.exports = { gitArgvIsReadOnly, spawnAllowed, READONLY_GIT };
