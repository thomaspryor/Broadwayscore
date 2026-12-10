#!/usr/bin/env node
// BRO-8083 (port of BRO-8079 requirement 2 to cloud): a SAFE TO ARCHIVE closing must not leave a started session
// (mcp__claude-code-remote__create_session) stranded. A child that fails, blocks or goes idle without finishing sends
// no event to the parent, so waiting for an event never wakes anyone. This gate reads the transcript instead: for
// each child it takes the latest status_bucket the parent saw (get_session / list_events results) and refuses the
// closing when the child was never checked since it was created, or its last bucket is FAILED, BLOCKED or IDLE.
// WORKING passes (owner 2026-10-22: a child that is working owns its work). COMPLETED passes only once the parent
// has read the child's final message (BRO-9145: a worker ended "about 30 cards ... were not examined", its send to the
// parent was refused, and the parent archived it unread): a list_events on the child with kinds ["result"] that
// returned events, or a REPORT-BACK peer message from it. archive_session on the child passes, except a COMPLETED
// child nobody read. The read must come after the parent saw the child finish. Kill this part alone:
// STRANDED_CHILD_FINAL_READ_DISABLE=1. Cloud only, fails open, two blocks per session, kill STRANDED_CHILD_STOP_DISABLE=1.
// Wired in .claude/hooks/verify-edits.sh as [VE:STRANDEDKID]; pinned by scripts/tests/cloud-hook-replay.test.mjs.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMainModule } from './is-main-module.mjs';

export const BLOCK_BUDGET = 2;
const SAFE_RE = /^\W*SAFE TO (?:ARCHIVE|EXIT)\b/i;
const BAD_BUCKET_RE = /(FAILED|BLOCKED|IDLE)/i;
const SID_RE = /\b(?:session|cse)_[0-9A-Za-z]{10,}/;
const PEER_ENVELOPE_RE = /<(cross-session-message|agent-message)\b[^>]*?\bfrom(?:-session)?="([^"]*)"[^>]*>/g;
export const READ_FINAL_HINT = 'read its final message (list_events on it with kinds ["result"]; if that page is empty, kinds ["assistant"]) and act on anything it says it did not do or could not finish';

const DONE_BUCKET_RE = /COMPLETED|REVIEW_READY/i; // child-idle-watch.js DONE buckets: a finished turn whose report must be read

/** Real tool results arrive wrapped (<other-session nonce=... untrusted="true"> preamble ... </other-session ...>), so
 *  JSON.parse(text) alone throws and no read was ever credited (BRO-9145 follow-up). Parse the outermost {...} instead. */
