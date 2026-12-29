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
 * No-op when the script is imported. A blank `--show=` is left alone (workflows
 * pass an empty input that way to mean "all"), but `--show= ID` is refused.
 * --help does not bypass it: some scripts have no help exit and would still run.
 * tests/unit/paid-script-show-flag-guard.test.mjs fails for a paid script that
 * reads a show filter without this line (scan: paid-show-flag-scan.js).
 */

/** PURE. The message to print when argv has `--show ID` or `--show= ID` (or --shows), else null. */
function bareShowFlagError(argv) {
  const value = (i) => (argv[i + 1] && !argv[i + 1].startsWith('-') ? argv[i + 1] : null);
  const i = argv.findIndex((a, n) => /^--shows?$/.test(a) || (/^--shows?=$/.test(a) && value(n)));
  if (i === -1) return null;
  const flag = argv[i].replace('=', '');
  return `${flag} needs its value joined by "=", e.g. ${flag}=${value(i) || 'VALUE'}. With a space it would be ignored and this script would run over every show.`;
}

function isEntryPoint(mod) {
  if (typeof mod !== 'string') return require.main === mod;
  if (!process.argv[1]) return false;
  const fs = require('fs');
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(require('url').fileURLToPath(mod)); } catch { return false; }
}

/** Exit 2 on `--show ID` when `mod` (module, or import.meta.url) is the script being run. */
function refuseBareShowFlag(mod, argv = process.argv.slice(2)) {
  if (!isEntryPoint(mod)) return;
  const error = bareShowFlagError(argv);
  if (!error) return;
  console.error(error);
  process.exit(2);
}

module.exports = { bareShowFlagError, refuseBareShowFlag };
