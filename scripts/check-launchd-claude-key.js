#!/usr/bin/env node
/**
 * check-launchd-claude-key.js — is a background job on the owner's Mac still waiting
 * for a repair of its Claude key? (BRO-10284)
 *
 * It is the VERIFY command on the cards ~/.config/claude/check-token.sh files when its
 * self-heal fails. That script records each job it could not repair as a file in
 * ~/.config/claude/.unhealed/ and removes the record on the first run that finds the job
 * healthy, so after a fix: run check-token.sh, then this.
 * Reads file names only: the verify sandbox (readonly-check-guard.js) refuses launchctl,
 * and nothing here can print a key.
 *
 * Usage: node scripts/check-launchd-claude-key.js --label=<launchd label>
 * Exit:  0 no open failure, 1 still failing, 2 bad usage, 3 cannot tell (not that Mac).
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const label = (process.argv.find((a) => a.startsWith('--label=')) || '').slice('--label='.length);
if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(label)) {
  console.error('Usage: check-launchd-claude-key.js --label=<launchd label>');
  process.exit(2);
}
let dir = '~/.config/claude/.unhealed';
let failing;
try {
  // The verify runner sets a throwaway HOME, so ask the account record instead.
  const home = process.env.CLAUDE_KEY_CHECK_TEST_HOME || os.userInfo().homedir;
  dir = path.join(home, '.config', 'claude', '.unhealed');
  failing = fs.readdirSync(dir);
} catch (err) {
  console.error(`cannot tell: ${dir} is not readable (${err.code}); this check only works on the Mac that runs check-token.sh`);
  process.exit(3);
}
const open = failing.includes(label);
console.log(`${label}: ${open ? 'still failing (fix it, then rerun ~/.config/claude/check-token.sh)' : 'no open failure'}`);
process.exit(open ? 1 : 0);
