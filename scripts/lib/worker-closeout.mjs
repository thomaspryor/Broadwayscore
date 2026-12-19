// BRO-9640: one consistent order for a worker's close-out. On 2026-12-19 a worker sent `REPORT-BACK BRO-9589: partial`
// at 18:33:10Z; the Stop gate [VE:RETROCOV] then demanded "commit it and land it" for its retro row, while the PreToolUse
// after-report guard (session-fanout-guards.mjs afterReportDecision, BRO-8468 item 10) refused every commit and push
// until a new message arrived. One gate demanded what another forbade, and the KEEP OPEN the guard suggested was
// refused by DEADWAIT.
// The order is now: the close-out a worker owes (retro row, cost row, both on main) is allowed AFTER a PARTIAL/BLOCKED
// report, as the only post-report writes, and only while it is still owed. Pure decisions here; git/transcript reads
// are the two small IO helpers at the bottom. Wired in session-fanout-guards.mjs (afterReportDecision, --before-report).
// Kill switch: WORKER_CLOSEOUT_DISABLE=1 (back to the old refuse-everything behaviour).
// Tests: tests/unit/worker-closeout-deadlock.test.mjs (replays the 2026-12-19 sequence).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { splitShellCommands, skipWrappers } from './push-command.mjs';
import { walkTranscript } from './transcript-scan.mjs';
import { stopHookDecision, transcriptHasTool } from './retro-coverage-stop.mjs';

/** The only files a post-report commit may carry. */
export const CLOSEOUT_FILES = ['data/audit/session-retro.jsonl', 'data/audit/claude-session-cost.jsonl'];
const LAND_REFSPEC_RE = /^HEAD:refs\/heads\/land\/[A-Za-z0-9._\/-]+$/;
const READ_ONLY_GIT = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'merge-base', 'ls-files']);
const CLOSEOUT_SCRIPT_RE = /^(?:\.\/)?scripts\/(?:lib\/session-retro\.js|record-claude-session-cost\.js)$/;

const norm = (p) => String(p || '').replace(/^\.\//, '');
const isLedger = (p) => CLOSEOUT_FILES.includes(norm(p));

/** PURE. Two views of a shell string: `exec` (everything the shell can still expand: outside quotes and inside double quotes) and `outside` (outside every quote). */
export function quoteViews(src) {
  let exec = ''; let outside = ''; let q = '';
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q === "'") { if (c === "'") q = ''; continue; }
    if (c === '\\') { exec += c + (src[i + 1] || ''); if (!q) outside += 'x'; i++; continue; }
    if (q === '"') { if (c === '"') q = ''; else exec += c; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    exec += c; outside += c;
  }
  return { exec, outside };
}

/**
 * PURE. Is `command` made only of close-out writes? -> { ok, why, commits, pushes }. Shape only: no repo state (see closeoutWriteDecision).
 * Strict on purpose (BRO-9640 review): no cd, wrappers, VAR= prefixes or git global options (the checked checkout must be the run one);
 * commit takes only -m/-q (no pathspec, which commits the working tree); node takes only the two ledger scripts as its first word.
 */
