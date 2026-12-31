#!/usr/bin/env node
'use strict';
// scripts/codex/carried-patch.js (BRO-10428): write out the change the Codex runner left on a card it could not finish,
// so the Claude worker who gets the card continues from it instead of starting again.
//
//   node scripts/codex/carried-patch.js BRO-123 --out <file>     then read it, and `git apply --3way <file>`
//
// It never applies anything. The change is an unreviewed draft: nobody has judged it, or the judge asked for fixes (they
// are in the same note). Changes to automation files never come this way (held-automation-patch.js has its own rules),
// so a draft that touches .github/ is refused. Exit 0: written. Exit 1: refused, the reason on stderr.
const fs = require('fs');
const path = require('path');
const R = require('../lib/codex-runner.js');
const { patchNames } = require('./held-automation-patch.js');

/**
 * The change on the runner's NEWEST hand-back. -> { patch, at, later } | null. Only the runner's own notes count, and an
 * older note's change is never handed out: a later hand-back without one means that version was rejected or redone.
 * later: how many comments came after it.
 */
function newestCarried(comments) {
  const notes = (Array.isArray(comments) ? comments : [])
    .filter((c) => c && Number.isFinite(Date.parse(c.createdAt)) && (R.isCountedCarry(c.body) || R.isCodexBounce(c.body) || String(c.body || '').startsWith(R.SWF_CARRY_MARKER)))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const patch = notes.length ? R.decodeCarriedPatch(notes[0].body) : null;
  if (!patch) return null;
  return { patch, at: notes[0].createdAt, later: comments.filter((c) => c && Date.parse(c.createdAt) > Date.parse(notes[0].createdAt)).length };
}

/** deps (tests only): comments in place of the card's Linear comments. */
async function main(argv, deps = {}) {
  const id = argv.find((a) => /^[A-Z]+-\d+$/.test(a)) || '';
  const i = argv.indexOf('--out');
  const out = i >= 0 ? argv[i + 1] : '';
  if (!id || !out) { console.error('usage: node scripts/codex/carried-patch.js BRO-N --out <file>'); return 1; }
  const comments = deps.comments || (await require('../lib/linear-client.js').listIssueComments([id])).get(id) || [];
  const found = newestCarried(comments);
  if (!found) { console.error(`${id}: no carried change on the card, so start from the card`); return 1; }
  const names = patchNames(found.patch);
  if (!names) { console.error(`${id}: git cannot read the carried change as a patch, so start from the card`); return 1; }
  // patchNames can miss the old name of a rename or copy, so read those header lines too (a changed line starts with +, - or a space).
  const from = [...found.patch.matchAll(/^(?:rename|copy) from "?(.+?)"?$/gm)].map((m) => m[1]);
  const automation = [...names, ...from].filter((n) => path.posix.normalize(n).startsWith('.github/'));
  if (automation.length) { console.error(`${id}: the carried change touches ${automation.join(', ')} (automation files), so it is not handed out here`); return 1; }
  fs.writeFileSync(out, found.patch);
  console.log(`${id}: Codex's change of ${found.at.slice(0, 16)}Z written to ${out}. Files: ${names.join(', ')}\nAn unreviewed draft: read every line, finish it, then test and review it like your own work.${found.later ? `\nThe card has ${found.later} newer comment(s): read them first, the change may be out of date.` : ''}`);
  return 0;
}

module.exports = { newestCarried, main };
if (require.main === module) main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e.message); process.exitCode = 1; });
