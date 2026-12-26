#!/usr/bin/env node
// BRO-8468: one worker per card, one owner ask per card. On 2026-11-28 the owner was asked to approve one change
// (BRO-8451) by 3-4 sessions: the BRO-8433 parent started a BRO-8451 worker, a second session was sent to land the
// same change, a third re-landed it as v3, and the parent chat relayed the worker's pending approval as its own ask.
// Four guards, each a pure decision below plus a CLI mode at the bottom:
//   item 8  (--create-session)  create_session refuses a second worker on a card: this session already started one
//           that is not archived or failed, or the card's claim holder is another live session.
//   item 9  (--create-session)  a child session (BUDGET: line in its first prompt) cannot start a session for its own card.
//   items 5 + 7 (--stop-hook)   a closing with DECISION NEEDED is refused when the card already has an open ask made by
//           another session, or the card (named in the block or relayed by a child's REPORT-BACK) is held by another
//           live session: the card's own session asks, nobody relays.
//   BRO-8544 (--before-report, --stop-hook)  a child cannot send a done REPORT-BACK or close SAFE TO ARCHIVE over a peer message
//           that is still queued unread (queue-operation enqueue) or was read and never answered. Kill SESSION_FANOUT_UNREAD_DISABLE=1.
//   item 10 (--after-report, and --stop-hook)  a child that sent a PARTIAL or BLOCKED REPORT-BACK stops: edits, commits,
//           pushes and create_session are refused until a new message arrives.
// Every deny path: fails open on any error, has a block budget per session, kill switch SESSION_FANOUT_DISABLE=1
// (per guard: SESSION_FANOUT_CREATE_DISABLE, SESSION_FANOUT_ASK_DISABLE, SESSION_FANOUT_REPORT_DISABLE).
// A dead holder is passed with a `TAKEOVER: <reason>` line in the create_session prompt (the child then claims with --force).
// Wired in .claude/hooks/block-prompting-remote-tools.sh (create_session, Broadwayscore or no source_url only),
// .claude/hooks/worktree-enforce.sh (after-report, PreToolUse Bash|Edit|Write) and verify-edits.sh [VE:FANOUT] (Stop).
// Not covered: two sessions that post an ask in the same minute (the Stop check runs after the ask comment is written).
// BRO-9640: close-out writes after a PARTIAL/BLOCKED report are exempt (worker-closeout.mjs); tests/unit/worker-closeout-deadlock.test.mjs.
// Tests: tests/unit/session-fanout-guards.test.mjs (includes the 2026-11-28 replay).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { childStates } from './stranded-child-stop.mjs';
import { isMainModule } from './is-main-module.mjs';
import { splitShellCommands, skipWrappers } from './push-command.mjs';

const require = createRequire(import.meta.url);
const { isTerminalStateType } = require('./linear-state-types.js');
// Lazy: claim-holder-guard.js pulls the reclaim/land libs, which a Stop with no DECISION NEEDED never needs (hook-replay scope cap).
function claimHolderDecision(args) {
  return require('./claim-holder-guard.js').claimHolderDecision(args);
}
const { answerState, isQuestion, decisionCards } = require('./decision-restate.js');
const { claimSessionRef, sessionMarkerRefs } = require('./linear-session-reporting.js');
const { isChildSession } = require('./child-session-wait-guard.js');
const { REUSE_ASK_MAX_AGE_MS } = require('./visual-approval.js');
const { gitSubcommand } = require('./git-proc-guard.js');