export function closeoutShape(command) {
  const raw = String(command || '');
  // No substitution, heredoc or redirect that could hide other work. Single-quoted text is literal; a double-quoted message may
  // say "->" or "<name>" but still runs $(...) and backticks. fd copies and /dev/null are fine. A real scanner: regex stripping
  // mis-pairs quotes inside quotes and escaped quotes (Gemini review, BRO-9640).
  const { exec, outside } = quoteViews(raw.replace(/\b2>&1\b|\b[12]?>\s*\/dev\/null\b/g, ''));
  if (/`|\$\(/.test(exec)) return { ok: false, why: 'command substitution' };
  if (/<<|[<>]/.test(outside)) return { ok: false, why: 'heredoc or redirect' };
  const cmds = splitShellCommands(raw).filter((c) => c.words.length);
  if (!cmds.length) return { ok: false, why: 'empty' };
  let wrote = false; let commits = false; let pushes = false;
  for (const { words } of cmds) {
    if (skipWrappers(words) !== 0) return { ok: false, why: 'wrapper or VAR= prefix' };
    const exe = words[0];
    const rest = words.slice(1);
    if (exe === 'node') {
      if (CLOSEOUT_SCRIPT_RE.test(String(rest[0] || ''))) { wrote = true; continue; }
      return { ok: false, why: `node ${rest[0] || ''}` };
    }
    if (exe !== 'git') return { ok: false, why: exe };
    const sub = rest[0];
    const args = rest.slice(1);
    if (!sub || sub.startsWith('-')) return { ok: false, why: 'git with global options' };
    if (READ_ONLY_GIT.has(sub)) { if (args.some((a) => /^--output\b|^-o$/.test(a))) return { ok: false, why: 'git read command writing a file' }; continue; }
    if (sub === 'fetch') {
      if (!args.every((a) => /^(?:-q|--quiet|origin|main)$/.test(a))) return { ok: false, why: 'git fetch with options' };
      continue;
    }
    if (sub === 'add') {
      if (!args.length || !args.every(isLedger)) return { ok: false, why: 'git add of a non-ledger path' };
      wrote = true; continue;
    }
    if (sub === 'commit') {
      // only `-m <message>` / `--message=<message>` / -q: -a, --amend, -F, a pathspec or any other flag would carry or rewrite more than the index
      let hasMsg = false;
      for (let k = 0; k < args.length; k++) {
        if (args[k] === '-m' && k + 1 < args.length) { hasMsg = true; k++; } else if (/^--message=/.test(args[k])) hasMsg = true; else if (!/^(?:-q|--quiet)$/.test(args[k])) return { ok: false, why: 'git commit with extra options or paths' };
      }
      if (!hasMsg) return { ok: false, why: 'git commit without -m' };
      wrote = true; commits = true; continue;
    }
    if (sub === 'push') {
      const flags = args.filter((a) => a.startsWith('-'));
      const pos = args.filter((a) => !a.startsWith('-'));
      if (flags.some((f) => !/^(?:-q|--quiet)$/.test(f))) return { ok: false, why: 'git push with options' };
      if (pos.length !== 2 || pos[0] !== 'origin' || !LAND_REFSPEC_RE.test(pos[1])) return { ok: false, why: 'git push is not origin HEAD:refs/heads/land/*' };
      wrote = true; pushes = true; continue;
    }
    return { ok: false, why: `git ${sub}` };
  }
  return wrote ? { ok: true, why: 'close-out write', commits, pushes } : { ok: false, why: 'no write (nothing to exempt)' };
}

/**
 * PURE. May this Bash command run after a PARTIAL/BLOCKED report? Only while the close-out is still owed, only a close-out
 * shape, and only when the repo state proves nothing else rides along:
 *   stagedFiles  `git diff --cached --name-only` (a commit takes the index)
 *   branchFiles  files this branch changed vs the merge-base with origin/main (a land push carries every commit of HEAD)
 * Unknown facts (null) deny, which is the old behaviour.
 */
export function closeoutWriteDecision({ command, owed, stagedFiles = null, branchFiles = null }) {
  if (!owed) return { allow: false, why: 'close-out is not owed (already on main, or nothing landed)' };
  const s = closeoutShape(command);
  if (!s.ok) return { allow: false, why: s.why };
  const isCommit = s.commits; const isPush = s.pushes; // from the parsed words, never a regex over the raw string
  if ((isCommit || isPush) && !Array.isArray(stagedFiles)) return { allow: false, why: 'index state unknown' };
  if (isCommit && !stagedFiles.every(isLedger)) return { allow: false, why: 'index holds a non-ledger file' };
  if (isPush) {
    if (!Array.isArray(branchFiles)) return { allow: false, why: 'branch diff unknown' };
    if (!stagedFiles.every(isLedger)) return { allow: false, why: 'index holds a non-ledger file' };
    const other = branchFiles.filter((f) => !isLedger(f));
    if (other.length) return { allow: false, why: `branch carries other work (${other.slice(0, 3).join(', ')})` };
  }
  return { allow: true, why: 'close-out write while owed' };
}

/** PURE. The text a worker reads when it is stopped after a report: exact next steps, no "a hook blocks this session". */
export function afterReportMessage({ card, work, pending, owed }) {
  return `You already reported ${card} as PARTIAL/BLOCKED to your parent, so this session does no more of the work itself (${work.join(', ')}). `
    + (owed
      ? `One thing is still yours to finish: the close-out. Run \`node scripts/lib/session-retro.js --check --record\` (add \`--no-action="<why>"\` if it asks for fix links), record the cost row with \`node scripts/record-claude-session-cost.js\`, commit only data/audit/session-retro.jsonl and data/audit/claude-session-cost.jsonl, push \`HEAD:refs/heads/land/<name>\` and wait for the Land run. Those commands are allowed now. `
      : '')
    + 'Then finish with: SAFE TO ARCHIVE — reported PARTIAL to the parent; what is left is on the card (name the card and what remains). '
    + 'Do not end with KEEP OPEN on your parent, a card or a date: nothing would wake you, so that ending is refused. '
    + (pending ? '' : 'This Stop check resumes you once to correct the closing; it does not authorize more work. ');
}

