#!/usr/bin/env node
// scripts/lib/cmux-launch-guard.js — pure decision function for the
// PreToolUse(Bash) hook at ~/.claude/hooks/cmux-launch-guard.sh.
//
// Incident (task #1306, 2026-08-12): a session ran
//   cmux new-workspace --command "claude --model claude-fable-5 <seed>"
// by hand instead of using the canonical launcher (scripts/bsc-next.js:1007 /
// scripts/lib/cmux-launch.js:491, which always appends
// --dangerously-skip-permissions). Without the flag the launched session
// permission-pinged on nearly every tool call, and inbound cross-session
// messages queued to it EXPIRED UNDELIVERED (2 lost in one hour) because
// nothing was there to approve them. Owner: "fix it so no other sessions can
// be thoughtless like that" — must be mechanically impossible, not a CLAUDE.md
// prose rule.
//
// BRO-8969 SUPERSEDES steps 3-4 below: every new interactive claude session typed
// into cmux (new-workspace --command or cmux send) is blocked, flags or not; only a
// resume carrying --dangerously-skip-permissions passes. See CANONICAL_HINT.
//
// DETECTION SHAPE (deliberately narrower than a bare `\bclaude\b` regex,
// which would false-positive on "claude-teams"/"claude-code-guide" — see
// findUnsafeClaudeInvocation below):
//   1. Must contain a bare `new-workspace` token (cmux's create-workspace
//      subcommand).
//   2. Must have a `--command` flag; no --command → nothing to check (a
//      plain `cmux ~/repo` terminal, or `cmux workspace-action ...`).
//   3. Within that --command value, split into shell segments (;/&&/||/|)
//      and look for one whose first token's basename is EXACTLY "claude"
//      AND that includes --model (the shape both bsc-next.js and
//      cmux-launch.js always use for a real interactive launch — this also
//      excludes non-interactive subcommands like `claude doctor`,
//      `claude mcp serve`, `claude --version`, `claude --print "x"`, none of
//      which are the launch class that caused the incident).
//   4. If that segment lacks a bare --dangerously-skip-permissions token →
//      BLOCK.
//   5. One level of recursion into `bash <file>` / `sh <file>` wrapper
//      indirection: cmux-launch.js:508-511 itself types a short
//      ` bash <tmpfile>` as --command and puts the real `claude ...` line
//      inside that file (shell-init race workaround). A hand-rolled launch
//      that copies this shape must not be able to hide the same violation
//      inside the wrapper file — so if a segment's first token is a shell
//      (bash/sh/zsh/dash) and its second token is a readable file, that
//      file's content is scanned the same way, one level deep.
//
// NO ESCAPE HATCH (unlike CMUX_CLOSE_OK=1 in cmux-destructive-guard.sh, which
// exists because closing/restoring a workspace is SOMETIMES legitimate with
// owner approval). Verified empirically 2026-08-12: PreToolUse hooks
// (worktree-enforce.sh, this guard's own siblings) fire identically for a
// session launched WITH --dangerously-skip-permissions — bypass mode disables
// interactive permission PROMPTS, not the fleet's hook-based guardrails. So
// there is no scenario where omitting the flag buys real supervision; a
// bypass escape token would just be a second way to make the exact mistake
// this guard exists to close mechanically impossible. Owner directive on the
// card: "the guard should HARD-BLOCK any claude launch missing
// --dangerously-skip-permissions, with no exception path."
//
// Pure function — no fs access except through the injectable `readFile` used
// for the one-level wrapper-file recursion (defaults to a real, bounded,
// try/catch-wrapped fs read so callers never need to handle exceptions).
// Tested by tests/unit/cmux-launch-guard.test.mjs (CLAUDE.md rule 15).

'use strict';

const SAFE_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
const MAX_WRAPPER_READ_BYTES = 16 * 1024;
const MAX_WRAPPER_DEPTH = 2;

