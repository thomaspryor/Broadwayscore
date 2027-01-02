'use strict';
/**
 * Some health checks only mean something on the owner's Mac (launchd jobs, ~/.claude hooks, Xcode, cmux).
 * Run in a cloud session they report healthy things as broken and queue that false alarm for the morning
 * digest (BRO-10581: check-hook-liveness.js reported 14 broken hooks that were fine).
 *
 * Call as the first statement of such a script, before any read, write or alert:
 *   require('./lib/mac-only-check').exitOffMac(module);
 * A script that prints its own --help passes { ownHelp: true } so help still works anywhere.
 * Exit 3 = not checked (same code as check-mac-disk-free.js), never a pass. No-op when require()d.
 */
const path = require('path');
const { hasHelpFlag } = require('./cli-help');

function exitOffMac(mod, { ownHelp = false, argv = process.argv.slice(2), platform = process.platform, exit = process.exit, log = console.error } = {}) {
  if (require.main !== mod || platform === 'darwin') return false;
  if (ownHelp && hasHelpFlag(argv)) return false;
  log(`${path.basename(mod.filename)}: not a Mac, nothing checked and no alert sent`);
  exit(3);
  return true;
}

module.exports = { exitOffMac };