export const BUDGETS = { create: 3, ask: 2, report: 3, reportStop: 1, unread: 2, unreadStop: 2, closeout: 2 };
export const OPEN_ASK_MAX_AGE_MS = REUSE_ASK_MAX_AGE_MS;
const TAKEOVER_RE = /(^|\n)\s*TAKEOVER:[ \t]*(\S.{9,})/;
const REPORT_RE = /REPORT-BACK\s+(BRO-\d+)\b\s*:?\s*([\s\S]*)/i;
// The status leads the report ("REPORT-BACK BRO-N: BLOCKED ...", "(PARTIAL)", "status: blocked"); a later "no blocked items" is not one.
const STOPPED_RE = /^[\s(*\[_:-]*(?:status\s*[:=-]?\s*)?(PARTIAL|BLOCKED)\b/i;
const ASK_WORDS_RE = /DECISION NEEDED|approv|owner|ACTION NEEDED/i;
const VISUAL_ASK_RE = /^Asked the owner to look at/i;
const MUTATING_GIT = new Set(['push', 'commit', 'apply', 'am', 'cherry-pick', 'merge', 'rebase']);
const MUTATING_BASH_RE = /push-with-retry|merge-worktree-to-main|\bsed\s+(?:-[a-zA-Z]*\s+)*-i|\bperl\s+-[a-zA-Z]*i/;
const HEREDOC_BODY_RE = /<<-?[ \t]*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g;
const tool = (n) => String(n || '').toLowerCase().split('__').pop();

/** The card a create_session prompt hands its worker: only an explicit claim or a `BRO-N:` title (never a mere mention). */
export function targetCard({ prompt = '', title = '' } = {}) {
  const p = String(prompt);
  const m = p.match(/\bclaim\s+--issue[= ](BRO-\d+)/i) || p.match(/\bClaim (BRO-\d+)\b/i) || String(title).match(/^\s*(BRO-\d+)\s*:/i);
  return m ? m[1].toUpperCase() : null;
}

/** Cards this session was started on or claimed: the first prompt's claim, and `linear-session.js claim --issue=` runs. */
export function ownCards(view) {
  const out = new Set();
  const t = targetCard({ prompt: view.firstPrompt });
  if (t) out.add(t);
  for (const e of view.events) {
    if (e.kind === 'tool' && e.ok && e.name === 'bash') {
      // the claim must be run (command start or after ; && || |), never a printf or test input that quotes one
      const cmd = String(e.input.command || '').replace(HEREDOC_BODY_RE, '\n'); // a heredoc body is file content, not a command
      const m = cmd.match(/(?:^|[\n;&|(]\s*)(?:cd\s+\S+\s*&&\s*)?(?:[A-Z_][A-Z0-9_]*=\S*\s+)*node\s+\S*linear-session\.js\s+claim\b[^\n]*?--issue[= ](BRO-\d+)/i);
      if (m) out.add(m[1].toUpperCase());
    }
  }
  return out;
}

/** BRO-9022: the harness error a send_message gets when this session may not reach its owner's other sessions. */
export const UNTRUSTED_DEVICE_RE = /untrusted[_ ]device/i;

/**
 * BRO-9022: a REPORT-BACK comment that really posted on one of `cards` (this session's own cards). Judged by what came back,
 * not by parsing the shell text (pipes, multi-line comments, `|| true`): a linear-brain.js run whose output carries its
 * success line `ISSUE-UPDATED: BRO-N ... commented` (printed only after the comment posts) for an owned card, or a Linear
 * MCP save_comment on an owned card named by its BRO id whose body says REPORT-BACK BRO-N for that same card.
 */
const LINEAR_BRAIN_COMMENTED_RE = /^ISSUE-UPDATED: (BRO-\d+)\b[^\n]*— commented\b/gm;
export function isCardReportBack(e, cards) {
  if (!e || e.kind !== 'tool' || e.ok !== true) return false;
  const mine = (id) => !!id && cards.has(String(id).toUpperCase());
  if (e.name === 'save_comment') {
    const m = String(e.input.body || '').match(/REPORT-BACK\s+(BRO-\d+)/i);
    const target = String(e.input.issueId || e.input.issue || e.input.id || '').toUpperCase();
    return !!m && mine(m[1]) && target === m[1].toUpperCase();
  }
  if (e.name !== 'bash') return false;
  const cmd = String(e.input.command || '');
  if (!/linear-brain\.js\b/.test(cmd) || !/REPORT-BACK/i.test(cmd)) return false;
  return [...String(e.result || '').matchAll(LINEAR_BRAIN_COMMENTED_RE)].some((x) => mine(x[1]));
}

/** The `<cross-session-message ...>...</cross-session-message>` blocks in a ReadNotifications result, in order. */
const CROSS_SESSION_RE = /<cross-session-message\b[^>]*>[\s\S]*?<\/cross-session-message>/g;
export const crossSessionMessages = (text) => String(text || '').match(CROSS_SESSION_RE) || [];
// The sender comes from the envelope's opening tag only, never from a from-session="..." string in the body.
const senderOf = (block) => (String(block).match(/^<cross-session-message\b[^>]*?from-session="([^"]+)"/) || [])[1] || '';
// BRO-8544: one message, one key, whichever channel shows it (queue entry, ReadNotifications result, injected turn).
const bodyKey = (block) => createHash('sha1').update(String(block).replace(/^<cross-session-message\b[^>]*>/, '').replace(/<\/cross-session-message>\s*$/, '').replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16);
const keyOf = (block) => `${senderOf(block).replace(/^[a-z]+_/, '')}|${bodyKey(block)}`;
/** N when a queued-remote-notifications task-notice counts peer messages ("message from another Claude session: N"), else 0. */
export const anonPeerCount = (text) => /<task-type>queued-remote-notifications<\/task-type>/.test(String(text || ''))
  ? Number((String(text).match(/<summary>[^<]*?message from another Claude session:\s*(\d+)/) || [])[1] || 0) : 0;
const parentIdOf = (env = {}) => String(env.CLAUDE_PARENT_SESSION_ID || env.PARENT_SESSION_ID || '');
// session_01ABC and cse_01ABC name the same session; compare the part after the prefix.
const sameSession = (a, b) => !!a && !!b && String(a).replace(/^[a-z]+_/, '') === String(b).replace(/^[a-z]+_/, '');

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n');
  return '';
}

/**
 * Compact view of a Claude Code transcript: events in order.
 *   {kind:'in', idx, text}   a message that arrived (the dispatch prompt, the owner, a peer's send_message); a
 *                             background-task completion notice does not count (it is not a new instruction).
 *   {kind:'tool', idx, name, input, ok, result}
 *   {kind:'say', idx, text}  assistant text
 */
export function transcriptView(transcriptPath) {
  const events = [];
  const uses = new Map();
  let idx = 0;
  for (const raw of fs.readFileSync(transcriptPath, 'utf8').split('\n')) {
    if (!raw.trim()) continue;
    let o; try { o = JSON.parse(raw); } catch { continue; }
    if (o.isSidechain) continue;
    // BRO-8544: a peer message that reaches the session mid-turn is queued and shows in this transcript as a
    // queue-operation enqueue long before the worker calls ReadNotifications (2026-11-30: queued 08:31:56, read 08:37:10).
    // Only cross-session-message envelopes count; other enqueues (typed prompts, task notices) are ignored. These events
    // are kind:'queued', never kind:'in', so the dispatch prompt below is still the first real turn.
    if (o.type === 'queue-operation') {
      // the queue ledger: a 'remove' takes a queued notice out of the queue (oldest first)
      if (o.operation === 'remove') events.push({ kind: 'qremove', idx: idx++, ts: Date.parse(o.timestamp) || 0 });
      if (o.operation === 'enqueue') {
        const text = typeof o.content === 'string' ? o.content : textOf(o.content);
        for (const block of crossSessionMessages(text)) events.push({ kind: 'queued', idx: idx++, from: senderOf(block), key: keyOf(block), ts: Date.parse(o.timestamp) || 0 });
        // BRO-8544 (parent, 2026-11-30): in a real transcript a peer message is NOT enqueued as an envelope. The enqueue is a
        // queued-remote-notifications task-notice whose summary only counts them ("message from another Claude session: N");
        // the envelope (and so the sender) appears later in the ReadNotifications result. Anonymous until read.
        const n = anonPeerCount(text);
        if (n > 0) events.push({ kind: 'queued', anon: true, idx: idx++, from: '', key: '', ts: Date.parse(o.timestamp) || 0 });
      }
      continue;
    }
    // BRO-8563: the harness shows a queued message to the model (at startup or mid-turn) as a top-level `attachment` record of type
    // queued_command, with no `message` key; no ReadNotifications is called (worker session_01RUGH9pohiSLWMjYy3UMvHo, 2026-11-30).
    // Matched on the harness-written record only (tool_result and assistant text live under `message` and never get here). Not gated on
    // commandMode (transcript-scan.mjs gates the owner's prompts; verify-edits.sh accepts a peer envelope in any mode). It is a read:
    // the envelope pairs with its enqueue, and it drains the anonymous queue notice that stood for it. Like the ReadNotifications
    // path, a message stamped after a PARTIAL/BLOCKED report releases the worker (afterReportDecision), even if the parent sent it earlier.
    if (o.type === 'attachment' && o.attachment && o.attachment.type === 'queued_command' && typeof o.attachment.prompt === 'string') {
      // anchored: a typed prompt that merely quotes an envelope is not a peer message
      if (/^\s*<cross-session-message\b/.test(o.attachment.prompt)) {
        for (const block of crossSessionMessages(o.attachment.prompt)) events.push({ kind: 'in', idx: idx++, text: block, via: 'notification', att: true, from: senderOf(block), key: keyOf(block) });
      }
      continue;
    }
    if (!o.message) continue;
    const c = o.message.content;
    if (o.type === 'assistant' && Array.isArray(c)) {
      for (const b of c) {
        if (b && b.type === 'tool_use') { const e = { kind: 'tool', idx: idx++, id: b.id, name: tool(b.name), input: b.input || {}, ok: null, result: '' }; uses.set(b.id, e); events.push(e); }
        else if (b && b.type === 'text' && b.text) events.push({ kind: 'say', idx: idx++, text: b.text });
      }
    } else if (o.type === 'user') {
      const results = Array.isArray(c) ? c.filter((b) => b && b.type === 'tool_result') : [];
      for (const b of results) {
        const e = uses.get(b.tool_use_id); if (!e) continue;
        e.ok = !b.is_error; e.result = typeof b.content === 'string' ? b.content : textOf(b.content);
        // BRO-8527: a send_message that reaches a session mid-turn arrives inside a ReadNotifications result, not as a
        // new user turn. Count each peer's message there as a message that arrived, at the time the result came back
        // (never the tool_use's idx, which can precede the report). Task notifications, GitHub events and scheduled
        // triggers in the same result are not messages. A worker's own subagent reports (agent-message) never count.
        if (e.ok && e.name === 'readnotifications') {
          // ReadNotifications drains the queue and says so: "0 notifications remain queued" means every notice enqueued before
          // this result was delivered, however many envelopes it carried (BRO-8544: one read can deliver several messages).
          const remain = [...e.result.matchAll(/\b(\d+) notifications? remain(?:s)? queued/g)].pop();
          events.push({ kind: 'drain', idx: idx++, remain: remain ? Number(remain[1]) : null });
          for (const block of crossSessionMessages(e.result)) events.push({ kind: 'in', idx: idx++, text: block, via: 'notification', from: senderOf(block), key: keyOf(block) });
        }
      }
      // a queued message the harness injected as a turn (system-reminder wrapped or isMeta, so skipped below) was still read
      const injected = results.length ? [] : crossSessionMessages(textOf(c));
      for (const block of injected) events.push({ kind: 'in', idx: idx++, text: block, via: 'notification', from: senderOf(block), key: keyOf(block) });
      if (results.length || o.isMeta) continue;
      const text = textOf(c);
      if (injected.length) continue; // an envelope turn is a peer message (the sender check above applies), not the owner or the parent speaking
      if (!text.trim() || /^\s*<(?:local-)?command-/.test(text) || /^\s*<(?:task-notification|system-reminder)>/.test(text) || /^\s*(?:Stop|PreToolUse|PostToolUse)[\w:]* hook (?:feedback|error)/i.test(text)) continue;
      events.push({ kind: 'in', idx: idx++, text });
    }
  }
  const first = events.find((e) => e.kind === 'in' && e.via !== 'notification'); // the dispatch prompt is a real turn
  return { events, firstPrompt: first ? first.text : '' };
}

export const isChild = (view, env = {}) => isChildSession({ firstPrompt: view.firstPrompt, env });

/** Latest REPORT-BACK this session sent its parent: {idx, card, status:'stopped'|'other'} or null. */
export function latestReport(view) {
  let hit = null;
  for (const e of view.events) {
    if (e.kind !== 'tool' || e.name !== 'send_message' || e.ok === false) continue;
    const m = String(e.input.message || '').match(REPORT_RE);
    if (!m) continue;
    hit = { idx: e.idx, card: m[1].toUpperCase(), status: STOPPED_RE.test(m[2]) ? 'stopped' : 'other' };
  }
  return hit;
}

/** Executed substitutions, including inside double quotes; single quotes and escaped dollars stay literal. */
function substitutionScripts(source) {
  const scripts = [];
  function scan(start, closing = '') {
    let quote = '';
    let parens = 0;
    for (let i = start; i < source.length; i++) {
      const c = source[i];
      if (c === '\\' && quote !== "'") { i++; continue; }
      if (quote === "'") { if (c === "'") quote = ''; continue; }
      if (!quote && c === "'") { quote = "'"; continue; }
      if (c === '"') { quote = quote ? '' : '"'; continue; }
      if (!quote && c === '#' && (i === start || /\s/.test(source[i - 1]))) {
        while (i < source.length && source[i] !== '\n') i++;
        continue;
      }
      if (!quote && c === closing && parens === 0) return i;
      if ((c === '$' && source[i + 1] === '(') || c === '`') {
        const begin = i + (c === '$' ? 2 : 1);
        const end = scan(begin, c === '$' ? ')' : '`');
        scripts.push(source.slice(begin, end));
        i = end;
        continue;
      }
      if (!quote && c === '(') parens++;
      if (!quote && c === ')') parens--;
    }
    return source.length;
  }
  scan(0);
  return scripts;
}

function mutatingBash(command, depth = 0) {
  if (MUTATING_BASH_RE.test(command)) return true;
  if (depth < 6 && substitutionScripts(command).some((script) => mutatingBash(script, depth + 1))) return true;
  return splitShellCommands(command).some(({ words }) => {
    let i = 0;
    while (/^(?:then|do|else|elif|if|while|until|\{|!)$/.test(words[i] || '')) i++;
    i += skipWrappers(words.slice(i));
    const executable = path.basename(words[i] || '');
    if (executable === 'git') return MUTATING_GIT.has(gitSubcommand(words.slice(i + 1)));
    if (depth >= 6) return false;
    if (executable === 'eval') return mutatingBash(words.slice(i + 1).filter((w, n) => n !== 0 || w !== '--').join(' '), depth + 1);
    // Match shell -c operands, never a script filename or a noexec (-n) invocation.
    if (/^(?:bash|sh|zsh|dash|ksh)$/.test(executable)) {
      let script = false;
      for (i++; i < words.length; i++) {
        const w = words[i];
        if (w === '--') { i++; break; }
        if (!/^[-+][A-Za-z]+$/.test(w) && !/^--[a-z-]+$/.test(w)) break;
        if (/^-[A-Za-z]*n/.test(w)) return false;
        if (/^-[A-Za-z]*c/.test(w)) script = true;
        if (/^[-+][A-Za-z]*[oO]$/.test(w)) i++;
      }
      return script && mutatingBash(words[i] || '', depth + 1);
    }
    return false;
  });
}

const isMutating = (name, input) => ['edit', 'write', 'multiedit', 'notebookedit', 'create_session'].includes(name)
  || (name === 'bash' && mutatingBash(String((input || {}).command || '')));

/** BRO-9640. The text a worker reads when it is stopped after a report: exact next steps, no "a hook blocks this session". Lives here (not in worker-closeout.mjs) so this file adds no load-time import to the replayed hook scope. */
export function afterReportMessage({ card, work, pending, owed }) {
  return `You already reported ${card} as PARTIAL/BLOCKED to your parent, so this session does no more of the work itself (${work.join(', ')}). `
    + (owed
      ? `One thing is still yours to finish: the close-out. Run \`node scripts/lib/session-retro.js --check --record\` (add \`--no-action="<why>"\` if it asks for fix links), record the cost row with \`node scripts/record-claude-session-cost.js\`, commit only data/audit/session-retro.jsonl and data/audit/claude-session-cost.jsonl, push \`HEAD:refs/heads/land/<name>\` and wait for the Land run. Those commands are allowed now. `
      : '')
    + 'Then finish with: SAFE TO ARCHIVE — reported PARTIAL to the parent; what is left is on the card (name the card and what remains). '
    + 'Do not end with KEEP OPEN on your parent, a card or a date: nothing would wake you, so that ending is refused. '
    + (pending ? '' : 'This Stop check resumes you once to correct the closing; it does not authorize more work. ');
}

/**
 * Item 10. pending = the tool call about to run (PreToolUse) or null (Stop: look for work already done).
 * BRO-9640: a close-out write (retro row, cost row, a land push carrying only those ledgers) is not "work": `closeout(e)` says so
 * for a tool call (PreToolUse passes the full decision with repo facts, Stop the command shape), `owed` says a close-out is still
 * pending so the message can name it.
 */
export function afterReportDecision({ view, env = {}, pending = null, closeout = null, owed = false }) {
  if (!isChild(view, env)) return { decision: 'allow', reason: 'not a child session' };
  const r = latestReport(view);
  if (!r || r.status !== 'stopped') return { decision: 'allow', reason: 'no PARTIAL/BLOCKED report' };
  // Owner decision 2026-11-30 (BRO-8527, option A): a reply that reaches the worker mid-turn (inside a ReadNotifications
  // result) releases it too, but only from the parent when the parent's id is known. Without the id any send_message
  // counts: only the session that created a worker normally holds its id. A real new turn always counts.
  const parent = parentIdOf(env);
  const releases = (e) => e.kind === 'in' && e.idx > r.idx && (e.via !== 'notification' || !parent || sameSession(e.from, parent));
  if (view.events.some(releases)) return { decision: 'allow', reason: 'a new message arrived after the report' };
  const after = pending ? [pending] : view.events.filter((e) => e.kind === 'tool' && e.idx > r.idx && e.ok !== false);
  const work = after.filter((e) => !(closeout && closeout(e)) && isMutating(e.name, e.input));
  if (!work.length) return { decision: 'allow', reason: 'nothing mutating after the report' };
  return {
    decision: 'block',
    message: afterReportMessage({ card: r.card, work: work.map((e) => e.name), pending: !!pending, owed }),
  };
}

// lazy: worker-closeout.mjs (pure decisions) and -io.mjs (the transcript read, which pulls retro-coverage-stop.mjs and its import tree, which no hook should load at start-up
const closeoutOwed = async (...a) => (await import('./worker-closeout-io.mjs')).closeoutOwed(...a);
const closeoutLib = () => import('./worker-closeout.mjs');
const isBash = (e) => e && e.name === 'bash';
/** The after-report exemption for a PreToolUse call (full decision, with repo facts) or the Stop look-back (shape only). */
async function closeoutExemption({ view, input, env, stopLookBack }) {
  if (env.WORKER_CLOSEOUT_DISABLE === '1') return { closeout: null, owed: false };
  const r = latestReport(view);
  if (!r || r.status !== 'stopped') return { closeout: null, owed: false };
  const o = await closeoutOwed(input.transcript_path, env);
  const { closeoutShape, closeoutWriteDecision, gitFacts } = await closeoutLib();
  if (stopLookBack) return { closeout: (e) => isBash(e) && closeoutShape(String((e.input || {}).command || '')).ok, owed: o.owed };
  let facts = null; // git (and its fetch) only for a close-out commit or push, never for the edits and other calls that stay blocked
  const cwd = input.cwd || process.cwd();
  return {
    owed: o.owed,
    closeout: (e) => {
      if (!o.owed || !isBash(e)) return false;
      const command = String((e.input || {}).command || '');
      const shape = closeoutShape(command);
      if (!shape.ok) return false;
      if (shape.commits || shape.pushes) facts = facts || gitFacts(cwd);
      return closeoutWriteDecision({ command, owed: o.owed, ...(facts || {}) }).allow;
    },
  };
}

/**
 * BRO-8544. A child must not report done or close SAFE TO ARCHIVE over a peer message it has not dealt with.
 *   unread:      the message is queued (enqueue seen) and no ReadNotifications result / injected turn carries it.
 *   unanswered:  it was read but the worker sent nothing (send_message) after reading it. Only checked at the stop.
 * Only the parent counts when its id is known (sameSession), otherwise any sender. mode 'report' = the pending call IS
 * the REPORT-BACK, so only unread matters; mode 'stop' = the closing says SAFE TO ARCHIVE.
 * nowMs/graceMs: a queue entry younger than graceMs may be mid-flight, so a PreToolUse does not block on it.
 */
export function unhandledPeerDecision({ view, env = {}, mode = 'stop', nowMs = Date.now(), graceMs = 20000 }) {
  if (!isChild(view, env)) return { decision: 'allow', reason: 'not a child session' };
  const parent = parentIdOf(env);
  const rel = (e) => !parent || sameSession(e.from, parent);
  // one entry per message occurrence: the nth enqueue of a body pairs with the nth read of it (a repeated correction is a new message)
  const lists = new Map(); // key -> {from, q: [{idx, ts}], r: [idx]}
  for (const e of view.events) {
    if (!e.key || !rel(e)) continue;
    if (e.kind !== 'queued' && !(e.kind === 'in' && e.via === 'notification')) continue;
    const l = lists.get(e.key) || lists.set(e.key, { from: e.from, q: [], r: [], last: null }).get(e.key);
    if (e.kind === 'queued') { l.q.push({ idx: e.idx, ts: e.ts }); continue; }
    // BRO-8563: one message can show twice (the queued_command attachment, then an injected turn or a ReadNotifications result).
    // A second read of the same body with no enqueue of any kind since the first is that same message; a new enqueue between them
    // makes it a new one (a repeated correction).
    const prev = l.last;
    if (prev && (e.att || prev.att) && !view.events.some((x) => x.kind === 'queued' && x.idx > prev.idx && x.idx < e.idx)) continue;
    l.r.push(e.idx);
    l.last = { idx: e.idx, att: !!e.att };
  }
  const seen = [];
  // anonymous queue notices (sender unknown until read). Replay the queue ledger in order: an enqueue adds a notice, a 'remove'
  // takes the oldest out, and a ReadNotifications result reporting "0 notifications remain queued" drains all of them.
  const anon = [];
  const pendEnv = new Map(); // key -> envelope enqueues not yet shown to the model
  for (const e of view.events) {
    // BRO-8563: a queued_command attachment drains the anon notice that stood for it, but only when its own enqueue was anon
    if (e.kind === 'queued' && e.key) pendEnv.set(e.key, (pendEnv.get(e.key) || 0) + 1);
    else if (e.kind === 'in' && e.att) { if (pendEnv.get(e.key) > 0) pendEnv.set(e.key, pendEnv.get(e.key) - 1); else if (rel(e)) anon.shift(); }
    if (e.kind === 'queued' && e.anon) anon.push(e.ts);
    else if (e.kind === 'qremove') anon.shift();
    else if (e.kind === 'drain' && e.remain === 0) anon.length = 0;
  }
  if (anon.length) seen.push({ from: '', ts: anon[0], readIdx: null });
  for (const l of lists.values()) {
    const n = Math.max(l.q.length, l.r.length);
    for (let i = 0; i < n; i++) seen.push({ from: l.from, ts: l.q[i] ? l.q[i].ts : 0, readIdx: l.r[i] === undefined ? null : l.r[i] });
  }
  const toPeer = (e, m) => !e.input.session_id || sameSession(e.input.session_id, m.from) || (e.input.session_id === '@parent' && (!parent || sameSession(m.from, parent)));
  // BRO-9022: when the harness refuses every send_message to the parent (elevated_session_untrusted_device), the parent's own
  // fallback is a REPORT-BACK comment on the card. A refused send to that peer after the read, then (after the refusal) a
  // successful REPORT-BACK comment on one of this session's own cards, counts as the answer.
  const cards = ownCards(view);
  const refusalIdx = (m, idx) => {
    const r = view.events.find((e) => e.kind === 'tool' && e.name === 'send_message' && e.ok === false && e.idx > idx
      && e.input.session_id && toPeer(e, m) && UNTRUSTED_DEVICE_RE.test(String(e.result || '')));
    return r ? r.idx : null;
  };
  const repliedAfter = (m, idx) => {
    if (view.events.some((e) => e.kind === 'tool' && e.name === 'send_message' && e.ok !== false && e.idx > idx && toPeer(e, m))) return true;
    const r = refusalIdx(m, idx);
    return r !== null && view.events.some((e) => e.idx > r && isCardReportBack(e, cards));
  };
  for (const m of seen) {
    if (m.readIdx === null) {
      if (mode === 'report' && m.ts && nowMs - m.ts < graceMs) continue; // mid-flight only matters before a send; a stop is the end of the turn
      return { decision: 'block', kind: 'unread', message: `BLOCKED (BRO-8544): ${m.from || 'a peer session'} sent you a message${m.ts ? ` at ${new Date(m.ts).toISOString()}` : ''} that is still queued and unread. `
        + 'Do not report done or close SAFE TO ARCHIVE over it. Call ReadNotifications now, act on what it says, reply with send_message, then report.' };
    }
    if (mode === 'stop' && !repliedAfter(m, m.readIdx)) {
      return { decision: 'block', kind: 'unanswered', message: `BLOCKED (BRO-8544): you read a message from ${m.from || 'a peer session'} and have not answered it. `
        + 'Closing SAFE TO ARCHIVE would leave it unactioned. Do what it asks (or say with send_message why not), send the reply to that session, then close.' };
    }
  }
  return { decision: 'allow', reason: 'no unhandled peer message' };
}

/** Items 8 and 9. issue: the target card with comments (null when unreadable, which never denies). */
export function createSessionDecision({ view, env = {}, toolInput = {}, issue = null, selfRef = '', nowMs = Date.now() }) {
  const target = targetCard(toolInput);
  if (!target) return { decision: 'allow', reason: 'no explicit target card' };
  if (isChild(view, env) && ownCards(view).has(target)) {
    return { decision: 'block', target, message: `Blocked (BRO-8468 item 9): this is a worker session on ${target}, and a worker never starts another session for its own card (2026-11-28: one approval reached the owner from 4 sessions). Send REPORT-BACK ${target}: BLOCKED <what is missing> to @parent with send_message and stop.` };
  }
  const takeover = (String(toolInput.prompt || '').match(TAKEOVER_RE) || [])[2];
  if (takeover) return { decision: 'allow', target, reason: `TAKEOVER: ${takeover.trim()}` };
  const kids = view.kids || new Map();
  for (const [id, k] of kids) {
    if (k.archived || /FAILED/i.test(String(k.lastBucket || ''))) continue;
    if (targetCard({ prompt: k.prompt, title: k.title }) === target) {
      return { decision: 'block', target, message: `Blocked (BRO-8468 item 8): this session already started ${id} for ${target} and it is not archived or failed. One worker per card: send that session a message with send_message (it keeps its context) instead of starting another. If it is dead, archive_session it first, or put a \`TAKEOVER: <why it is dead>\` line in the prompt.` };
    }
  }
  if (issue && !cardClosed(issue)) {
    const d = claimHolderDecision({ issue, selfRef, nowMs });
    if (d.action === 'refuse') {
      return { decision: 'block', target, message: `Blocked (BRO-8468 item 8): ${target} is held by ${d.holder} (claimed ${d.claimedAt}), which is still active, so a new worker would double-work it and ask the owner again. Message that session or wait for its report. Only if you know it is dead: add a \`TAKEOVER: <why it is dead>\` line to the prompt (the worker then claims with --force).` };
    }
  }
  return { decision: 'allow', target, reason: 'no other worker on the card' };
}

/** Did THIS session ask on the card (ran the ask itself, not a reuse)? */
function askedHere(view, card) {
  return view.events.some((e) => e.kind === 'tool' && e.ok && JSON.stringify(e.input).includes(card) && (
    (/visual-approval\.js\s+request\b/.test(String(e.input.command || '')) && !/sent no new ask|already waiting on the owner/i.test(e.result))
    || /DECISION NEEDED/.test(JSON.stringify(e.input))));
}

/** Cards a child relayed into this turn with ask language (the messages that arrived since this session last spoke). */
function relayedAsks(view) {
  const out = new Map();
  for (let i = view.events.length - 1; i >= 0; i--) {
    const e = view.events[i];
    if (e.kind === 'say') { if (out.size || view.events.slice(i + 1).some((x) => x.kind === 'in' && x.via !== 'notification')) break; continue; }
    if (e.kind !== 'in') continue;
    for (const m of e.text.matchAll(/REPORT-BACK\s+(BRO-\d+)\b([^\n]*(?:\n(?!REPORT-BACK)[^\n]*){0,6})/g)) {
      if (ASK_WORDS_RE.test(m[2])) {
        const id = m[1].toUpperCase();
        out.set(id, `${out.get(id) || ''} ${m[2]}`);
      }
    }
  }
  return out;
}
export function relayedAskCards(view) { return new Set(relayedAsks(view).keys()); }

/** A Done/Canceled/Duplicate card has no live holder and no open ask (2026-11-29 dry run: BRO-8451, Done, still read as held + asked). */
export const cardClosed = (issue) => isTerminalStateType(String((issue && issue.state && issue.state.type) || '').toLowerCase());
// Any owner-decision record (Void included, which decision-restate's ANSWER_RES skips) or a removed hold closes the ask.
const ASK_CLOSED_RE = /^\*\*Owner decision\*\*|held branch and screenshots were removed|Visual approval cleaned/i;

/** The newest unanswered ask on a card made by another session, or null. */
export function foreignOpenAsk({ issue, view, selfRef, nowMs = Date.now() }) {
  if (cardClosed(issue)) return null;
  const comments = (issue.comments && (issue.comments.nodes || issue.comments)) || [];
  const asks = comments.filter((c) => c && (isQuestion(c) || VISUAL_ASK_RE.test(String(c.body || '').trim())))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const ask = asks[0];
  if (!ask) return null;
  const at = Date.parse(ask.createdAt);
  if (!Number.isFinite(at) || nowMs - at > OPEN_ASK_MAX_AGE_MS) return null;
  if (answerState(comments, { askedAt: at }).answered) return null;
  if (comments.some((c) => c && Date.parse(c.createdAt) > at && ASK_CLOSED_RE.test(String(c.body || '').trim()))) return null;
  if (selfRef && sessionMarkerRefs(ask.body).includes(selfRef)) return null;
  if (askedHere(view, issue.identifier)) return null;
  return { at: ask.createdAt };
}

// Compare substantive topic words, not generic approval language common to unrelated asks.
const TOPIC_STOP = new Set('decision needed approve approval approved owner asked asking waiting held shown here their this that with from have your about card child report back default yes'.split(' '));
function topicWords(text) {
  return new Set((text.toLowerCase().match(/[a-z]{4,}/g) || []).filter((w) => !TOPIC_STOP.has(w)));
}

/** Cards named by decisions, plus relays relevant to an unnamed decision. */
export function askCandidates(view, closing) {
  const named = decisionCards(closing);
  const out = new Set(named);
  const relays = relayedAsks(view);
  const blocks = [];
  let block = null;
  let blanks = 0;
  for (const line of String(closing).split('\n')) {
    if (/^[\s>*_-]*DECISION NEEDED:/.test(line)) { block = []; blocks.push(block); blanks = 0; }
    if (!block) continue;
    if (!line.trim()) { if (++blanks >= 2) { block = null; continue; } } else blanks = 0;
    block.push(line);
    if (/^[\s>*_-]*Default:/.test(line)) block = null;
  }
  const unnamed = blocks.map((lines) => lines.join('\n')).filter((text) => !decisionCards(text).length);
  for (const [id, relay] of relays) {
    const words = topicWords(relay);
    const related = unnamed.some((block) => [...topicWords(block)].some((word) => words.has(word)));
    const waitingLine = String(closing).split('\n').some((line) => line.includes(id) && /waiting on (?:its|the) card/i.test(line));
    // Preserve the historical unnamed approval replay when the relay has no topic in common.
    if (related || (!named.length && unnamed.length === 1 && relays.size === 1 && /\bapprov/i.test(unnamed[0]) && !waitingLine)) out.add(id);
  }
  if (!named.length) { const t = targetCard({ prompt: view.firstPrompt }); if (t) out.add(t); }
  return out;
}

/** Items 5 and 7. cards: Map id -> issue (missing = unreadable, never blocks). */
export function ownerAskDecision({ view, closing = '', cards = new Map(), selfRef = '', nowMs = Date.now() }) {
  if (!/DECISION NEEDED:/.test(closing)) return { decision: 'allow', reason: 'no DECISION NEEDED' };
  const mine = ownCards(view);
  const relayed = relayedAskCards(view);
  const problems = [];
  for (const id of askCandidates(view, closing)) {
    const issue = cards.get(id);
    if (!issue) continue;
    const ask = foreignOpenAsk({ issue, view, selfRef, nowMs });
    if (ask) { problems.push(`${id}: the owner was already asked on the card at ${ask.at} by another session, and has not answered yet (item 5).`); continue; }
    if (mine.has(id) || cardClosed(issue)) continue;
    const d = claimHolderDecision({ issue: { ...issue, comments: issue.comments }, selfRef, nowMs });
    if (d.action === 'refuse') problems.push(`${id}: held by ${d.holder}, so that session is the one that asks the owner; ${relayed.has(id) ? 'a child relay is not a new ask' : 'this session does not ask for it'} (item 7).`);
  }
  if (!problems.length) return { decision: 'allow', reason: 'no foreign ask or holder' };
  return {
    decision: 'block', problems,
    message: ['BLOCKED (BRO-8468): this closing asks the owner something another session already asked or owns (2026-11-28: one approval was asked in 4 sessions).',
      ...problems.map((p) => `- ${p}`),
      'Drop that DECISION NEEDED from the message. If the owner needs to know, one plain line: "Your answer on <topic> is waiting on its card." Act on any answer already given.'].join('\n'),
  };
}

// ---------- I/O ----------
const CARD_QUERY = 'query($id: String!) { issue(id: $id) { identifier title description state { type } comments(first: 250, orderBy: createdAt) { nodes { body createdAt } } } }';
async function fetchCards(ids, env) {
  const out = new Map();
  if (env.SESSION_FANOUT_CARD_FIXTURE) { // tests only: JSON map id -> issue
    const fx = JSON.parse(fs.readFileSync(env.SESSION_FANOUT_CARD_FIXTURE, 'utf8'));
    for (const id of ids) if (fx[id]) out.set(id, fx[id]);
    return out;
  }
  const { graphql } = require('./linear-client.js');
  await Promise.all([...ids].slice(0, 6).map(async (id) => {
    try { const d = await graphql(CARD_QUERY, { id }, { timeoutMs: 6000, maxAttempts: 1, onRetry: () => {} }); if (d && d.issue) out.set(id, d.issue); } catch { /* unreadable: never blocks */ }
  }));
  return out;
}

function spendBudget(kind, input, env) {
  const id = createHash('sha1').update(`${input.transcript_path}\u0000${input.session_id || ''}`).digest('hex').slice(0, 12);
  const file = path.join(env.SESSION_FANOUT_STATE_DIR || os.tmpdir(), `session-fanout-${kind}-${id}`);
  let n = 0; try { n = parseInt(fs.readFileSync(file, 'utf8'), 10) || 0; } catch { /* first */ }
  if (n >= BUDGETS[kind]) return false;
  try { fs.writeFileSync(file, String(n + 1)); } catch { return false; } // cannot persist the cap: fail open
  return true;
}

const deny = (r) => JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: r } });

