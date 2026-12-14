#!/usr/bin/env node
/**
 * thread-stop-input.mjs (BRO-9346): give the Stop chain a project thread's real closing.
 *
 * In a Claude project thread (CLAUDE_CODE_ENTRYPOINT=remote_projects) the owner never sees the assistant's plain text:
 * replies go out through mcp__hearthbot__post_message, a question is a request_decision card and the thread closes with
 * set_thread_resolved. verify-edits.sh and its gates read the closing from the Stop input's last_assistant_message and
 * its last line (SAFE TO ARCHIVE / KEEP OPEN / ACTION NEEDED FROM YOU), so in a thread they saw an empty closing and
 * were switched off (BRO-9168) instead of adapted. This rewrites last_assistant_message to what the thread actually said
 * and did this turn, ending in the verdict line the thread's state implies:
 *   set_thread_resolved(true)  -> SAFE TO ARCHIVE   (the finish chain, review coverage, root cause, retro and skeptic fire)
 *   request_decision           -> ACTION NEEDED FROM YOU, with a "You need to:" line
 *   any other turn (mid-work)  -> no verdict line; verify-edits.sh skips the status-line gates (thread_midwork) and
 *                                 the stall gates judge the posted prose ("I'll keep going" with nothing to wake it)
 * A verdict line the session wrote itself wins. Fails open: any problem prints the input unchanged.
 * Kill switch: THREAD_FULL_STOP_DISABLED=1 (verify-edits.sh skips this and keeps the stall-only chain).
 *
 * Usage: node scripts/lib/thread-stop-input.mjs < stop-input.json > stop-input.json
 */
import { readFileSync } from 'node:fs';
import { isMainModule } from './is-main-module.mjs';

const HB = 'mcp__hearthbot__';
const STATUS_RE = /^[\s*_•-]{0,4}(?:SAFE TO ARCHIVE|SAFE TO EXIT|KEEP OPEN|NOT SAFE TO EXIT|ACTION NEEDED FROM YOU)\b/;

export const VERDICTS = {
  resolved: 'SAFE TO ARCHIVE — thread resolved (set_thread_resolved)',
  decision: 'You need to: answer the decision card in the thread\nACTION NEEDED FROM YOU — decision card in the thread',
};

const userText = (r) => {
  const c = r && r.message && r.message.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c) && c.length && c.every((b) => b && b.type === 'text')) return c.map((b) => b.text).join('\n');
  return null;
};

// What starts a thread turn: a wake (owner message, timer, status) or a relay from the coordinator or another thread.
// Stop hook feedback, system reminders and tool results are user records too, but they continue the same turn.
const TURN_START_RE = /^\s*(?:<wake\b|<coordinator-relay\b|<session-context\b|<relay\b)/;
// Any text block counts: a wake can carry an owner's screenshot next to its text.
export const isTurnStart = (r) => {
  if (!r || r.type !== 'user') return false;
  const c = r.message && r.message.content;
  if (typeof c === 'string') return TURN_START_RE.test(c);
  return Array.isArray(c) && c.some((b) => b && b.type === 'text' && TURN_START_RE.test(b.text || ''));
};

/** The records of the turn now ending: everything after the last wake or relay. */
export function currentTurn(records) {
  let start = 0;
  for (let i = records.length - 1; i >= 0; i--) if (isTurnStart(records[i])) { start = i + 1; break; }
  return records.slice(start);
}

/** The closing text verify-edits.sh should judge for this turn. */
export function threadClosing(turn, lastMsg = '') {
  return threadState(turn, lastMsg).text;
}

/** { text, resolved }: the closing and whether the thread ends this turn resolved. */
export function threadState(turn, lastMsg = '') {
  const parts = [];
  let resolved = null; let decision = false;
  // A call that errored did nothing: a refused card was never shown, a failed resolve left the thread open.
  const failed = new Set();
  for (const r of turn) {
    const c = r && r.type === 'user' && r.message && r.message.content;
    if (Array.isArray(c)) for (const b of c) if (b && b.type === 'tool_result' && b.is_error) failed.add(b.tool_use_id);
  }
  for (const r of turn) {
    if (!r || r.type !== 'assistant' || !Array.isArray(r.message && r.message.content)) continue;
    for (const b of r.message.content) {
      if (b.type === 'text' && b.text && b.text.trim()) parts.push(b.text.trim());
      if (b.type !== 'tool_use' || typeof b.name !== 'string' || !b.name.startsWith(HB) || failed.has(b.id)) continue;
      const tool = b.name.slice(HB.length); const inp = b.input || {};
      if ((tool === 'post_message' || tool === 'edit_message') && typeof inp.text === 'string') { parts.push(inp.text.trim()); }
      if (tool === 'request_decision') {
        decision = true; resolved = null; // the last of resolve/ask is the thread's state
        const opts = (inp.options || []).map((o, n) => `${n + 1}. ${o.label}: ${o.consequence}`).join('\n');
        parts.push(`DECISION CARD: ${inp.question || ''}\n${opts}`.trim());
      }
      if (tool === 'set_thread_resolved') { resolved = inp.resolved !== false; if (resolved) decision = false; }
    }
  }
  if (lastMsg && lastMsg.trim() && !parts.includes(lastMsg.trim())) parts.push(lastMsg.trim());
  const text = parts.join('\n\n');
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length && STATUS_RE.test(lines[lines.length - 1])) return { text, resolved: !!resolved };
  // A turn that neither resolves nor asks is mid-work: no verdict line is made up. verify-edits.sh then skips the
  // status-line gates for it (thread_midwork) and the stall gates read the posted prose as it is, so "I'll keep going"
  // with nothing running to wake the thread is still WAKEPROMISE's to block.
  if (!resolved && !decision) return { text, resolved: false };
  const verdict = resolved ? VERDICTS.resolved : VERDICTS.decision;
  return { text: text ? `${text}\n\n${verdict}` : verdict, resolved: !!resolved };
}

/** True when this turn neither closed the thread nor asked the owner (and wrote no verdict line of its own). */
export function isMidwork(closing) {
  const lines = String(closing || '').split('\n').map((l) => l.trim()).filter(Boolean);
  return !(lines.length && STATUS_RE.test(lines[lines.length - 1]));
}

export function readTranscript(path) {
  const out = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* a torn last line */ }
  }
  return out;
}

export function adaptStopInput(raw) {
  const input = JSON.parse(raw);
  if (!input || !input.transcript_path) return raw;
  const turn = currentTurn(readTranscript(input.transcript_path));
  const { text: closing, resolved } = threadState(turn, input.last_assistant_message || '');
  return JSON.stringify({ ...input, last_assistant_message: closing, thread_closing_adapted: true, thread_midwork: isMidwork(closing), thread_resolved: resolved });
}

if (isMainModule(import.meta.url)) {
  let raw = '';
  try { raw = readFileSync(0, 'utf8'); } catch { process.exit(0); }
  try { process.stdout.write(adaptStopInput(raw)); } catch (e) {
    // Loud fail-open: the chain still runs on the raw input, and the reason shows in the hook log.
    process.stderr.write(`thread-stop-input: could not read the thread closing (${e.message}); Stop gates judged the raw input\n`);
    process.stdout.write(raw);
  }
}
