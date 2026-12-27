#!/usr/bin/env node
/**
 * BRO-9004: a worker's final message must never make the owner the relay for its REPORT-BACK.
 * When send_message to the parent is refused, the worker comments the same line on its card and ends.
 * Pure `findRelayAsk(text)` + a Stop hook (`--stop-hook`) that blocks (exit 2) a final message asking the owner to
 * paste/relay/forward a report into another session. Kill switch: REPORT_BACK_RELAY_STOP_DISABLED=1.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { isMainModule } from './is-main-module.mjs';

const { exitFlushed } = createRequire(import.meta.url)('./exit-flushed.js');

const VERB = '(?:paste|relay|forward|copy|pass|send|give|hand|carry|share)';
const TARGET = '(?:(?:parent|other|another|main|orchestrat\\w*|upstream)\\s+(?:session|tab|chat|conversation|agent)\\b|(?:the\\s+)?parent\\b(?!\\s+(?:dir|folder|path|commit|branch|element|node)))';
const THING = '(?:report(?:[- ]back)?|REPORT-BACK|line|message|result|outcome|summary|status|this|it)';
const GAP = '[^.\\n;]{0,60}';
// Every pattern needs a cue that the OWNER is the one asked to act (you / owner / please / imperative at sentence start),
// so a worker narrating its own send ("I will send the report to the parent session") passes.
const PATTERNS = [
  new RegExp(`(?:^|[.!?\\n]\\s*)(?:please\\s+)?${VERB}\\b${GAP}\\b${THING}\\b${GAP}\\b(?:into|to|in|on|with)\\b[^.\\n;]{0,30}${TARGET}`, 'i'),
  new RegExp(`\\b(?:you|owner)\\b[^.\\n;]{0,40}\\b${VERB}\\b[^.\\n;]{0,80}${TARGET}`, 'i'),
  new RegExp(`ACTION NEEDED FROM YOU[^\\n]{0,20}\\b${VERB}\\b[^\\n]{0,80}\\b${THING}\\b`, 'i'),
  new RegExp(`\\bplease\\s+${VERB}\\b[^.\\n;]{0,40}\\bREPORT-BACK\\b`, 'i'),
];

/** PURE. The matched phrase when `text` asks the owner to relay a report to another session, else null. */
export function findRelayAsk(text) {
  const t = String(text || '');
  for (const re of PATTERNS) { const m = re.exec(t); if (m) return m[0].trim(); }
  return null;
}

/** PURE. Block decision for a Stop event. Only sessions that were told to REPORT-BACK are checked. */
export function stopDecision({ lastMessage, promptText }) {
  if (typeof promptText !== 'string' || !/REPORT-BACK/.test(promptText)) return { block: false };
  const hit = findRelayAsk(lastMessage);
  if (!hit) return { block: false };
  return { block: true, message: `BRO-9004: your final message asks the owner to relay a report ("${hit.slice(0, 80)}"). Never make the owner a relay. If send_message to @parent was refused, post the same REPORT-BACK line as a comment on the card (linear-brain.js update BRO-N --comment "REPORT-BACK BRO-N: ...") and end; the parent reads the card and the worker session directly. Remove the ask from your final message.` };
}

function firstUserText(transcriptPath) {
  try {
    for (const line of fs.readFileSync(transcriptPath, 'utf8').split('\n')) {
      if (!line.includes('REPORT-BACK')) continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (o && (o.type === 'user' || o.type === 'queue-operation' || o.message?.role === 'user')) return line;
    }
  } catch { return undefined; }
  return '';
}

function main(argv) {
  if (argv[0] !== '--stop-hook') { console.error('usage: report-back-relay.mjs --stop-hook < event.json'); return 1; }
  if (process.env.REPORT_BACK_RELAY_STOP_DISABLED === '1') return 0;
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { return 0; }
  if (input.stop_hook_active === true) return 0; // block at most once per chain
  const promptText = input.transcript_path ? firstUserText(input.transcript_path) : undefined;
  const d = stopDecision({ lastMessage: input.last_assistant_message || '', promptText });
  if (!d.block) return 0;
  process.stderr.write(`${d.message}\n`);
  return 2;
}

if (isMainModule(import.meta.url)) {
  let code = 0;
  try { code = main(process.argv.slice(2)); } catch (e) { console.error(`report-back-relay: ${e?.message || e}`); }
  exitFlushed(code);
}