/** Returns {code, stdout?, stderr?}. Never throws. */
export async function run(mode, input, env = process.env) {
  if (env.SESSION_FANOUT_DISABLE === '1' || !input || !input.transcript_path) return { code: 0 };
  const view = transcriptView(input.transcript_path);
  const selfRef = claimSessionRef(env);
  if (mode === '--create-session') {
    if (env.SESSION_FANOUT_CREATE_DISABLE === '1' || !/__create_session$/.test(String(input.tool_name || ''))) return { code: 0 };
    const ti = input.tool_input || {};
    if (env.SESSION_FANOUT_REPORT_DISABLE !== '1') { // item 10 also stops a reported worker from starting sessions
      const r = afterReportDecision({ view, env, pending: { kind: 'tool', idx: Infinity, name: 'create_session', input: ti } });
      if (r.decision === 'block' && spendBudget('report', input, env)) return { code: 0, stdout: deny(r.message) };
    }
    view.kids = childStates(input.transcript_path);
    let d = createSessionDecision({ view, env, toolInput: ti, selfRef });
    if (d.decision === 'allow' && d.target && !/TAKEOVER/.test(d.reason || '')) {
      const cards = await fetchCards([d.target], env);
      d = createSessionDecision({ view, env, toolInput: ti, issue: cards.get(d.target) || null, selfRef });
    }
    if (d.decision !== 'block' || !spendBudget('create', input, env)) return { code: 0 };
    return { code: 0, stdout: deny(d.message) };
  }
  if (mode === '--after-report') {
    if (env.SESSION_FANOUT_REPORT_DISABLE === '1') return { code: 0 };
    const pending = { kind: 'tool', idx: Infinity, name: tool(input.tool_name), input: input.tool_input || {} };
    const d = afterReportDecision({ view, env, pending, ...(await closeoutExemption({ view, input, env })) });
    if (d.decision !== 'block' || !spendBudget('report', input, env)) return { code: 0 };
    return { code: 0, stdout: deny(d.message) };
  }
  if (mode === '--before-report') { // BRO-8544: PreToolUse on send_message. A REPORT-BACK that says done is refused while a peer message is unread.
    if (env.CLAUDE_CODE_REMOTE !== 'true' || !/send_message$/.test(String(input.tool_name || ''))) return { code: 0 };
    const m = String((input.tool_input || {}).message || '').match(REPORT_RE);
    if (!m) return { code: 0 };
    let advice = null; // BRO-9640: advisory only (CLOSEOUT_BEFORE_REPORT_MODE=block denies); it must not skip the unread-message guard below
    if (env.WORKER_CLOSEOUT_DISABLE !== '1' && STOPPED_RE.test(m[2])) {
      const o = await closeoutOwed(input.transcript_path, env);
      const b = (await closeoutLib()).beforeReportDecision({ owed: o.owed, message: o.message, mode: env.CLOSEOUT_BEFORE_REPORT_MODE || 'advisory' });
      if (b.decision === 'block' && spendBudget('closeout', input, env)) return { code: 0, stdout: deny(b.message) };
      if (b.decision === 'advise') advice = b.message;
    }
    const adviceOut = () => (advice ? { code: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: advice } }) } : { code: 0 });
    if (STOPPED_RE.test(m[2])) return adviceOut();
    if (env.SESSION_FANOUT_UNREAD_DISABLE === '1') return { code: 0 };
    const u = unhandledPeerDecision({ view, env, mode: 'report' });
    if (u.decision !== 'block' || !spendBudget('unread', input, env)) return { code: 0 };
    return { code: 0, stdout: deny(u.message) };
  }
  if (mode === '--stop-hook') {
    if (env.CLAUDE_CODE_REMOTE !== 'true') return { code: 0 };
    const closing = String(input.last_assistant_message || '');
    if (env.SESSION_FANOUT_REPORT_DISABLE !== '1') {
      const r = afterReportDecision({ view, env, ...(await closeoutExemption({ view, input, env, stopLookBack: true })) });
      if (r.decision === 'block' && spendBudget('reportStop', input, env)) return { code: 2, stderr: r.message };
    }
    if (env.SESSION_FANOUT_UNREAD_DISABLE !== '1' && /SAFE TO ARCHIVE/.test(closing)) { // BRO-8544
      const u = unhandledPeerDecision({ view, env, mode: 'stop' });
      if (u.decision === 'block' && spendBudget('unreadStop', input, env)) return { code: 2, stderr: u.message };
    }
    if (env.SESSION_FANOUT_ASK_DISABLE === '1' || !/DECISION NEEDED:/.test(closing)) return { code: 0 };
    const ids = askCandidates(view, closing);
    if (!ids.size) return { code: 0 };
    const d = ownerAskDecision({ view, closing, cards: await fetchCards(ids, env), selfRef });
    if (d.decision !== 'block' || !spendBudget('ask', input, env)) return { code: 0 };
    return { code: 2, stderr: d.message };
  }
  return { code: 0 };
}

if (isMainModule(import.meta.url)) {
  const mode = process.argv[2] || '';
  const timer = setTimeout(() => process.exit(0), 14000); // deadline: fail open
  let input = null;
  try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { /* fail open */ }
  run(mode, input).then((r) => {
    if (r.stdout) process.stdout.write(r.stdout + '\n');
    if (r.stderr) process.stderr.write(r.stderr + '\n');
    clearTimeout(timer); process.exitCode = r.code;
  }, (e) => { process.stderr.write(`session-fanout-guards: internal error (failing open): ${e && e.message}\n`); clearTimeout(timer); process.exitCode = 0; });
}