export function parseToolJson(text) {
  const t = String(text || '');
  try { return JSON.parse(t); } catch { /* wrapped */ }
  // Saved event pages can hold raw control characters (hook-replay.mjs): escape them, then retry.
  const esc = t.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  if (esc !== t) { const r = parseToolJson(esc); if (r) return r; }
  // A wrapped result: try each object start (pretty-printed or compact) up to the last '}', first parse wins.
  const b = t.lastIndexOf('}');
  const re = /\{\s*"/g; let m; let tries = 0;
  while ((m = re.exec(t)) && m.index < b && tries++ < 500) {
    try { return JSON.parse(t.slice(m.index, b + 1)); } catch { /* next start */ }
  }
  return null;
}
// Mirrors child-idle-watch.js decide(): a recoverable error, or activity more than 3 min past the error, is stale.
function initErrorIsCurrent(c) {
  const e = c && c.external_metadata && c.external_metadata.last_init_error;
  if (!e) return false;
  if (typeof e !== 'object') return true; // a bare message: nothing says it is stale
  if (/^\s*true\s*$/i.test(String(e.recoverable))) return false;
  const at = Date.parse(e.at || c.created_at || ''); const up = Date.parse(c.updated_at || '');
  return !(Number.isFinite(at) && Number.isFinite(up) && up - at > 3 * 60000);
}
const hasText = (ev) => { // an assistant event whose message holds a text block: the child's own words, not a subagent's
  const inner = ev && (ev.internal_anthropic_catchall || ev);
  if (!inner || inner.agent_id || inner.isSidechain || inner.parent_tool_use_id) return false;
  const m = inner.message;
  return !!(m && Array.isArray(m.content) && m.content.some((x) => x && x.type !== 'tool_use' && typeof x.text === 'string' && x.text.trim()));
};

/** true when a list_events output holds the child's final message: a top-level result event, or (BRO-9145 follow-up:
 *  the kinds ["result"] page can come back empty with has_more) an assistant text event from a read filtered to
 *  kinds ["assistant"]. An unfiltered read counts only through a result event. */
export function holdsResultEvent(text, input = []) {
  const inp = Array.isArray(input) ? { kinds: input } : (input || {});
  const kinds = Array.isArray(inp.kinds) ? inp.kinds : [];
  // The assistant fallback counts only for the newest page (no cursor) filtered to the final-message kinds,
  // so an older page of early narration is never taken for the closing report.
  const newestFinalOnly = !inp.before_id && !inp.after_id && kinds.length > 0 && kinds.every((k) => k === 'assistant' || k === 'result');
  const o = parseToolJson(text); if (!o) return false;
  const d = (o.ccr || o).data;
  if (!Array.isArray(d)) return false;
  if (d.some((e) => e && typeof e === 'object' && e.result && typeof e.result === 'object')) return true;
  if (!newestFinalOnly || !kinds.includes('assistant')) return false;
  // The newest page runs oldest to newest: its last event is the child's latest message. Credit it only when
  // that last event is the child's own text (its closing words), never earlier narration on the same page.
  const last = d[d.length - 1];
  return !!(last && typeof last === 'object' && hasText(last.assistant));
}

const toolName = (n) => String(n || '').toLowerCase().split('__').pop(); // both server spellings (claude-code-remote / Claude_Code_Remote)

/** Walk the transcript; -> Map childId -> { title, lastBucket|null, archived, finalRead } */
export function childStates(transcriptPath) {
  const uses = new Map(); // tool_use id -> { name, input }
  const kids = new Map();
  const lines = fs.readFileSync(transcriptPath, 'utf8').split('\n');
  for (const raw of lines) {
    if (!raw.trim()) continue;
    let o; try { o = JSON.parse(raw); } catch { continue; }
    if (o.isSidechain) continue;
    const c = o.message && o.message.content;
    if (o.type === 'user') { // BRO-9145: a REPORT-BACK that did arrive is a read of the child's final message
      const t = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n') : '';
      for (const m of t.matchAll(PEER_ENVELOPE_RE)) {
        if (!/REPORT-BACK/.test(t.slice(m.index, m.index + 4000))) continue; // a progress ping or question is not the report
        for (const [id, k] of kids) if (m[2] && m[2].includes(id.replace(/^(?:session|cse)_/, ''))) k.reportBack = true;
      }
    }
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (o.type === 'assistant' && b && b.type === 'tool_use') uses.set(b.id, { name: toolName(b.name), input: b.input || {} });
      if (o.type === 'user' && b && b.type === 'tool_result') {
        const u = uses.get(b.tool_use_id); if (!u) continue;
        const text = typeof b.content === 'string' ? b.content : (Array.isArray(b.content) ? b.content.map((x) => x.text || '').join('\n') : '');
        if (b.is_error) continue;
        if (u.name === 'create_session') {
          const id = (text.match(SID_RE) || [])[0];
          if (id) kids.set(id, { title: u.input.title || id, prompt: String(u.input.prompt || ''), lastBucket: null, archived: false, finalRead: false, reportBack: false }); // prompt: BRO-8468 card match
        } else if (u.name === 'get_session') {
          // Only get_session is authoritative (list_events carries historical text). Read the field, not any mention.
          const k = kids.get(u.input.session_id); if (!k) continue;
          let bucket = null;
          try { const o2 = parseToolJson(text); const c2 = o2.ccr || o2; bucket = c2.status_bucket || c2.session_status || null; if (initErrorIsCurrent(c2)) bucket = 'FAILED'; } catch { /* not JSON */ }
          if (bucket === null) { const m = text.match(/"status_bucket"\s*:\s*"([A-Z_]+)"/); if (m) bucket = m[1]; }
          const prev = k.lastBucket;
          if (bucket) k.lastBucket = String(bucket).replace(/^SESSION_STATUS_(?:BUCKET_)?/, '');
          // A read counts only after the parent saw this turn finish: a new finish (or a return to work) needs a new read.
          if (/WORKING/i.test(k.lastBucket || '') || (DONE_BUCKET_RE.test(k.lastBucket || '') && !DONE_BUCKET_RE.test(prev || ''))) k.finalRead = false;
          if (/WORKING/i.test(k.lastBucket || '')) k.reportBack = false;
        } else if (u.name === 'list_events') {
          const k = kids.get(u.input.session_id); if (!k) continue;
          if (DONE_BUCKET_RE.test(k.lastBucket || '') && holdsResultEvent(text, u.input)) k.finalRead = true;
        } else if (u.name === 'archive_session') {
          const k = kids.get(u.input.session_id); if (k) k.archived = true;
        }
      }
    }
  }
  return kids;
}

