#!/usr/bin/env node
// scripts/lib/review-coverage.mjs (BRO-5359) — did a /ship-check (or /code-review)
// really run, or only get invoked? Sessions were calling the Skill and then
// running one cheap reviewer, after the code had already landed. The Stop
// hook only saw "a Skill call exists", and land/* pushes were never gated, so
// nothing could tell a reduced run from a full one.
//
// This lib reads the session transcript and answers one question: after the
// last real ship-check/code-review run, did the reviewers the skill requires
// actually get launched? Required (cloud profile, see .claude/commands/ship-check.md):
//   1. a Claude codebase review: an Agent call (review-panelist preferred; some containers lack that
//      type and sessions fall back to general-purpose, so any subagent type counts) with a real
//      review prompt
//   2. an external adversarial review: curl to api.openai.com / Gemini, `codex exec`, or the
//      repo-reading Gemini wrapper `node scripts/gemini/review.js` that printed its full ok status line with reads >= 1 and a review body (BRO-7987)
// tsc/lint/build are NOT checked here: land.yml runs them strictly on the rebased tree.
// Known limits (accepted, BRO-5359 ship-check): this sets a floor, not proof of review quality;
// coverage is not tied to the pushed diff hash (verify-edits.sh's fixup budget covers edits made
// after the review); /code-review runs are trusted, not coverage-checked. Heredoc bodies are data
// (BRO-5430), so a review run as `bash <<EOF ... curl ... EOF`, or written to a script by a heredoc
// and run in the same command, does not count; the ship-check recipe keeps curl/codex outside it.
//
// One implementation for both enforcement points:
//   - land gate:   land-preflight.mjs runHook -> landGateDecision (blocks a land/* push)
//   - Stop hook:   verify-edits.sh (the Stop hook wired in EVERY cloud container) pipes its input to `--stop-hook`;
//                  a final 'SAFE TO EXIT' after a hollow ship-check is refused. A separate new hook would only
//                  reach containers whose cached setup was built after it landed, and a hooks/lib one is never
//                  wired at all (scripts/install-home-claude-config.js wires only .claude/hooks/<name>.sh).
//
// Rules (cloud only, CLAUDE_CODE_REMOTE=true):
//   land gate  - a `git push ... land/*` over 30 gated lines needs complete ship-check coverage, plus
//                `npm run build` when the diff touches src/. Bypass: `# NO-SHIP-CHECK: <15+ chars>` inside
//                the push command. Kill switches: SHIP_CHECK_LAND_GATE_DISABLE=1; LAND_PREFLIGHT_DISABLE=1
//                turns off the whole land hook. Events are logged to .claude/land-preflight.jsonl.
//   Stop hook  - for a session with a /ship-check run: reviewers ran; /did-it-work ran a real
//                command before the next skill (or printed TESTED); /what-else searched the Linear board;
//                the Linear Done close-out came after the last land push.
//                Bypass lines in the closing message: NO-SHIP-CHECK / NO-DID-IT-WORK / NO-WHAT-ELSE /
//                NO-WRAP-UP: <reason, 10+ chars>, each waiving only its own check. Kill switch
//                SHIP_CHECK_COVERAGE_DISABLE=1. Blocks at most 3 times per session.
// and it produces the evidence BRO-4277 wanted (`--record`), so a pass verdict is only
// written when coverage is complete.
//
// CLI:
//   node scripts/lib/review-coverage.mjs --transcript=<path> [--json]
//   node scripts/lib/review-coverage.mjs --record [--transcript=<path>]   (session transcript auto-found)
//   node scripts/lib/review-coverage.mjs --record --from-reviewer   (unattended sessions, BRO-10270: also
//       needs a `gemini/review.js --verdict` SHIP on this exact code; see reviewer-verdict.js)
//   node scripts/lib/review-coverage.mjs --stop-hook          (Stop hook JSON on stdin; exit 2 blocks)
// Exit: 0 complete, 3 incomplete, 2 transcript not found. Fails open (exit 0) on internal error
// for hook use (--json, --stop-hook), never for --record.

import './llm-usage-install.js'; // LLM spend meter: keep it the first import (BRO-5043)
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { walkTranscript, isStopHookFeedback } from './transcript-scan.mjs';
import { linearCommands } from './linear-command.js';
import { isMainModule } from './is-main-module.mjs';
const { evaluateGapAnswers, answerInstructions, ranBeforeLastEditAdvice } = createRequire(import.meta.url)('./skeptic-gap-answers.js');
const { validateCheck, sessionRoot } = createRequire(import.meta.url)('./skeptic-check-validate.js'); // BRO-8998

const { stripHeredocBodies } = createRequire(import.meta.url)('./infra-review-scope.js');
const { splitUnquoted } = createRequire(import.meta.url)('./shell-split-unquoted.js');
const { ISSUE_ID_MARKER_PREFIX } = createRequire(import.meta.url)('./linear-session-reporting.js');
// `linear-session.js report` prints this right after the comment is created (BRO-8072).
const POSTED_REPORT_RE = new RegExp(`${ISSUE_ID_MARKER_PREFIX}[0-9a-f-]{8,}`, 'i');

