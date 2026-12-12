/**
 * The argument string a pending-fix plan's run-script action runs with
 * (execute-approved-fix.js). Plans give `args` as a string; some planners
 * wrote `arguments: ["--apply"]`, which the executor used to ignore, so the
 * script ran with no flags: BRO-5866's purge ran as a dry run and reported
 * success. An array in either field is accepted; any other shape is refused
 * rather than run without its flags.
 */
'use strict';

const SHELL_META = /[;&|`$(){}]/g;

// BRO-9223: ingest-manual-review.js is allowlisted so a plan can add one review whose source cannot be
// archived (an Instagram post). Through run-script it takes the score from --stars only and carries no
// review text. A positive allowlist (not a deny-list: `--sc$ore=95` slipped past one because shell
// characters are stripped after the check), and the star scale is bounded so --stars=95/100 cannot
// write an arbitrary score.
const STARS_ONLY_SCRIPTS = new Set(['ingest-manual-review.js']);
const STARS_ONLY_FLAGS = new Set(['show', 'outlet', 'critic', 'url', 'stars', 'publish-date', 'no-rebuild', 'dry-run']);
const STAR_SCALES = new Set([4, 5, 10]);

function bareScriptName(script) {
  return typeof script === 'string' ? script.replace(/^(\.\/)?scripts\//, '') : script;
}

/** Why a stars-only script's (already sanitised) args are refused, or null. */
function starsOnlyProblem(script, argString) {
  // Quotes and backslashes are unquoted by the shell after this check (`--sc""ore=95`).
  if (/['"\\]/.test(argString)) return `${script} via run-script refuses quotes and backslashes in its arguments`;
  for (const tok of argString.split(/\s+/).filter(Boolean)) {
    const m = tok.match(/^--([a-z-]+)(?:=(.*))?$/);
    if (!m || !STARS_ONLY_FLAGS.has(m[1])) return `${script} via run-script takes the score from --stars only and no review text; "${tok}" is refused`;
    if (m[1] === 'stars') {
      const sm = (m[2] || '').match(/^(\d+(?:\.\d+)?)\/(\d+)$/);
      if (!sm || !STAR_SCALES.has(Number(sm[2])) || Number(sm[1]) < 0 || Number(sm[1]) > Number(sm[2])) {
        return `${script} --stars must be N/4, N/5 or N/10 with N within the scale (got "${m[2] || ''}")`;
      }
    }
  }
  return null;
}

/**
 * @param {{args?: string|string[], arguments?: string[]}} action
 * @returns {{ok: true, args: string} | {ok: false, reason: string}}
 */
function runScriptArgs(action) {
  const present = (v) => v !== undefined && v !== null && v !== '';
  // Both set: which one the planner meant is a guess, and guessing wrong is
  // the silent dry run this exists to stop.
  if (present(action.args) && present(action.arguments)) return { ok: false, reason: 'run-script action sets both args and arguments; use args' };
  const given = present(action.args) ? action.args : action.arguments;
  if (!present(given)) return { ok: true, args: '' };
  let list;
  if (typeof given === 'string') list = [given];
  else if (Array.isArray(given) && given.every((a) => typeof a === 'string')) list = given;
  else return { ok: false, reason: `run-script args must be a string or an array of strings (got ${JSON.stringify(given)})` };
  // execSync splits on spaces, so an array element with a space would split.
  const bad = Array.isArray(given) ? list.find((a) => /\s/.test(a)) : undefined;
  if (bad !== undefined) return { ok: false, reason: `run-script argument "${bad}" contains whitespace; pass it as separate elements` };
  const args = list.join(' ').replace(SHELL_META, '').trim();
  if (STARS_ONLY_SCRIPTS.has(bareScriptName(action.script))) {
    const problem = starsOnlyProblem(bareScriptName(action.script), args);
    if (problem) return { ok: false, reason: problem };
  }
  return { ok: true, args };
}

module.exports = { runScriptArgs };