export function decide({ kids, closing = '', env = process.env }) {
  if (env.CLAUDE_CODE_REMOTE !== 'true') return { decision: 'allow', reason: 'not a cloud session' };
  if (env.STRANDED_CHILD_STOP_DISABLE === '1') return { decision: 'allow', reason: 'STRANDED_CHILD_STOP_DISABLE=1' };
  const lastLine = String(closing).replace(/```[\s\S]*?```/g, '').split('\n').map((l) => l.trim()).filter(Boolean).pop() || '';
  if (!SAFE_RE.test(lastLine)) return { decision: 'allow', reason: 'not a SAFE TO ARCHIVE closing' };
  const stranded = [];
  for (const [id, k] of kids) {
    const unreadDone = env.STRANDED_CHILD_FINAL_READ_DISABLE !== '1' && DONE_BUCKET_RE.test(k.lastBucket || '') && !k.finalRead && !k.reportBack;
    if (unreadDone) { stranded.push(`${k.title} (${id}): finished, but you never read its final message`); continue; }
    if (k.archived) continue;
    if (k.lastBucket === null) stranded.push(`${k.title} (${id}): never checked since it was started`);
    else if (BAD_BUCKET_RE.test(k.lastBucket)) stranded.push(`${k.title} (${id}): last status ${k.lastBucket}`);
  }
  if (!stranded.length) return { decision: 'allow', reason: 'no stranded child' };
  return {
    decision: 'block', stranded,
    message: [
      'BLOCKED (BRO-8083): SAFE TO ARCHIVE while a session this one started may be stranded. A finished or failed child sends no event, so nobody will wake you.',
      ...stranded.map((s) => `- ${s}`),
      'Call get_session on each child now. If it failed, is blocked or is idle without landing, fix or restart it, or say KEEP OPEN with what wakes you.',
      `For a finished child, ${READ_FINAL_HINT}: a refused send_message means its report never reached you. Then stop again.`,
    ].join('\n'),
  };
}

export function main(argv, { env = process.env, stdin = null } = {}) {
  if (!argv.includes('--stop-hook')) { process.stderr.write('usage: stranded-child-stop.mjs --stop-hook\n'); return 0; }
  let input = {};
  try { input = JSON.parse(stdin ?? (fs.readFileSync(0, 'utf8') || '{}')); } catch { return 0; }
  if (!input.transcript_path) return 0;
  let kids;
  try { kids = childStates(input.transcript_path); } catch { return 0; }
  const d = decide({ kids, closing: input.last_assistant_message || '', env });
  if (d.decision !== 'block') return 0;
  const id = createHash('sha1').update(String(input.transcript_path) + '\u0000' + String(input.session_id || '')).digest('hex').slice(0, 12);
  const counter = path.join(os.tmpdir(), `stranded-child-stop-${id}`);
  let n = 0;
  try { n = parseInt(fs.readFileSync(counter, 'utf8'), 10) || 0; } catch { /* first */ }
  if (n >= BLOCK_BUDGET) return 0;
  try { fs.writeFileSync(counter, String(n + 1)); } catch { return 0; } // cannot persist the cap: fail open, never wedge Stop
  process.stderr.write(d.message + '\n');
  return 2;
}

if (isMainModule(import.meta.url)) {
  let code = 0;
  try { code = main(process.argv.slice(2)); } catch (e) { process.stderr.write(`stranded-child-stop: internal error (failing open): ${e && e.message}\n`); code = 0; }
  process.exitCode = code;
}