// BRO-8969 (2026-12-08): the rule above only fired when --model was present.
// A hand-typed launch WITHOUT --model got through, came up on Sonnet with no
// bypass, and sat on a setup dialog. The canonical launcher
// (scripts/lib/cmux-launch.js) calls cmux from inside node, so the Bash tool
// never sees its new-workspace call: ANY new claude session typed into cmux
// through the Bash tool is hand-rolled and is blocked, whatever its flags.
// One shape stays allowed: re-opening an EXISTING session with bypass on
// (`claude --resume <id> --dangerously-skip-permissions`), the documented
// closed-tab restore recipe; a resumed session keeps its own model.
const CANONICAL_HINT =
  'Open tabs with the canonical launcher instead: `node scripts/launch-claude-tab.js --title "<title>" --seed "<prompt>"` ' +
  '(Opus by default, bypass on, launch verified), or `node scripts/linear-next.js --id BRO-N --tab` for a card. ' +
  'Re-opening an existing session is allowed as `claude --resume <id> --dangerously-skip-permissions`.';

// Non-interactive claude uses: nothing to supervise, never a tab session.
const NON_INTERACTIVE_SUBCOMMANDS = new Set(['doctor', 'mcp', 'config', 'update', 'install', 'migrate-installer', 'setup-token']);
const NON_INTERACTIVE_FLAGS = new Set(['--version', '-v', '--print', '-p', '--help', '-h']);
const RESUME_FLAGS = new Set(['--resume', '-r', '--continue', '-c']);

function classifyClaudeTokens(tokens) {
  const args = tokens.slice(1);
  if (args.some((t) => NON_INTERACTIVE_FLAGS.has(t))) return 'non-interactive';
  const firstPositional = args.find((t) => !t.startsWith('-'));
  if (firstPositional && NON_INTERACTIVE_SUBCOMMANDS.has(firstPositional) && args.indexOf(firstPositional) === 0) return 'non-interactive';
  const bypass = args.includes('--dangerously-skip-permissions');
  if (args.some((t) => RESUME_FLAGS.has(t))) return bypass ? 'resume-ok' : 'resume-no-bypass';
  return 'new-session';
}

function extractFlagValue(cmd, flag) {
  const re = new RegExp(`${flag}(?:=|\\s+)("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\\S+)`);
  const m = cmd.match(re);
  if (!m) return null;
  let val = m[1];
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1);
  }
  return val;
}

// Splits a shell command string into top-level statement segments on
// ; / && / || / | / newline. Not a real shell parser (doesn't track nested
// quotes across separators) — good enough for the narrow claude-invocation
// scan below, which only needs each segment's leading tokens.
function splitSegments(str) {
  return str.split(/&&|\|\||[;\n|]/);
}

function stripEnvPrefix(segment) {
  let rest = segment.trim();
  const envRe = /^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/;
  while (envRe.test(rest)) rest = rest.replace(envRe, '');
  return rest;
}

function segmentTokens(segment) {
  const rest = stripEnvPrefix(segment);
  return rest.split(/\s+/).filter(Boolean);
}

function firstTokenBasename(segment) {
  const tokens = segmentTokens(segment);
  const tok = tokens[0];
  if (!tok) return null;
  const parts = tok.split('/');
  return parts[parts.length - 1] || null;
}

