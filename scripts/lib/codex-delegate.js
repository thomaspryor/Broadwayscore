'use strict';

/** Validate options before any work or external calls. */
function parseArgs(argv) {
  const result = { brief: null, cwd: process.cwd(), minutes: 30, card: null, effort: 'high', dryRun: false };
  const values = new Set(['brief', 'cwd', 'minutes', 'card', 'effort']);
  for (let i = 0; i < argv.length; i++) {
    const match = /^--([^=]+)(?:=(.*))?$/.exec(argv[i]);
    if (!match) throw new Error(`Unknown flag: ${argv[i]}`);
    const [, flag, inline] = match;
    if (flag === 'dry-run') {
      if (inline !== undefined) throw new Error(`Bad value for --${flag}`);
      result.dryRun = true;
      continue;
    }
    if (!values.has(flag)) throw new Error(`Unknown flag: --${flag}`);
    const value = inline === undefined ? argv[++i] : inline;
    if (!value || value.startsWith('--')) throw new Error(`Missing value for --${flag}`);
    if (flag === 'minutes') {
      const n = Number(value);
      if (!Number.isFinite(n) || !/^\d+(?:\.\d+)?$/.test(value)) throw new Error('Bad value for --minutes');
      result.minutes = Math.min(60, Math.max(5, n));
    } else if (flag === 'card') {
      if (!/^BRO-\d+$/.test(value)) throw new Error('Bad value for --card');
      result.card = value;
    } else if (flag === 'effort') {
      if (!['low', 'medium', 'high'].includes(value)) throw new Error('Bad value for --effort');
      result.effort = value;
    } else result[flag] = value;
  }
  if (!result.brief) throw new Error('--brief is required');
  return result;
}

/** Keep the delegated session within the caller's review boundary. */
function delegatePrompt(briefText) {
  return `You are writing code for a Claude session that will review your work. Rules: work only inside the current directory. Do not commit, push, open pull requests, or touch Linear. Do not edit anything under .github/ (workflows, shared actions), .claude/hooks/ or package.json unless the brief names that file. Never copy logic into a test: require() the real function. Run the tests the brief names and any test file you add (node --test <file>), and fix failures. Do not run npm install, npm run build or data setup scripts. Finish with a short report: files changed, tests run with pass/fail counts, anything you could not do and why.\n\n## The task\n${briefText}`;
}

/** Refuse early so the caller can safely retry after fixing the cause. */
function refusal({ disabled, weeklyPct, maxWeeklyPct, dirty, briefText }) {
  if (disabled) return 'turned off by CODEX_DELEGATE_DISABLED';
  if (!briefText || !briefText.trim()) return 'brief is empty';
  if (Buffer.byteLength(delegatePrompt(briefText), 'utf8') > 100_000) return 'brief is too long (over 100,000 bytes with the rules); shorten it or split the task';
  if (weeklyPct != null && weeklyPct >= maxWeeklyPct) return `weekly allowance ${weeklyPct}% is at or over the ${maxWeeklyPct}% cap`;
  if (dirty) return "commit or stash first so the diff afterwards is only Codex's";
  return null;
}

/** Parse Git's NUL-delimited porcelain records, including rename source entries. */
function untrackedPaths(porcelainZ) {
  const entries = porcelainZ.split('\0');
  const paths = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.startsWith('?? ')) paths.push(entry.slice(3));
    else if (/[RC]/.test(entry.slice(0, 2))) i++;
  }
  return paths;
}

function capNotice({ weeklyPct, maxWeeklyPct }) {
  return weeklyPct != null && weeklyPct >= maxWeeklyPct
    ? `CODEX-DELEGATE: weekly allowance is now ${weeklyPct}%, at or over the ${maxWeeklyPct}% cap: do not delegate again until it resets`
    : null;
}

function execCommand({ hasTimeout, minutes, codexArgs }) {
  return hasTimeout
    ? { cmd: 'timeout', args: ['--kill-after=30', `${minutes * 60}s`, 'codex', ...codexArgs], spawnTimeoutMs: minutes * 60_000 + 90_000 }
    : { cmd: 'codex', args: codexArgs, spawnTimeoutMs: minutes * 60_000 };
}

function timedOutFrom({ hasTimeout, status, errorCode }) {
  return errorCode === 'ETIMEDOUT' || (hasTimeout && (status === 124 || status === 137));
}

function exitCodeFor(outcome) {
  return outcome === 'changed' ? 0 : outcome === 'no-change' ? 2 : 4;
}

/** Lines in a new file's text, the way git counts them: a last line without a newline still counts. */
function countLines(text) {
  if (!text) return 0;
  return (text.match(/\n/g) || []).length + (text.endsWith('\n') ? 0 : 1);
}

/** Summarize the resulting work without depending on Git or the clock. */
function summarize({ porcelain, numstat, untrackedAdded = 0, startedMs, endedMs, weeklyPct, exitCode, timedOut }) {
  const rows = porcelain.split('\n').filter(Boolean);
  const untracked = rows.filter((row) => row.startsWith('?? ')).length;
  let added = untrackedAdded;
  let removed = 0;
  for (const row of numstat.split('\n')) {
    const match = /^(\d+|-)\t(\d+|-)\t/.exec(row);
    if (match) { added += Number(match[1]) || 0; removed += Number(match[2]) || 0; }
  }
  const files = rows.length;
  const outcome = timedOut ? 'timed-out' : exitCode !== 0 ? 'error' : files === 0 ? 'no-change' : 'changed';
  return { files, added, removed, untracked, minutes: Math.round((endedMs - startedMs) / 6000) / 10, weeklyPct, outcome };
}

/** Make the optional card comment readable in a single line. */
function noteLine(summary) {
  const allowance = summary.weeklyPct == null ? 'allowance unknown' : `weekly allowance ${summary.weeklyPct}%`;
  return `Codex delegate: ${summary.outcome}, ${summary.files} files (+${summary.added}/-${summary.removed}) in ${summary.minutes} min; ${allowance}.`;
}

module.exports = { parseArgs, delegatePrompt, refusal, countLines, summarize, noteLine, untrackedPaths, capNotice, execCommand, timedOutFrom, exitCodeFor };