export const STRONG_SKILLS = ['ship-check', 'code-review'];
// By-hand fallback when the Skill call fails with "Unknown skill" (BRO-5068):
// reading the command file after the failure counts as the run (mirrors verify-edits.sh).
const FALLBACK_FILES = {
  'ship-check': ['.claude/commands/ship-check.md', '.agents/skills/ship-check/SKILL.md'],
};
// A real external review POSTs a prompt: curl with a request body to a model endpoint, or `codex exec`,
// in command position. Not `echo curl api.openai.com`, not `curl .../v1/models`, not a grep for the host.
const MODEL_ENDPOINT_RE = /api\.openai\.com\/v1\/(?:chat\/completions|responses)|generativelanguage\.googleapis\.com\/\S*:generateContent/;
const DATA_FLAG_RE = /\s(?:-d|--data(?:-[a-z]+)?|--json)\b/;
// BRO-7714: wrapper prefixes before the word still run it: timeout/gtimeout [-flags] N, nice [-n N],
// env [VAR=..], time, and `perl -e '...alarm...' N` (quotes are already blanked to "" in shellCode).
// Exported as CMD_WRAPPER_PREFIX: live-run-stop.mjs shares it for its direct-run and dispatch checks.
export const CMD_WRAPPER_PREFIX = String.raw`(?:\w+=\S*|(?:g?timeout|nice|env|time|nohup|exec)(?:\s+-\S+(?:\s+\d+)?)*(?:\s+\d+[smhd]?)?|perl\s+-e\s*(?:""|'')(?:\s+\d+)?)`;
const WRAPPER = CMD_WRAPPER_PREFIX;
const cmdPos = (word) => new RegExp(`(?:^|[;&|(\\n]|\\$\\()\\s*(?:${WRAPPER}\\s+)*${word}\\b`);
const CURL_POS_RE = cmdPos('curl');
const CODEX_POS_RE = cmdPos('codex\\s+exec');
// BRO-7987: the repo-reading Gemini reviewer. review.js prints one status line on stderr and the review
// body on stdout, and the two can reach the tool result in either order (the ship-check block cats the
// body after the run ends), so "last status-looking line" breaks when the body quotes a FAILED:/MISSING:
// line. Only an ok or no-reads run prints a body, and no-reads carries NO_READS_HEADER, so a run counts
// when the result has review.js's full ok line with reads >= 1, no no-reads header, and a real body.
// A hand-typed copy of the full ok line after a failed run still passes: same floor-not-proof limit as above.
const GEMINI_WRAPPER_POS_RE = cmdPos(String.raw`node\s+(?:\S*/)?scripts/gemini/review\.js(?=[\s;&|)]|$)`);
const { NO_READS_HEADER } = createRequire(import.meta.url)('../gemini/review.js');
export const isGeminiReviewCall = (cmd) => GEMINI_WRAPPER_POS_RE.test(shellCode(cmd));
export function geminiReviewOk(content) {
  const text = String(content || '');
  if (text.includes(NO_READS_HEADER)) return false;
  if (!GEMINI_OK_LINE_RE.test(text)) return false;
  return text.replace(GEMINI_OK_LINE_RE_G, '').trim().length >= MIN_RESULT_CHARS;
}
// review.js main() `GEMINI-REVIEW: ok model=M reads=N partial=P unbundled=U ...`, pinned by a test on the producer.
const GEMINI_OK_LINE_SRC = String.raw`^GEMINI-REVIEW: ok model=\S+ reads=[1-9]\d*(?: \S+)*[ \t]*$`;
const GEMINI_OK_LINE_RE = new RegExp(GEMINI_OK_LINE_SRC, 'm');
const GEMINI_OK_LINE_RE_G = new RegExp(GEMINI_OK_LINE_SRC, 'gm');
// The shell code a command runs, for "is X in command position" checks: heredoc bodies and quoted
// strings blanked in ONE pass (BRO-5430). Two passes ('...' first) let an apostrophe in prose
// ("what's", in a heredoc prompt or a double-quoted string) pair with a later quote and erase a
// real `$(curl`; heredoc text is data, so a curl line inside one is not a call.
const shellCode = (cmd) => stripHeredocBodies(cmd).replace(/'[^']*'|"[^"]*"/g, '""');

/**
 * BRO-7349: the shell text a Bash call actually RUNS, for "did it land / did it write to Linear".
 * Heredoc bodies and quoted text with spaces are data (a `cat <<EOF` fixture, a `node -e '...'` test,
 * a sed expression); a space-free quote such as "HEAD:refs/heads/land/x" is kept. The script handed
 * to a shell (`bash -c "..."`, `bash <<'EOF' ... EOF`) is code, so it is unwrapped and judged the same way.
 */
