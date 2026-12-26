#!/usr/bin/env node
'use strict';
// scripts/codex/post-runner-note.js (BRO-9058): post one comment to the Codex runner's log card, rotating to a new card
// when Linear says the active one is full (2000 comments). The runner calls this (sync) for its run summary and its
// stand-down notes; the rules live in scripts/lib/codex-runner-card.js (unit-tested).
//
//   node scripts/codex/post-runner-note.js --file=<path to the already-redacted comment body>
//
// Exit 0: posted (stdout: "posted to BRO-N" or "rotated to BRO-N"). Exit 1: NOT posted, the reason on stderr. Never silent.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { exitFlushed } = require('../lib/exit-flushed');
const { graphql } = require('../lib/linear-client.js');
const C = require('../lib/codex-runner-card.js');

const ROOT = path.resolve(__dirname, '..', '..');
const brain = (args) => {
  const r = spawnSync('node', [path.join(ROOT, 'scripts/linear-brain.js'), ...args], { cwd: ROOT, encoding: 'utf8', timeout: 300_000, maxBuffer: 16 << 20 });
  return { code: r.status == null ? -1 : r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
};

const LEDGER_REASON = "Standing ledger for the Codex runner's run summaries (Linear caps an issue at 2000 comments, so the runner starts a new one when the last fills). Nothing to do on this card; do not close or archive it.";
const LEDGER_NOTES = "Ledger card, not work. The daily Codex runner posts its '## Codex runner' summaries here. Readers find the newest card whose title starts 'Codex runner log' (scripts/lib/codex-runner-card.js). Do not close, archive or dispatch. Started by the runner because the previous card reached Linear's 2000-comment cap (BRO-9058).";

async function main() {
  const file = (process.argv.find((a) => a.startsWith('--file=')) || '').slice(7);
  if (!file) { console.error('post-runner-note: --file=<body> is required'); return 1; }
  const body = fs.readFileSync(file, 'utf8');
  const res = await C.postWithRotation({
    body,
    cards: () => C.runnerCardIds(graphql),
    // Exit 5 is the Done gate; a comment never trips it, but it is not a failed post either.
    post: async (card, text) => { const r = brain(['update', card, '--comment', text]); return { ok: r.code === 0 || r.code === 5, out: r.out }; },
    createCard: async (title) => {
      const r = brain(['create', title, '--park', LEDGER_REASON, '--notes', LEDGER_NOTES, '--source', 'codex-runner-ledger', '--new-anyway', 'A new runner log card on purpose: the previous one reached the 2000-comment cap (BRO-9058)']);
      if (r.code !== 0) throw new Error(`could not create the next runner card (exit ${r.code}): ${r.out.trim().split('\n').slice(-3).join(' | ')}`);
      return null; // the new card is found by title, like every reader finds it
    },
  });
  if (!res.ok) { console.error(`post-runner-note: NOT posted to ${res.card}${res.rotated ? ' (after rotating)' : ''}: ${String(res.out).trim().split('\n').slice(-4).join(' | ')}`); return 1; }
  console.log(`${res.rotated ? 'rotated to' : 'posted to'} ${res.card}`);
  return 0;
}

main().then((c) => exitFlushed(c), (e) => { console.error(`post-runner-note: NOT posted: ${e && e.message ? e.message : e}`); exitFlushed(1); });