function defaultReadFile(filePath) {
  try {
    const fs = require('fs');
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_WRAPPER_READ_BYTES) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

// `sh -c "<script>"` / `bash -lc '<script>'`: the script string, unquoted.
function shellDashCScript(segment) {
  const m = /\s-[a-z]*c\s+("((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+))/.exec(stripEnvPrefix(segment));
  if (!m) return null;
  return m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : m[4]);
}

// Returns {segment, verdict} for the first claude invocation in `str` that a
// tab must not be started with: a new interactive session (any flags), or a
// resume without --dangerously-skip-permissions. null when none. Recurses into
// bash/sh/zsh/dash <file> wrappers and `sh -c "<script>"`, MAX_WRAPPER_DEPTH deep.
function findUnsafeClaudeInvocation(str, depth, readFile) {
  if (depth > MAX_WRAPPER_DEPTH) return null;
  const segments = splitSegments(str);
  for (const seg of segments) {
    const bin = firstTokenBasename(seg);
    if (!bin) continue;
    if (bin === 'claude') {
      const verdict = classifyClaudeTokens(segmentTokens(seg));
      if (verdict === 'new-session' || verdict === 'resume-no-bypass') return { segment: seg.trim(), verdict };
      continue;
    }
    if (SAFE_SHELLS.has(bin)) {
      const script = shellDashCScript(seg);
      if (script) {
        const nested = findUnsafeClaudeInvocation(script, depth + 1, readFile);
        if (nested) return nested;
        continue;
      }
      if (!readFile) continue;
      const tokens = segmentTokens(seg);
      const fileArg = tokens.slice(1).find((t) => !t.startsWith('-'));
      if (fileArg) {
        const content = readFile(fileArg);
        if (content) {
          const nested = findUnsafeClaudeInvocation(content, depth + 1, readFile);
          if (nested) return nested;
        }
      }
    }
  }
  return null;
}

// The text a `cmux send ...` types into a tab, with its --workspace/--surface
// targeting flags removed and the typed "\n" turned into a line break.
function cmuxSendTexts(cmd) {
  return [...String(cmd).matchAll(/(?:^|[\s;&|/])cmux\s+(?:[^\n;&|]*?\s)?send\s+([^\n;&|]*)/g)].map((m) => cleanSendText(m[1]));
}
function cmuxSendText(cmd) { return cmuxSendTexts(cmd)[0] ?? null; }
function cleanSendText(raw) {
  let rest = raw.replace(/--(?:workspace|surface|window|pane)(?:=|\s+)\S+/g, ' ').trim();
  if ((rest.startsWith('"') && rest.endsWith('"')) || (rest.startsWith("'") && rest.endsWith("'"))) rest = rest.slice(1, -1);
  return rest.replace(/\\n/g, '\n');
}

/**
 * @param {string} bashCommand - the raw Bash tool_input.command string.
 * @param {{readFile?: (path: string) => (string|null)}} [opts]
 * @returns {{block: boolean, reason: string|null}}
 */
function evaluateCmuxLaunch(bashCommand, opts = {}) {
  const cmd = bashCommand || '';
  const readFile = 'readFile' in opts ? opts.readFile : defaultReadFile;
  const candidates = [];
  if (/(^|[^a-z0-9-])new-workspace([^a-z0-9-]|$)/i.test(cmd)) {
    const v = extractFlagValue(cmd, '--command');
    if (v != null) candidates.push({ typed: v, how: 'cmux new-workspace --command' });
  }
  if (/(^|[\s;&|/])cmux\s/.test(cmd)) {
    for (const t of cmuxSendTexts(cmd)) candidates.push({ typed: t, how: 'cmux send' });
  }
  let unsafe = null;
  let how = null;
  for (const c of candidates) {
    unsafe = findUnsafeClaudeInvocation(c.typed, 0, readFile);
    if (unsafe) { how = c.how; break; }
  }
  if (!unsafe) return { block: false, reason: null };

  const why = unsafe.verdict === 'resume-no-bypass'
    ? 'resumes a claude session without --dangerously-skip-permissions (the tab would stall on permission prompts and inbound messages expire undelivered, 2026-08-12)'
    : 'starts a new claude session by hand (2026-12-08: a launch like this without --model came up on Sonnet, without bypass, stuck on a setup dialog)';
  return {
    block: true,
    reason: `${how} ${why}: \`${unsafe.segment}\`. ${CANONICAL_HINT}`,
  };
}

module.exports = {
  evaluateCmuxLaunch,
  extractFlagValue,
  splitSegments,
  segmentTokens,
  firstTokenBasename,
  findUnsafeClaudeInvocation,
  classifyClaudeTokens,
  cmuxSendText,
  cmuxSendTexts,
};

if (require.main === module) {
  let input = process.argv[2];
  if (input === undefined) {
    input = require('fs').readFileSync(0, 'utf8');
  }
  const result = evaluateCmuxLaunch(input);
  if (result.block) {
    process.stderr.write(result.reason + '\n');
    process.exit(2);
  }
  process.exit(0);
}
