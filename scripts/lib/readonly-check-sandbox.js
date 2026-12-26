/**
 * Run-time half of the read-only acceptance check form (BRO-8548). check-paths.js admits a checker-named
 * `node scripts/<name>.js --flag` by SHAPE (explain().sandbox === true); this module is what makes that safe:
 * it wraps the argv in Node's permission model plus scripts/lib/readonly-check-guard.js, so the check can read the
 * repo and run read-only git but cannot write, spawn, or reach the network. Every runner that executes a card's
 * command calls wrapIfSandboxed(cmd, argv) AFTER its own argv rewrites (tsx etc.) and BEFORE exec.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { explainUnsafeCheckCommand } = require('./check-paths.js');

const GUARD = path.join(__dirname, 'readonly-check-guard.js');
// What a sandbox denial looks like in a check's output. These mean "this check needs more than read access", not "the fix broke".
// Node's own message too: a check that catches the error and prints e.message drops the code (BRO-8995, BRO-8666).
const DENIAL_RE = /ERR_ACCESS_DENIED|ERR_READONLY_SANDBOX|read-only check sandbox refused|Access to this API has been restricted/;

function permissionSupported() {
  return process.allowedNodeEnvironmentFlags.has('--permission') && process.allowedNodeEnvironmentFlags.has('--allow-child-process');
}

/**
 * @returns {{argv: string[]|null, sandboxed: boolean, error: string|null}} argv is null (fail closed) when the command
 *   needs the sandbox and this node cannot provide it. Non-sandbox forms pass through unchanged.
 */
function wrapIfSandboxed(cmd, argv) {
  if (!explainUnsafeCheckCommand(cmd).sandbox) return { argv, sandboxed: false, error: null };
  if (path.basename(String(argv[0] || '')) !== 'node' && argv[0] !== process.execPath) return { argv: null, sandboxed: true, error: 'the sandbox wraps `node <script>` only; this runner rewrote the argv to something else' };
  if (!permissionSupported()) return { argv: null, sandboxed: true, error: `node ${process.version} has no --permission model; a generic read-only check cannot be sandboxed here` };
  return { argv: wrapArgv(argv), sandboxed: true, error: null };
}

/** `node a b` -> the same command under the sandbox, with a fresh scratch dir (the guard removes it on exit). */
function wrapArgv(argv) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ro-check-'));
  return [argv[0], '--permission', '--allow-fs-read=*', `--allow-fs-write=${scratch}`, '--allow-child-process', '--require', GUARD, ...argv.slice(1)];
}

const REFUSED_EXIT = 97; // readonly-check-guard.js sets it when the check hit any refusal, even one it swallowed
const sandboxDenied = (text, code) => code === REFUSED_EXIT || DENIAL_RE.test(String(text || ''));

module.exports = { REFUSED_EXIT, wrapIfSandboxed, wrapArgv, sandboxDenied, permissionSupported, GUARD };