/** PURE. What a PARTIAL/BLOCKED REPORT-BACK should hold back until the close-out is on main. */
export function beforeReportDecision({ owed, message, mode = 'advisory' }) {
  if (!owed || mode === 'off') return { decision: 'allow', reason: owed ? 'mode off' : 'nothing owed' };
  const text = `Before reporting PARTIAL/BLOCKED, land your close-out: ${message} Landing it first keeps it possible after the report. (BRO-9640)`;
  return mode === 'block' ? { decision: 'block', message: text } : { decision: 'advise', message: text };
}

// ---- IO helpers (each fails to "unknown", which only ever withholds the exemption)
// Facts are read at the hook's cwd; closeoutShape forbids cd, git -C and wrappers, so the command runs in that same checkout.
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').filter(Boolean);

/** { stagedFiles, branchFiles } for the checkout at cwd; either is null when git cannot say. */
export function gitFacts(cwd) {
  let stagedFiles = null; let branchFiles = null;
  try { stagedFiles = git(cwd, ['diff', '--cached', '--name-only']); } catch { /* unknown */ }
  try { git(cwd, ['fetch', '-q', 'origin', 'main']); } catch { /* a stale origin/main only over-denies */ }
  try {
    const base = git(cwd, ['merge-base', 'HEAD', 'origin/main'])[0];
    // every file any commit of the branch touched (a net diff would hide a change that a later commit reverts), minus commits
    // origin/main already carries as a patch-equivalent: land.yml rebases a landed commit to a new sha, and the worker's local
    // branch still holds the original (--cherry-pick drops it, so the close-out push is not refused for work that already landed)
    if (base) branchFiles = git(cwd, ['log', '--cherry-pick', '--right-only', '--no-merges', '--format=', '--name-only', 'origin/main...HEAD']);
  } catch { /* unknown */ }
  return { stagedFiles, branchFiles };
}

/** { owed, reason, message } from the transcript: is a retro or cost row still not on main? Reuses the Stop gate's own decision. */
export function closeoutOwed(transcriptPath, env = process.env) {
  try {
    if (env.WORKER_CLOSEOUT_DISABLE === '1' || !transcriptPath || !fs.existsSync(transcriptPath)) return { owed: false, reason: 'disabled or no transcript' };
    const hasGetSession = transcriptHasTool(fs.readFileSync(transcriptPath, 'utf8'), 'mcp__claude-code-remote__get_session');
    const d = stopHookDecision({ lastMessage: 'SAFE TO ARCHIVE — closing', events: walkTranscript(transcriptPath), env: { ...env, CLAUDE_CODE_REMOTE: 'true' }, hasGetSession });
    return d.decision === 'block' ? { owed: true, reason: d.reason, message: d.message } : { owed: false, reason: d.reason };
  } catch (e) { return { owed: false, reason: `unreadable: ${e && e.message}` }; }
}
