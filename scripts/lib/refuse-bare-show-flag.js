'use strict';
/**
 * refuse-bare-show-flag.js — stop `--show ID` from running over everything (BRO-10199).
 *
 * Hundreds of scripts read their show filter only as `--show=ID` / `--shows=A,B`.
 * Typed with a space, the flag matches nothing, the filter stays empty, and the
 * script runs over every show, spending scraper and LLM credits. Call this first:
 *
 *   require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);          // CommonJS
 *   refuseBareShowFlag(import.meta.url);                                        // ES module
 *
 * No-op when the script is imported, and when --help is asked for. An empty
 * `--show=` is left alone: workflows pass a blank input that way to mean "all".
 * tests/unit/paid-script-show-flag-guard.test.mjs fails for a paid script that
 * reads a show filter without this line (scan: paid-show-flag-scan.js).
 */
const { hasHelpFlag } = require('./cli-help');

/** PURE. The message to print when argv has `--show`/`--shows` with no "=", else null. */
function bareShowFlagError(argv) {
  const i = argv.findIndex((a) => a === '--show' || a === '--shows');
  if (i === -1) return null;
  const next = argv[i + 1];
  const value = next && !next.startsWith('-') ? next : 'VALUE';
  return `${argv[i]} needs its value joined by "=", e.g. ${argv[i]}=${value}. With a space it would be ignored and this script would run over every show.`;
}

function isEntryPoint(mod) {
  if (typeof mod !== 'string') return require.main === mod;
  if (!process.argv[1]) return false;
  const fs = require('fs');
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(require('url').fileURLToPath(mod)); } catch { return false; }
}

/** Exit 2 on a bare --show/--shows when `mod` (module, or import.meta.url) is the script being run. */
function refuseBareShowFlag(mod, argv = process.argv.slice(2)) {
  if (!isEntryPoint(mod) || hasHelpFlag(argv)) return;
  const error = bareShowFlagError(argv);
  if (!error) return;
  console.error(error);
  process.exit(2);
}

module.exports = { bareShowFlagError, refuseBareShowFlag };
