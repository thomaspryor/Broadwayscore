#!/usr/bin/env node
'use strict';
// scripts/codex/held-automation-patch.js (BRO-9942): read the change the Codex runner held on a card because it edits
// a listed automation file. The runner never lands or pushes such a change; it leaves it on the card as text, and a
// Claude worker checks and lands it (scripts/lib/codex-automation-hold.js; docs/cloud-routines/board-workers.md 2.1).
//
//   node scripts/codex/held-automation-patch.js BRO-123 --show        print the draft. Read every line of it first.
//   node scripts/codex/held-automation-patch.js BRO-123 --out <file>  write it for `git apply`. Refused until a plan
//                                                                     review (/second-opinion or /plan-review) is on
//                                                                     record for this session, whatever the edit hooks say.
//
// This tool never applies anything. Exit 0: printed or written. Exit 1: refused, the reason on stderr.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const AH = require('../lib/codex-automation-hold.js');

const ROOT = path.resolve(__dirname, '..', '..');

/** Paths git says a patch touches (never parsed out of the text by a regex). -> string[] | null when git cannot read it. */
function patchNames(patch) {
  const r = spawnSync('git', ['apply', '--numstat', '-z', '-'], { input: patch, encoding: 'utf8', maxBuffer: 16 << 20 });
  if (r.status !== 0) return null;
  return r.stdout.split('\0').filter(Boolean).map((row) => row.split('\t').slice(2).join('\t')).filter(Boolean);
}

/** A plan review is on record for this session, by the same ledger the edit gate reads. */
function planReviewOnRecord(files, sessionId) {
  const r = spawnSync('node', [path.join(ROOT, 'scripts/lib/review-gate.mjs'), '--query=infra-edit-allowed', `--paths=${files.join('\n')}`,
    `--session-id=${sessionId || ''}`, '--prior-blocks=0', '--bypass=false'], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
  try { const v = JSON.parse(String(r.stdout || '').trim()); return v.action === 'allow' && /review on record/.test(String(v.reason || '')); } catch { return false; }
}

async function main(argv) {
  const id = (argv.find((a) => /^[A-Z]+-\d+$/.test(a)) || '');
  const show = argv.includes('--show');
  const outAt = argv.indexOf('--out');
  const out = outAt >= 0 ? argv[outAt + 1] : null;
  if (!id || show === !!out) { console.error('usage: node scripts/codex/held-automation-patch.js BRO-N (--show | --out <file>)'); return 1; }
  const { listIssueComments } = require('../lib/linear-client.js');
  const comments = (await listIssueComments([id])).get(id) || [];
  const nowMs = Date.now();
  const hold = AH.automationHoldFromComments(comments, { nowMs, card: id });
  const names = hold && hold.patch ? patchNames(hold.patch) : [];
  if (hold && hold.patch && !names) { console.error(`${id}: git cannot read the draft as a patch, so do the card from scratch`); return 1; }
  const problem = AH.heldPatchProblem({ hold, names });
  if (show) {
    if (!hold || !hold.patch) { console.error(`${id}: ${problem}`); return 1; }
    console.error(`# ${id}: Codex's held change, drafted against main at ${hold.base} on ${hold.heldAt.slice(0, 10)}. Files: ${names.join(', ')}`);
    console.error(problem ? `# NOT for applying: ${problem}` : '# An unreviewed first draft. Review it (/second-opinion, record the plan verdict), then --out <file>.');
    process.stdout.write(hold.patch);
    return 0;
  }
  if (problem) { console.error(`${id}: ${problem}`); return 1; }
  if (!planReviewOnRecord(hold.files, process.env.CLAUDE_CODE_SESSION_ID)) {
    console.error(`${id}: no plan review is on record for this session. Read the draft (--show), run /second-opinion on it, record the verdict (node scripts/lib/review-gate.mjs --query=record-plan --reviewer=second-opinion --result=pass --session-id="$CLAUDE_CODE_SESSION_ID" --note="..."), then run this again.`);
    return 1;
  }
  fs.writeFileSync(out, hold.patch);
  console.log(`${id}: wrote Codex's held change to ${out} (${names.length} file(s): ${names.join(', ')}; drafted against main at ${hold.base}).`);
  console.log(`Next, in your worktree: git apply --check ${out} && git apply ${out}`);
  console.log('If the check fails, main has moved under it: do not force it. Redo the change by hand with the draft as a reference.');
  if (hold.ui) console.log('It also touches UI files: run /visual-qa and get the owner\'s yes (node scripts/visual-approval.js request) before landing.');
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { console.error(`held-automation-patch: ${e && e.message ? e.message : e}`); process.exitCode = 1; });
}

module.exports = { patchNames, planReviewOnRecord, main };
