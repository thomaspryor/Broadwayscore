// BRO-9352: worker sessions died of "Autocompact is thrashing" (Dec 14 2026) because the
// fixed setup cost (system prompt, ~1400 connector tools, re-attached files) reached ~207K
// tokens while the repo window compacted at ~276K, leaving no room to work. This pins
// enough headroom above the measured setup cost. When the setup cost is re-measured
// (compact_metadata pre_tokens on a fresh compaction), update SETUP_COST_TOKENS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SETUP_COST_TOKENS = 210000; // measured Dec 14 2026 (BRO-9351 worker): ~207K
const MIN_WORK_ROOM = 150000;
const RESERVE = 20000; // Claude Code keeps this much of the window for the summary

test('the autocompact threshold leaves real work room above the fixed setup cost', () => {
  const env = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude/settings.json'), 'utf8')).env || {};
  const win = Number(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
  assert.ok(win > 0, 'the repo sets CLAUDE_CODE_AUTO_COMPACT_WINDOW');
  const pct = Number(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE || 100) / 100;
  const threshold = (win - RESERVE) * pct;
  assert.ok(threshold - SETUP_COST_TOKENS >= MIN_WORK_ROOM,
    `compacts at ~${Math.round(threshold / 1000)}K with ~${SETUP_COST_TOKENS / 1000}K of fixed setup: under ${MIN_WORK_ROOM / 1000}K of work room, sessions thrash`);
});
