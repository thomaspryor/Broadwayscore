#!/usr/bin/env node
/**
 * BRO-9004: a worker's final message must never make the owner the relay for its REPORT-BACK.
 * When send_message to the parent is refused, the worker comments the same line on its card and ends.
 * Pure `findRelayAsk(text)` + a Stop hook (`--stop-hook`) that blocks (exit 2) a final message asking the owner to
 * paste/relay/forward a report into another session. Kill switch: REPORT_BACK_RELAY_STOP_DISABLED=1.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const VERB = '(?:paste|relay|forward|copy|pass|send|give|hand|carry)';
const TARGET = '(?:parent|other|another|main|orchestrat\\w*|upstream)\\s+(?:session|tab|chat|conversation|agent)';
const THING = '(?:report(?:[- ]back)?|REPORT-BACK|line|message|result|outcome|summary|status)';
const PATTERNS = [
  // "paste the report line into the parent session", "relay this to the parent"
  new RegExp(`\\b${VERB}\\b[^.\\n]{0,60}\\b${THING}\\b[^.\\n]{0,60}\\b(?:into|to|in|on)\\b[^.\\n]{0,30}\\b${TARGET}`, 'i'),
  // "paste this into the parent session"
  new RegExp(`\\b${VERB}\\b[^.\\n]{0,60}\\b(?:into|to|in)\\s+(?:the\\s+)?${TARGET}`, 'i'),
  // "ask the owner to paste ... parent"
  new RegExp(`\\b(?:you|owner)\\b[^.\\n]{0,40}\\b${VERB}\\b[^.\\n]{0,80}\\b${TARGET}`, 'i'),
  // "ACTION NEEDED FROM YOU: paste the report"
  new RegExp(`ACTION NEEDED FROM YOU[^\\n]{0,20}\\b${VERB}\\b[^\\n]{0,80}\\b${THING}\\b`, 'i'),
  new RegExp(`\\bplease\\s+${VERB}\\b[^.\\n]{0,40}\\bREPORT-BACK\\b`, 'i'),
];

/** PURE. The matched phrase when `text` asks the owner to relay a report to another session, else null. */
export function findRelayAsk(text) {
  const t = String(text || '');
  for (const re of PATTERNS) { const m = re.exec(t); if (m) return m[0].trim(); }
  return null;
}

/** PURE. Block decision for a Stop event. Only sessions that were told to REPORT-BACK are checked. */
export function stopDecision({ lastMessage, promptText }) {
  if (promptText !== undefined && !/REPORT-BACK/.test(promptText)) return { block: false };
  const hit = findRelayAsk(lastMessage);
  if (!hit) return { block: false };
  return { block: true, message: `BRO-9004: your final message asks the owner to relay a report ("${hit.slice(0, 80)}"). Never make the owner a relay. If send_message to @parent was refused, post the same REPORT-BACK line as a comment on the card (linear-brain.js update BRO-N --comment "REPORT-BACK BRO-N: ...") and end; the parent reads the card and the worker session directly. Remove the ask from your final message.` };
}

function firstUserText(transcriptPath) {
  try {
    for (const line of fs.readFileSync(transcriptPath, 'utf8').split('\n')) {
      if (!line.includes('"user"')) continue;
      return line;
    }
  } catch { /* unreadable: treat as unknown */ }
  return undefined;
}

function main(argv) {
  if (argv[0] !== '--stop-hook') { console.error('usage: report-back-relay.mjs --stop-hook < event.json'); return 1; }
  if (process.env.REPORT_BACK_RELAY_STOP_DISABLED === '1') return 0;
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { return 0; }
  const promptText = input.transcript_path ? firstUserText(input.transcript_path) : undefined;
  const d = stopDecision({ lastMessage: input.last_assistant_message || '', promptText });
  if (!d.block) return 0;
  process.stderr.write(`${d.message}\n`);
  return 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { process.exit(main(process.argv.slice(2))); } catch (e) { console.error(`report-back-relay: ${e?.message || e}`); process.exit(0); }
}
