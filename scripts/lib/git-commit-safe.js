'use strict';
/**
 * Commit with a message passed as an argv element, never through a shell.
 *
 * WHY (BRO-9017 item 2): `execSync(`git commit -m "${msg}"`)` runs the string
 * through /bin/sh, so "$1.26 spent" becomes "/bin/sh.26 spent" (positional
 * parameter expansion) and backticks / quotes in a message run or break the
 * command. execFileSync with an argument array has no shell to expand anything.
 *
 * Usage: gitCommit(msg, { cwd, allowEmpty, stdio })
 */
const { execFileSync } = require('child_process');

function gitCommit(message, opts = {}) {
  const { allowEmpty = false, ...execOpts } = opts;
  const args = ['commit', '-m', String(message)];
  if (allowEmpty) args.push('--allow-empty');
  return execFileSync('git', args, { stdio: 'pipe', ...execOpts });
}

module.exports = { gitCommit };
