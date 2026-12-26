'use strict';

/**
 * cli-flag-check.js — refuse flags a command does not read (BRO-8506).
 *
 * The shared parser (cli-args.js, and linear-brain's own copy) accepts ANY
 * `--flag`, so a flag the command never reads is silently dropped: on
 * 2026-11-29 `linear-brain.js update BRO-8052 --state Todo --priority 2`
 * printed ISSUE-UPDATED, exited 0 and left the priority at 3, because only
 * `create` read args.priority. A successful-looking run that did not do what
 * was asked is the failure; the fix is to make every command DECLARE the
 * flags it reads and exit 1, before any write, on anything else.
 *
 * Why not scripts/lib/strict-cli-flags.js (BRO-8201)? It rejects `--k=v` and
 * exits 2; these CLIs use `--k=v` widely and document exit 1. Kept separate.
 *
 * Pure: `unknownFlags` returns the offenders; `rejectUnknownFlags` prints and
 * exits (the exit is injectable so tests need no child process).
 */

/** Flags that are never a "command flag": help is answered before dispatch. */
const ALWAYS_ALLOWED = ['help', 'h'];

/**
 * @param {Record<string, any>} args  parsed flags (positional list ignored)
 * @param {string[]} allowed          flag names the command reads, no dashes
 * @param {{positionalKey?: string}} [opts]
 * @returns {string[]} unknown flag names, in the order they were parsed
 */
function unknownFlags(args, allowed, { positionalKey = '_' } = {}) {
  const ok = new Set([...ALWAYS_ALLOWED, ...allowed, positionalKey, '_positional']);
  return Object.keys(args || {}).filter((k) => !ok.has(k));
}

/**
 * Exit 1 listing the allowed flags when `args` holds one the command does not
 * read. Returns true when everything is allowed.
 */
function rejectUnknownFlags(label, args, allowed, { positionalKey = '_', exit = (c) => process.exit(c), err = console.error } = {}) {
  const bad = unknownFlags(args, allowed, { positionalKey });
  if (!bad.length) return true;
  // Kill switch for a caller we missed: warn, do not refuse.
  if (process.env.LINEAR_CLI_STRICT_FLAGS === '0') {
    err(`${label}: ignoring unknown flag(s) ${bad.map((f) => `--${f}`).join(', ')} (LINEAR_CLI_STRICT_FLAGS=0).`);
    return true;
  }
  err(`${label}: unknown flag${bad.length > 1 ? 's' : ''} ${bad.map((f) => `--${f}`).join(', ')} (this command does not read ${bad.length > 1 ? 'them' : 'it'}, so it would be silently ignored).`);
  err(`${label}: allowed flags: ${allowed.length ? allowed.map((f) => `--${f}`).join(' ') : '(none)'}`);
  exit(1);
  return false;
}

module.exports = { unknownFlags, rejectUnknownFlags, ALWAYS_ALLOWED };
