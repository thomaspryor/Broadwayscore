#!/usr/bin/env node
/**
 * go-live-card-gate.mjs (BRO-10228): a go-live card in a project thread must be one the landing check can read.
 *
 * Dec 29 2026: three of four go-live cards the owner tapped yes on were refused by the push check because of how the
 * question was worded, so his yes did not count. The reader stays strict; this refuses the wording before he sees it.
 * PreToolUse on mcp__hearthbot__request_decision, run by .claude/hooks/worktree-enforce.sh. Only in threads, only after
 * the thread has shown him a picture, and once per question: sending the same card again posts it (a card that is not
 * about how something looks must never be trapped). Fails open. Kill switch: GO_LIVE_CARD_GATE_DISABLED=1.
 */
import { readFileSync } from 'node:fs';
import { isMainModule } from './is-main-module.mjs';
import { goLiveCardProblem, showsOwnerImage, walkTranscript } from './transcript-scan.mjs';

const MARK = 'BLOCKED (go-live card, BRO-10228)';

export function cardRefusal({ toolInput, events }) {
  const why = goLiveCardProblem(toolInput);
  if (!why) return null;
  if (!events.some((e) => showsOwnerImage(e, -Infinity, () => 0))) return null;
  const same = new Set(events.filter((e) => e.kind === 'assistant_tool_use' && e.name === 'mcp__hearthbot__request_decision' && e.input?.question === toolInput.question).map((e) => e.id));
  if (events.some((e) => e.kind === 'tool_result' && same.has(e.tool_use_id) && String(e.content).includes(MARK))) return null;
  return `${MARK}: ${why} If this card is not about how something looks, send it again unchanged.`;
}

if (isMainModule(import.meta.url)) {
  try {
    if (process.env.CLAUDE_CODE_ENTRYPOINT !== 'remote_projects' || process.env.GO_LIVE_CARD_GATE_DISABLED === '1') process.exit(0);
    const input = JSON.parse(readFileSync(0, 'utf8'));
    const why = cardRefusal({ toolInput: input.tool_input || {}, events: input.transcript_path ? walkTranscript(input.transcript_path) : [] });
    if (why) { process.stderr.write(`${why}\n`); process.exit(2); }
  } catch (e) { process.stderr.write(`go-live-card-gate: skipped (${e.message})\n`); /* fail open */ }
  process.exit(0);
}