const SHELL_C_BEFORE_RE = /(?:^|[\s;&|(])(?:ba|z)?sh\s+-[a-z]*c\s+$/; // bash -c, -lc, -ec (BRO-7701)
const SHELL_HEREDOC_OPEN_RE = /(?:^|[\s;&|(])(?:ba|z)?sh\b[^\n<]*<<-?\s*(['"]?)(\w+)\1[^\n]*$/;
export function runShellCode(command, depth = 0) {
  const raw = String(command || '');
  const inner = [];
  // Quotes are read left to right, so a `bash -c '...'` sitting inside a larger quoted string (a
  // `node -e "..."` fixture) is never seen as its own quote; heredoc bodies are already gone.
  const outer = stripHeredocBodies(raw).replace(/'[^']*'|"[^"]*"/g, (q, at, str) => {
    if (SHELL_C_BEFORE_RE.test(str.slice(Math.max(0, at - 64), at)) /* a bounded look-back: the whole prefix per quote was quadratic (BRO-7701) */) { inner.push(q.slice(1, -1)); return '""'; }
    return /\s/.test(q) ? '""' : q;
  });
  // A heredoc fed to a shell: its opener survived stripping (so it is not itself inside data); take its body from raw.
  const rawLines = raw.split('\n');
  for (const line of outer.split('\n')) {
    const m = SHELL_HEREDOC_OPEN_RE.exec(line);
    const at = m ? rawLines.indexOf(rawLines.find((l) => l.startsWith(line.slice(0, m.index + 1)) && SHELL_HEREDOC_OPEN_RE.test(l))) : -1;
    if (at < 0) continue;
    const endAt = rawLines.findIndex((l, j) => j > at && l.replace(/^\t+/, '') === m[2]);
    inner.push(rawLines.slice(at + 1, endAt < 0 ? undefined : endAt).join('\n'));
  }
  return [outer, ...(depth > 2 ? [] : inner.map((t) => runShellCode(t, depth + 1)))].join('\n');
}
const BUILD_RE = /(?:^|[;&|(\n]|\$\()\s*(?:\w+=\S*\s+|time\s+|timeout\s+\S+\s+)*(?:npm\s+run\s+build|npx\s+next\s+build|next\s+build)\b/;
const SHELL_C_BUILD_RE = /^\s*(?:ba)?sh\s+-[a-z]*c\s[\s\S]*\b(?:npm\s+run\s+build|next\s+build)\b/;
const MIN_PANELIST_PROMPT = 200; // chars: "say ok" is not a review
const MIN_RESULT_CHARS = 40;
const isExternalReviewCall = (cmd) => {
  const code = shellCode(cmd);
  // The URL is often quoted, so endpoint and body flag read the command with quotes kept, heredoc text out.
  const visible = stripHeredocBodies(cmd);
  return (CURL_POS_RE.test(code) && MODEL_ENDPOINT_RE.test(visible) && DATA_FLAG_RE.test(visible)) || CODEX_POS_RE.test(code);
};
// BRO-7839: the third ship-check reviewer asks the owner's question ("is this fully tested?") over the diff plus the
// commands the session ran. It counts once its output carries the SKEPTIC REVIEW verdict line. Required from
// SKEPTIC_REQUIRED_FROM (CLAUDE.md rule 19: advisory first); before that a missing run is only reported.
export const SKEPTIC_CMD_RE = /(?:^|[;&|(\n]|\$\()\s*(?:\w+=\S*\s+|timeout\s+\S+\s+)*node\s+(?:\S*\/)?scripts\/lib\/skeptic-review-stop\.mjs(?:\s+--[\w-]+(?:=\S+)?)*\s+--ship-check\b/;
export const SKEPTIC_VERDICT_RE = /^SKEPTIC REVIEW: /m;
export const SKEPTIC_REQUIRED_FROM = '2026-11-25';
export const isSkepticReviewCall = (cmd) => SKEPTIC_CMD_RE.test(shellCode(cmd));
const substantiveResult = (r) => !!r && !r.isError && String(r.content || '').trim().length >= MIN_RESULT_CHARS && !/"error"\s*:/.test(String(r.content));
export const NO_SHIP_CHECK_RE = /#\s*NO-SHIP-CHECK:\s*(\S.{14,})/;

const skillName = (s) => String(s || '').split(':').pop().replace(/^\//, '');

/** Indices (into events) of real ship-check/code-review runs, with the skill name. */
export function findRuns(events, skills = STRONG_SKILLS) {
  const results = new Map();
  for (const e of events) if (e.kind === 'tool_result') results.set(e.tool_use_id, e);
  const runs = [];
  const failed = new Set();
  events.forEach((e, i) => {
    if (e.kind === 'user_text') {
      // Compaction summaries, re-injected skill text and harness wrappers quote <command-name>; only
      // text the owner typed counts as a typed run (BRO-7295).
      if (e.synthetic) return;
      const m = /<command-name>\/?([a-z-]+)<\/command-name>/.exec(e.text || '');
      if (m && skills.includes(m[1])) runs.push({ i, skill: m[1], id: `typed-${i}` });
    } else if (e.kind === 'assistant_tool_use' && e.name === 'Skill') {
      const sk = skillName(e.input?.skill);
      if (!skills.includes(sk)) return;
      const r = results.get(e.id);
      if (r && (r.isError || /unknown skill/i.test(r.content || ''))) failed.add(sk);
      else runs.push({ i, skill: sk, id: e.id });
    } else if (e.kind === 'assistant_tool_use' && (e.name === 'Read' || e.name === 'Bash') && failed.size) {
      const target = e.name === 'Read' ? e.input?.file_path || '' : String(e.input?.command || '');
      for (const sk of [...failed]) {
        const files = FALLBACK_FILES[sk] || [`.claude/commands/${sk}.md`, `.agents/skills/${sk}/SKILL.md`];
        if (files.some((f) => target.endsWith(f) || target.includes(f))) {
          runs.push({ i, skill: sk, id: e.id });
          failed.delete(sk);
        }
      }
    }
  });
  return runs;
}

/**
 * Coverage after the last strong review run in the session.
 * -> { ran, complete, skill, missing: string[], evidence|null }
 */
export function evaluateCoverage(events, { requireBuild = false, now = new Date(), lastMessage = '', env = process.env, editIndices = null, checkOf = null } = {}) {
  const runs = findRuns(events);
  if (runs.length === 0) {
    return { ran: false, complete: false, skill: null, missing: ['no /ship-check or /code-review run in this session'], evidence: null };
  }
  const last = runs[runs.length - 1];
  // /code-review has its own procedure (it never launches these reviewers), so it is not
  // coverage-checked; verify-edits.sh already accepts it as a strong review. A later
  // /code-review therefore also covers an earlier thin ship-check.
  if (last.skill !== 'ship-check') return { ran: true, complete: true, skill: last.skill, missing: [], evidence: null };
  const results = new Map();
  for (const e of events) if (e.kind === 'tool_result') results.set(e.tool_use_id, e);
  const answered = (id) => {
    const r = results.get(id);
    return !!r && !r.isError;
  };
  const answeredWell = (id) => substantiveResult(results.get(id));
  const claude = [];
  const external = [];
  const gemini = [];
  const skeptic = [];
  for (const e of events.slice(last.i + 1)) {
    if (e.kind !== 'assistant_tool_use') continue;
    if (e.name === 'Agent' || e.name === 'Task') {
      if (String(e.input?.prompt || '').length >= MIN_PANELIST_PROMPT && /\b(?:review|audit|adversar\w*)\b/i.test(String(e.input?.prompt)) && answered(e.id)) claude.push(e);
    } else if (e.name === 'Bash' && isExternalReviewCall(String(e.input?.command || '')) && answeredWell(e.id)) {
      external.push(e);
    } else if (e.name === 'Bash' && isGeminiReviewCall(String(e.input?.command || '')) && answered(e.id) && geminiReviewOk(results.get(e.id)?.content)) {
      gemini.push(e);
    } else if (e.name === 'Bash' && isSkepticReviewCall(String(e.input?.command || '')) && answered(e.id) && SKEPTIC_VERDICT_RE.test(String(results.get(e.id)?.content || ''))) {
      skeptic.push(e);
    }
  }
  // BRO-7872: each material gap in the latest skeptic report needs an answer (a command that ran, or a concrete reason).
  // Kept apart from `missing` so each caller can say what to do (re-running /ship-check would only renumber the gaps).
  let unansweredGaps = [];
  let unrunnableGaps = [];
  let ranBeforeLastEdit = null; // BRO-7887 advisory: only measured when the caller passes editIndices
  if (skeptic.length && env.SKEPTIC_GAP_ANSWERS_DISABLE !== '1') {
    const idx = (e) => events.indexOf(e);
    const lastSk = skeptic[skeptic.length - 1];
    const ga = evaluateGapAnswers(events, { firstIdx: idx(skeptic[0]), lastIdx: idx(lastSk), reportText: String(results.get(lastSk.id)?.content || ''), lastMessage, editIndices, checkOf: checkOf || ((c) => validateCheck(c, { root: sessionRoot(), env })) });
    unansweredGaps = ga.unanswered;
    unrunnableGaps = ga.unrunnable || [];
    ranBeforeLastEdit = ga.ranBeforeLastEdit;
  }
  // land.yml runs tsc + lint but NOT `next build`; a src/ change needs the build run by the session.
  // Any build in the session counts (did-it-work often builds before ship-check is invoked).
  const built = events.some((e) => e.kind === 'assistant_tool_use' && e.name === 'Bash' && answered(e.id) && (BUILD_RE.test(shellCode(String(e.input?.command || ''))) || SHELL_C_BUILD_RE.test(String(e.input?.command || ''))));
  const missing = [];
  if (requireBuild && !built) missing.push('the build (`npm run build`, Phase 2 of ship-check): land.yml does not run it and this diff touches src/');
  if (claude.length === 0) missing.push('Claude codebase review (an Agent call, subagent_type review-panelist, with a real review prompt of 200+ characters)');
  if (external.length + gemini.length === 0) missing.push('external adversarial review (curl -d to api.openai.com /v1/chat/completions, Gemini generateContent, `codex exec`, or `node scripts/gemini/review.js` ending GEMINI-REVIEW: ok) with a real response');
  const advisory = [];
  if (skeptic.length === 0) {
    const m = 'skeptic "is this fully tested?" review (`node scripts/lib/skeptic-review-stop.mjs --ship-check`, Phase 5 of ship-check) with its SKEPTIC REVIEW verdict';
    (now.toISOString().slice(0, 10) >= (process.env.REVIEW_COVERAGE_SKEPTIC_FROM || SKEPTIC_REQUIRED_FROM) ? missing : advisory).push(m);
  }
  const complete = missing.length === 0;
  let evidence = null;
  if (complete) {
    const h = createHash('sha256');
    for (const e of [...claude, ...external, ...gemini, ...skeptic]) h.update(`${e.id}\n${results.get(e.id)?.content || ''}\n`);
    evidence = {
      outputsHash: h.digest('hex'),
      invocationId: String(last.id),
      checks: [`claude-subagent-review x${claude.length}`, ...(external.length ? [`external-review x${external.length}`] : []), ...(gemini.length ? [`gemini-review x${gemini.length}`] : []), ...(skeptic.length ? [`skeptic-review x${skeptic.length}`] : [])],
    };
  }
  return { ran: true, complete, skill: last.skill, missing, advisory, evidence, unansweredGaps, unrunnableGaps, ranBeforeLastEdit };
}

/**
 * Pure land-push decision. `gatedLines` = gated diff size of the pushed range.
 * -> { decision: 'allow'|'skip'|'block', reason, message? }
 */
export function landGateDecision({ command = '', events = null, gatedLines = 0, budget = 30, touchesSrc = false, env = process.env }) {
  if (env.CLAUDE_CODE_REMOTE !== 'true') return { decision: 'skip', reason: 'not a cloud session (the Mac has its own finish-line gate)' };
  if (env.SHIP_CHECK_LAND_GATE_DISABLE === '1') return { decision: 'skip', reason: 'SHIP_CHECK_LAND_GATE_DISABLE=1' };
  const bypass = NO_SHIP_CHECK_RE.exec(command);
  if (bypass) return { decision: 'allow', reason: `NO-SHIP-CHECK bypass: ${bypass[1].trim()}` };
  if (!events || events.length === 0) return { decision: 'skip', reason: 'no transcript to judge (fails open)' };
  if (gatedLines <= budget) return { decision: 'skip', reason: `gated diff is ${gatedLines} lines (<= ${budget})` };
  const cov = evaluateCoverage(events, { requireBuild: touchesSrc, env });
  if (cov.complete && cov.unansweredGaps?.length) {
    return {
      decision: 'block',
      reason: 'skeptic gaps unanswered',
      message: [
        `LAND BLOCKED (BRO-7872): the skeptic reviewer listed ${cov.unansweredGaps.length} gap(s) this session has not answered. Do not re-run /ship-check (that only renumbers them).`,
        answerInstructions(cov.unansweredGaps),
        'Then push again. Only if this truly cannot be answered: `# NO-SHIP-CHECK: <reason, 15+ chars>` in the push command (logged).',
      ].join('\n'),
    };
  }
  if (cov.complete) return { decision: 'allow', reason: `${cov.skill} coverage complete` };
  return {
    decision: 'block',
    reason: 'review coverage incomplete',
    message: [
      `LAND BLOCKED (BRO-5359): this push lands ${gatedLines} lines of code but the session has no complete review yet.`,
      'Missing:',
      ...cov.missing.map((m) => `  - ${m}`),
      'Run the real /ship-check now, before landing: follow its cloud profile (a Claude review Agent AND an external reviewer), fix what it finds, then push again.',
      'land.yml runs tsc and lint on the rebased tree, but NOT the build: a src/ change needs `npm run build` from you. Do not skip the reviewers for that reason.',
      'Only if the review truly cannot run: add `# NO-SHIP-CHECK: <reason, 15+ chars>` to the push command (logged).',
    ].join('\n'),
  };
}


const TESTED_RE = /(?:^|\n)[\s*#>_`=\u2500-\u257f-]*TESTED\b/;
/**
 * Did the skill run at index `from` execute anything before the next skill started? A real command in
 * that window is the substance of /did-it-work; the TESTED header is only how it gets reported
 * (BRO-7315: the header check alone was 14 of 75 sampled Stop blocks, all on sessions that had run it).
 * The window closes at the next skill however it starts: a Skill call, a typed /command, or a read of
 * a skill file (the fallback findRuns accepts). Looking, listing and git do not count as running.
 */
const SKILL_FILE_RE = /\.claude\/commands\/[a-z-]+\.md|\.agents\/skills\/[a-z-]+\/SKILL\.md/;
const LOOK_ONLY_RE = /^(?:echo|printf|ls|cat|head|tail|wc|grep|rg|sed|awk|cut|sort|uniq|tr|jq|find|diff|stat|file|which|date|nl|column|cd|pwd|git|true|sleep|wait|export|set|test|\[)$/;
export function runsSomething(command) {
  return splitUnquoted(stripHeredocBodies(String(command || '')).replace(/\n/g, ';')).some((seg) => {
    const words = seg.trim().replace(/^[({]\s*/, '').split(/\s+/).filter((w) => w && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
    return words.length > 0 && !LOOK_ONLY_RE.test(words[0]);
  });
}
function ranCommandIn(events, from) {
  for (let i = from + 1; i < events.length; i++) {
    const e = events[i];
    if (e.kind === 'user_text' && !e.synthetic && /<command-name>/.test(e.text || '')) return false;
    if (e.kind !== 'assistant_tool_use') continue;
    if (e.name === 'Skill') return false;
    const target = e.name === 'Read' ? String(e.input?.file_path || '') : e.name === 'Bash' ? String(e.input?.command || '') : '';
    if (SKILL_FILE_RE.test(target)) return false;
    if (e.name === 'Bash' && runsSomething(target)) return true;
  }
  return false;
}
// The board is Linear. The old GitHub roadmap (issue 1 of broadway-scorecard-data) is retired and no longer counts.
// Command position: line start, after ; & | ( { or a newline, or after a shell keyword (a for/while/if body).
// Run on shellCode() output, so quoted strings and heredoc bodies are already blanked; comments are dropped too.
const BOARD_CMD_POS = String.raw`(?:^|[;&|(\n]|\{\s|\b(?:do|then|else)\s)\s*`;
const boardShell = (cmd) => shellCode(cmd).replace(/(^|\s)#[^\n]*/g, '$1');
const BOARD_READ_RE = new RegExp(`${BOARD_CMD_POS}(?:node\\s+)?\\S*linear-brain\\.js\\s+find\\b|${BOARD_CMD_POS}(?:node\\s+)?\\S*linear-next\\.js\\s+--list\\b`);
// Cloud names the Linear connector's tools mcp__<uuid>__list_issues; GitHub's mcp__github__list_issues must not count.
const BOARD_READ_TOOL_RE = /linear.*__list_issues$|^mcp__[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}__list_issues$/i;
const LAND_PUSH_RE = /\bgit\b[^\n;&|]*\bpush\b[^\n;&|]*\bland\//;
// The land workflow itself (land.yml), not its land-* helpers (land-ref-prune.yml, visual-approval-land.yml, ...).
const LAND_WORKFLOW_RE = /(?:^|\/)land\.ya?ml$/;
const LAND_DISPATCH_CMD_RE = /(?:\bgh\s+workflow\s+run|cloud-dispatch\.js)\s+(?:\S*\/)?land\.ya?ml\b/;
const LAND_PUSH_REFUSED_RE = /\[(?:remote )?rejected\]|^error: failed to push|^fatal: /m;

/**
 * Indices of the events where this session landed code: a `git push … land/<name>` that really
 * ran (not a dry run, a delete, or one a hook blocked), or an MCP landing (create_branch of
 * land/<name>, a dispatch of the land workflow). Shared with root-cause-stop.mjs (BRO-7294).
 * -> number[]
 */
export function landedPushIndices(events) {
  const answers = new Map(events.filter((e) => e.kind === 'tool_result').map((e) => [e.tool_use_id, e]));
  const out = [];
  events.forEach((e, i) => {
    if (e.kind !== 'assistant_tool_use') return;
    const r = answers.get(e.id);
    if (!r || r.isError) return;
    if (e.name === 'Bash') {
      // BRO-7349: only what the shell runs counts; a fixture mentioning `git push … land/x` inside a
      // heredoc or a `node -e` test is not a landing (one real transcript counted 7 such).
      const c = runShellCode(e.input?.command);
      const push = LAND_PUSH_RE.exec(c);
      // Judge the push segment only: `git push … land/x | tail -n 20` must not read as a dry run.
      const segment = push ? c.slice(push.index).split(/[;&|\n]/)[0] : '';
      // A piped push exits 0 even when git refused it, so read the output too.
      const refused = LAND_PUSH_REFUSED_RE.test(String(r.content || ''));
      if (push && !refused && !/--dry-run|\s-n\s|--delete\b|\s-d\s|\s:(?:refs\/heads\/)?land\//.test(segment)) out.push(i);
      else if (LAND_DISPATCH_CMD_RE.test(c)) out.push(i);
    } else if (/^mcp__github__(?:create_branch|push_files|create_or_update_file)$/.test(e.name || '') && String(e.input?.branch || '').startsWith('land/')) {
      out.push(i);
    } else if (e.name === 'mcp__github__actions_run_trigger' && LAND_WORKFLOW_RE.test(String(e.input?.workflow_id || ''))) {
      out.push(i);
    }
  });
  return out;
}

/** Does the message's last meaningful line claim SAFE TO ARCHIVE (legacy SAFE TO EXIT)? Fenced code is ignored. */
export function claimsSafeToArchive(message) {
  const text = String(message || '').replace(/```[\s\S]*?```/g, '');
  const lines = text.split('\n').map((l) => l.trim().replace(/^[*_>#\s•-]+/, '').replace(/[*_\s]+$/, '')).filter((l) => l && !/^[-=_*~\s\u2500-\u257f\u2022\u00b7]+$/.test(l));
  return lines.length > 0 && /^SAFE TO (?:ARCHIVE|EXIT)\b/.test(lines[lines.length - 1]);
}

/**
 * BRO-7738: index of the last SAFE TO ARCHIVE claim that actually ended a turn (no Stop-hook feedback after it before
 * the next assistant event), or -1. A claim any Stop hook refused (e.g. [VE:ROOTCAUSE], which runs before
 * [VE:LIVERUN] in verify-edits.sh) did not close the session, so it must not start a new chunk: otherwise every retry
 * reads "nothing landed in this chunk" and the later gate never fires (live test, 2026-11-18). `lastMessage`, the claim
 * being judged (it may already be flushed), is skipped, and so is an earlier claim with identical text.
 * root-cause-stop deliberately differs (its chunkStart re-judges claims with its own gate): for it an answer stated
 * before a refused claim still counts, and counting every refused claim out collapsed its chunk to the session start.
 * Here a refused Stop means the owed live run is still owed. With no accepted claim the chunk is the whole session.
 */
export function lastAcceptedClaimIndex(events, lastMessage = '') {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.kind !== 'assistant_text' || e.text === lastMessage || !claimsSafeToArchive(e.text)) continue;
    let refused = false;
    for (let j = i + 1; j < events.length; j++) {
      const f = events[j];
      if (f.kind === 'assistant_text' || f.kind === 'assistant_tool_use') break;
      if (isStopHookFeedback(f)) { refused = true; break; }
    }
    if (!refused) return i;
  }
  return -1;
}

/**
 * The rest of the finish chain, checked for substance (BRO-5359 /what-else): the same
 * "invoked but hollow" failure as /ship-check. Only called for a session that did code work
 * (a /ship-check or /code-review run exists). verify-edits.sh already asks for a MISSING
 * /what-else or /wrap-up; this checks what the ones that ran actually did.
 * -> string[] of problems
 */
export function evaluateChain(events, { lastMessage = '' } = {}) {
  const problems = [];
  const bypass = (tok) => new RegExp(`^\\s*${tok}:\\s*(\\S.{9,})`, 'm').test(lastMessage);
  const texts = (from) => events.slice(from + 1).filter((e) => e.kind === 'assistant_text').map((e) => e.text || '').join('\n');

  const dwi = findRuns(events, ['did-it-work']);
  if (!bypass('NO-DID-IT-WORK')) {
    if (dwi.length === 0) problems.push('/did-it-work was never run (it comes before /ship-check: run the real thing against real data)');
    else if (!TESTED_RE.test(texts(dwi[dwi.length - 1].i)) && !ranCommandIn(events, dwi[dwi.length - 1].i)) problems.push('/did-it-work was invoked but ran nothing: no command before the next skill and no TESTED block (run the real thing against real data, 3 diverse cases)');
  }

  const we = findRuns(events, ['what-else']);
  if (we.length && !bypass('NO-WHAT-ELSE')) {
    const readBoard = events.slice(we[we.length - 1].i + 1).some((e) => e.kind === 'assistant_tool_use' && (
      BOARD_READ_TOOL_RE.test(e.name || '') ||
      (e.name === 'Bash' && BOARD_READ_RE.test(boardShell(String(e.input?.command || ''))))));
    if (!readBoard) problems.push('/what-else never searched the Linear board (after /what-else started: linear-brain.js find, linear-next.js --list, or mcp__Linear__list_issues; the old GitHub roadmap issue and memory/roadmap.md are retired and stale)');
  }

  if (!bypass('NO-WRAP-UP')) {
    const lands = landedPushIndices(events);
    const lastLand = lands.length ? lands[lands.length - 1] : -1;
    let lastDone = -1;
    // BRO-8072: a fix whose effect shows later is paused with a RECHECK-AFTER report, never Done.
    // Posted after the last landing, that report is the close-out; before it, it is not one.
    let lastPaused = -1;
    // BRO-9048: a paused report after the landing whose output never showed the marker (redirected, or cut by a pipe).
    let hiddenMarker = false;
    const answers = new Map(events.filter((e) => e.kind === 'tool_result').map((e) => [e.tool_use_id, e]));
    // Proof it posted: the report prints its issue marker only once the comment exists. A refused report
    // (exit 6 or 7) never prints it, and neither does one whose refusal a pipe turned into exit 0.
    const posted = (e) => { const r = answers.get(e.id); return !!r && !r.isError && POSTED_REPORT_RE.test(String(r.content || '')); };
    events.forEach((e, i) => {
      if (e.kind !== 'assistant_tool_use' || e.name !== 'Bash') return;
      const cmds = linearCommands(e.input?.command);
      if (cmds.some(({ script, verb, args }) => (
        (script === 'linear-brain.js' && verb === 'update' && /^BRO-\d+$/i.test(args._[0] || '') && /^done$/i.test(args.state)) ||
        (script === 'linear-session.js' && verb === 'report' && /^done$/i.test(args.status))
      ))) lastDone = i;
      const isPausedReport = cmds.some(({ script, verb, args }) => script === 'linear-session.js' && verb === 'report' && /^paused$/i.test(args.status));
      if (isPausedReport && posted(e)) lastPaused = i;
      else if (isPausedReport && i > lastLand) hiddenMarker = true;
    });
    if (lastLand >= 0 && lastDone >= 0 && lastDone < lastLand && lastPaused <= lastLand) {
      problems.push('the Linear close-out was posted before the last landing; post it again now that the landing is verified'
        + (hiddenMarker ? ' (a paused report after the landing did not show its __LINEAR_ISSUE_ID__= marker in that same command\'s own output: do not redirect or cut the report output, run it so the marker prints)' : ''));
    }
  }
  return problems;
}

const MAX_STOP_BLOCKS = 3;

/**
 * Pure Stop-hook decision. Blocks only a final "SAFE TO ARCHIVE" (legacy "SAFE TO EXIT") message when the session's last
 * /ship-check or /code-review run lacks its reviewers. A session with no strong review run at
 * all is left to verify-edits.sh's chain gate (it asks for the review itself).
 * -> { decision: 'allow'|'block', reason, message? }
 */
export function stopHookDecision({ lastMessage = '', events = null, env = process.env }) {
  if (env.CLAUDE_CODE_REMOTE !== 'true') return { decision: 'allow', reason: 'not a cloud session' };
  if (env.SHIP_CHECK_COVERAGE_DISABLE === '1') return { decision: 'allow', reason: 'SHIP_CHECK_COVERAGE_DISABLE=1' };
  const text = String(lastMessage || '').replace(/```[\s\S]*?```/g, '');
  // BRO-6020: SAFE TO ARCHIVE is the current claim; legacy SAFE TO EXIT stays an alias.
  if (!claimsSafeToArchive(lastMessage)) return { decision: 'allow', reason: 'not claiming SAFE TO ARCHIVE' };
  if (!events || events.length === 0) return { decision: 'allow', reason: 'no transcript (fails open)' };
  const cov = evaluateCoverage(events, { lastMessage, env });
  // Only a session that did reviewed code work is held to the rest of the chain.
  const problems = [];
  const noShipCheck = /^\s*NO-SHIP-CHECK:\s*(\S.{9,})/m.test(text);
  if (cov.ran && !cov.complete && !noShipCheck) problems.push(...cov.missing.map((m) => `/${cov.skill} did not run its reviewers: ${m}`));
  // BRO-7872: NO-SHIP-CHECK waives the reviewers, not the answers to gaps a reviewer already listed.
  if (cov.unansweredGaps?.length) problems.push(`the skeptic reviewer's gaps have no answer (BRO-7872):\n${answerInstructions(cov.unansweredGaps)}`);
  // The newest message is not flushed to the transcript when the Stop hook runs (verify-edits.sh
  // has the same note), so add it: a TESTED block in the closing message must count.
  // The chain checks apply to sessions that ran /ship-check; a pure /code-review (PR review) is not held to them.
  if (findRuns(events, ['ship-check']).length) problems.push(...evaluateChain([...events, { kind: 'assistant_text', text: String(lastMessage || '') }], { lastMessage: text }));
  if (problems.length === 0) return { decision: 'allow', reason: cov.ran ? 'chain complete' : 'no strong review run' };
  return {
    decision: 'block',
    reason: 'finish chain incomplete',
    message: [
      'BLOCKED (BRO-5359): the finish chain was invoked but not done. A skill call that skips its substance does not count:',
      ...problems.map((m) => `  - ${m}`),
      'Do the missing parts for real (cloud profile in .claude/CLOUD.md), then close out again.',
      'If a step truly cannot run, say why on a line `NO-SHIP-CHECK:` / `NO-DID-IT-WORK:` / `NO-WHAT-ELSE:` / `NO-WRAP-UP: <reason, 10+ chars>` in the closing message.',
    ].join('\n'),
  };
}

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

/** --stop-hook entry: hook JSON on stdin; exit 2 + stderr blocks. Always fails open. */
function stopHookMain() {
  let input = {};
  try {
    input = JSON.parse(readStdin() || '{}');
  } catch {
    return 0;
  }
  const tp = input.transcript_path;
  if (!tp || !fs.existsSync(tp)) return 0;
  const d = stopHookDecision({ lastMessage: input.last_assistant_message || '', events: walkTranscript(tp) });
  const counter = path.join(os.tmpdir(), `review-coverage-stop-${createHash('sha1').update(tp).digest('hex').slice(0, 12)}`);
  if (d.decision !== 'block') {
    // Coverage is complete (or not claimed): reset the block budget for any later uncovered review.
    if (d.decision === 'allow' && d.reason === 'chain complete') fs.rmSync(counter, { force: true });
    return 0;
  }
  // Cap blocks per transcript so an unsatisfiable gate can never loop a session.
  let n = 0;
  try {
    n = parseInt(fs.readFileSync(counter, 'utf8'), 10) || 0;
  } catch { /* first block */ }
  if (n >= MAX_STOP_BLOCKS) return 0;
  try {
    fs.writeFileSync(counter, String(n + 1));
  } catch { /* best effort */ }
  process.stderr.write(d.message + '\n');
  return 2;
}

/**
 * Amend HEAD's message with the Review-Receipt trailer (BRO-5411) when it is safe:
 * HEAD is not already on origin/main, does not already carry one, and only the message changes (--only keeps any
 * staged files out). BRO-10486: the same amend also saves this session's reviewer spend rows, because the other place
 * that saves them (wrap-up) was reached by only 287 of ~708 landing sessions in December. Spend is a record: any
 * trouble with it puts the file back and leaves the plain receipt. Never throws. -> { stamped, reason, spendRows }
 */
export function stampReceipt({ cwd, evidence, run = execFileSync, env = process.env, fold = null }) {
  if (env.REVIEW_RECEIPT_STAMP === '0') return { stamped: false, reason: 'REVIEW_RECEIPT_STAMP=0 (opt-out)' };
  const g = (args) => String(run('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  try {
    const line = createRequire(import.meta.url)('./review-receipt.js').formatReceipt(evidence);
    if (!line) return { stamped: false, reason: 'no evidence to stamp' };
    const msg = g(['log', '-1', '--format=%B']).trimEnd();
    if (/^Review-Receipt:/m.test(msg)) return { stamped: false, reason: 'HEAD already carries a receipt' };
    try {
      g(['merge-base', '--is-ancestor', 'HEAD', 'origin/main']);
      return { stamped: false, reason: 'HEAD is already on origin/main (commit first, then record)' };
    } catch { /* not on main */ }
    // Never rewrite a commit any remote branch already holds (claude/*, land/*, a shared branch): the next push would
    // be non-fast-forward. Fail closed if git can't answer.
    let remotes = 'unknown';
    try { remotes = g(['branch', '-r', '--contains', 'HEAD']).trim(); } catch { /* keep 'unknown' */ }
    if (remotes) return { stamped: false, reason: `HEAD is already pushed (${remotes.split('\n')[0].trim()}); commit first, then record` };
    const amend = (paths) => g(['commit', '--amend', '--only', '--allow-empty', '--no-verify', '--cleanup=verbatim', '-m', `${msg}\n\n${line}`, ...(paths.length ? ['--', ...paths] : [])]);
    const spend = foldSpend({ g, cwd, fold });
    if (spend.rows) {
      try { amend([`:/${SPEND_LEDGER}`]); return { stamped: true, reason: line, spendRows: spend.rows }; } catch { spend.undo(); }
    }
    amend([]);
    return { stamped: true, reason: line, spendRows: 0 };
  } catch (e) {
    return { stamped: false, reason: `git failed: ${String(e && e.message).split('\n')[0]}` };
  }
}

const SPEND_LEDGER = 'data/audit/llm-session-usage.jsonl';
/** Copy this session's spend rows into the tracked ledger of the checkout being landed. -> { rows, undo }. Never throws. */
function foldSpend({ g, cwd, fold }) {
  const none = { rows: 0, undo() {} };
  let file = '';
  let before = null;
  let after = null;
  const seen = () => { try { after = fs.readFileSync(file); } catch { after = null; } };
  // Put back only our own append: if someone else wrote to the file since, leave it alone.
  const undo = () => { try { if (before && after && fs.readFileSync(file).equals(after)) fs.writeFileSync(file, before); } catch { /* best effort */ } };
  try {
    file = path.join(g(['rev-parse', '--show-toplevel']).trim(), SPEND_LEDGER);
    // Landing rebases without --rebase-merges, which drops a merge commit and anything amended into it.
    if (g(['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(' ').length > 2) return none;
    // Only a tracked, untouched ledger: someone else's uncommitted rows must not ride along.
    g(['ls-files', '--error-unmatch', '--', `:/${SPEND_LEDGER}`]);
    if (g(['status', '--porcelain', '--', `:/${SPEND_LEDGER}`]).trim()) return none;
    before = fs.readFileSync(file);
    const doFold = fold || createRequire(import.meta.url)('./gemini-usage-ledger.js').foldSessionRows;
    const rows = doFold({ to: file });
    seen();
    return { rows, undo };
  } catch { seen(); undo(); return none; }
}

/** Find this session's transcript (cloud keeps them under ~/.claude/projects/*). */
export function findSessionTranscript(sessionId, home = os.homedir()) {
  if (!sessionId) return null;
  const root = path.join(home, '.claude', 'projects');
  let dirs = [];
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return null;
  }
  for (const d of dirs) {
    const p = path.join(root, d, `${sessionId}.jsonl`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function main(argv) {
  if (argv.includes('--stop-hook')) return stopHookMain();
  const arg = (n) => argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
  const record = argv.includes('--record');
  const transcript = arg('transcript') || findSessionTranscript(process.env.CLAUDE_CODE_SESSION_ID);
  if (!transcript || !fs.existsSync(transcript)) {
    process.stderr.write('review-coverage: transcript not found\n');
    return 2;
  }
  // BRO-7872: answers given on this command line count even before this call is written to the transcript.
  const answers = argv.filter((a) => a.startsWith('--answer=')).map((a) => a.slice('--answer='.length)).join('\n');
  const events = walkTranscript(transcript);
  // BRO-7887: the Stop gate's edit matcher (dynamic import: skeptic-review-stop.mjs imports this module).
  let editIndices = null;
  try { editIndices = (await import('./skeptic-review-stop.mjs')).codeEditIndices(events, -1); } catch (e) { process.stderr.write(`review-coverage: ran-before-last-edit advisory not measured (${String(e && e.message).split('\n')[0]})\n`); }
  const cov = evaluateCoverage(events, { lastMessage: answers, editIndices });
  const staleAdvice = ranBeforeLastEditAdvice(cov.ranBeforeLastEdit);
  if (staleAdvice) process.stderr.write(`review-coverage: ${staleAdvice}\n`);
  if (argv.includes('--json')) process.stdout.write(JSON.stringify(cov) + '\n');
  if (record) {
    if (!cov.complete) {
      process.stderr.write(`review-coverage: NOT recording a pass. Missing:\n${cov.missing.map((m) => `  - ${m}`).join('\n')}\n`);
      return 3;
    }
    if (cov.unansweredGaps?.length) {
      // BRO-7872: a session recorded a pass 23s after the skeptic listed 5 gaps, then landed without running any.
      process.stderr.write(`review-coverage: NOT recording a pass. The skeptic reviewer listed ${cov.unansweredGaps.length} gap(s) with no answer:\n${answerInstructions(cov.unansweredGaps)}\nThen run --record again (kill switch: SKEPTIC_GAP_ANSWERS_DISABLE=1).\n`);
      return 3;
    }
    if (cov.advisory?.length) process.stderr.write(`review-coverage: advisory (required from ${SKEPTIC_REQUIRED_FROM}):\n${cov.advisory.map((m) => `  - ${m}`).join('\n')}\n`);
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    // BRO-10270: an unattended session may not be its own approver. Checked before the receipt
    // amends HEAD (message only, so the tree the reviewer read is unchanged).
    let cwdRoot = '';
    try { cwdRoot = String(execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' })).trim(); } catch { /* not a checkout */ }
    const gate = createRequire(import.meta.url)('./reviewer-verdict.js').recordGate({ root: repoRoot, cwdRoot, fromReviewer: argv.includes('--from-reviewer'), evidence: cov.evidence });
    if (!gate.ok) {
      process.stderr.write(`review-coverage: NOT recording a pass: ${gate.reason}\n`);
      return 3;
    }
    cov.evidence = gate.evidence;
    // BRO-7839: stamp the Review-Receipt trailer here, BEFORE the verdict records HEAD (amending after would leave the
    // recorded head off HEAD's ancestry). Before this, `review-receipt.js stamp` was a separate step almost no session
    // ran: 4 of 307 receipt-required landings since 2026-11-12 carried one.
    const st = stampReceipt({ cwd: process.cwd(), evidence: cov.evidence });
    process.stderr.write(`review-coverage: receipt ${st.stamped ? `stamped on HEAD${st.spendRows ? `, with ${st.spendRows} spend row(s)` : ''}` : `not stamped (${st.reason})`}\n`);
    const { recordVerdict } = await import('./review-gate.mjs');
    const r = recordVerdict({ repoRoot, reviewer: cov.skill, result: 'pass', sessionId: process.env.CLAUDE_CODE_SESSION_ID || null, evidence: cov.evidence });
    process.stdout.write(JSON.stringify(r) + '\n');
    return 0;
  }
  if (!argv.includes('--json') && cov.advisory?.length) process.stdout.write(`advisory (required from ${SKEPTIC_REQUIRED_FROM}):\n${cov.advisory.map((m) => `  - ${m}`).join('\n')}\n`);
  if (!argv.includes('--json')) {
    process.stdout.write(cov.complete ? `coverage complete (${cov.skill})\n` : `coverage incomplete:\n${cov.missing.map((m) => `  - ${m}`).join('\n')}\n`);
    if (cov.unansweredGaps?.length) process.stdout.write(`skeptic gaps unanswered:\n${answerInstructions(cov.unansweredGaps)}\n`);
    if (cov.unrunnableGaps?.length) process.stdout.write(`skeptic gaps with no runnable check (not blocking, BRO-8998): ${cov.unrunnableGaps.map((n) => `GAP ${n}`).join(', ')}\n`);
  }
  return cov.complete && !cov.unansweredGaps?.length ? 0 : 3;
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (c) => createRequire(import.meta.url)('./exit-flushed.js').exitFlushed(c),
    (e) => {
      process.stderr.write(`review-coverage: internal error: ${e && e.message}\n`);
      process.exit(process.argv.includes('--record') ? 1 : 0);
    },
  );
}
