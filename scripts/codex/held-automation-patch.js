#!/usr/bin/env node
'use strict';
// scripts/codex/held-automation-patch.js (BRO-9942): read the change the Codex runner held on a card because it edits
// a listed automation file. The runner never lands or pushes such a change; it leaves it on the card as text, and a
// Claude worker checks and lands it (scripts/lib/codex-automation-hold.js; docs/cloud-routines/board-workers.md 2.1).
//
//   node scripts/codex/held-automation-patch.js BRO-123 --show                     print the draft and its name (sha). Read every line first.
//   node scripts/codex/held-automation-patch.js BRO-123 --sha <sha> --out <file>   write that draft for `git apply`. Refused unless the
//       draft on the card is still the one named, and this session's newest plan review (/second-opinion or /plan-review) passed
//       with that name in its note (--note="held-draft <sha>: ..."), whatever the edit hooks say. A review of some other
//       change, another session's review, or a draft that changed since --show does not count.
//
// This tool never applies anything. Exit 0: printed or written. Exit 1: refused, the reason on stderr.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const AH = require('../lib/codex-automation-hold.js');

const ROOT = path.resolve(__dirname, '..', '..');

/**
 * Paths git says a patch touches (never parsed out of the text by a regex). -> string[] | null when git cannot read it.
 * `--numstat -z` writes a file as "added\tdeleted\tpath\0". For a rename or copy, git 2.43 names only the NEW path, so
 * this list alone cannot see the old one: heldPatchProblem refuses the rename and copy forms outright. Should a git
 * write the "added\tdeleted\t\0old\0new\0" form instead, both paths are returned.
 */
function patchNames(patch) {
  const r = spawnSync('git', ['apply', '--numstat', '-z', '-'], { input: patch, encoding: 'utf8', maxBuffer: 16 << 20 });
  if (r.status !== 0) return null;
  const tokens = r.stdout.split('\0');
  const names = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (!tokens[i]) continue;
    const cols = tokens[i].split('\t');
    if (cols.length < 3) return null; // not a numstat row: fail closed
    const name = cols.slice(2).join('\t');
    if (name) { names.push(name); continue; }
    if (!tokens[i + 1] || !tokens[i + 2]) return null;
    names.push(tokens[i + 1], tokens[i + 2]);
    i += 2;
  }
  return names;
}

/**
 * This session's newest fresh plan verdict is a pass whose note names this draft (the same ledger and
 * freshness rule the edit gate uses). No session id, no sha, or an unreadable ledger: false, never true.
 */
async function planReviewOnRecord({ sha, sessionId, nowMs = Date.now(), ledgerRoot = null }) {
  if (!sessionId || !/^[0-9a-f]{16}$/.test(String(sha || ''))) return false;
  try {
    const RG = await import(require('url').pathToFileURL(path.join(ROOT, 'scripts/lib/review-gate.mjs')).href);
    const { findFreshPlanVerdict } = require('../lib/infra-review-scope.js');
    const v = findFreshPlanVerdict({ verdicts: RG.readLedger(ledgerRoot || RG.canonicalRoot(ROOT)), sessionId, now: nowMs });
    return !!v && v.sessionId === sessionId && String(v.note || '').includes(sha);
  } catch { return false; }
}

/** deps (tests only): comments in place of the card's Linear comments, a ledger root, a session id, the clock. */
async function main(argv, deps = {}) {
  const id = (argv.find((a) => /^[A-Z]+-\d+$/.test(a)) || '');
  const show = argv.includes('--show');
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
  const out = arg('--out');
  const sha = arg('--sha');
  if (!id || show === !!out) { console.error('usage: node scripts/codex/held-automation-patch.js BRO-N (--show | --sha <sha> --out <file>)'); return 1; }
  const comments = deps.comments || (await require('../lib/linear-client.js').listIssueComments([id])).get(id) || [];
  const nowMs = deps.nowMs || Date.now();
  const hold = AH.automationHoldFromComments(comments, { nowMs, card: id });
  const names = hold && hold.patch ? patchNames(hold.patch) : [];
  if (hold && hold.patch && !names) { console.error(`${id}: git cannot read the draft as a patch, so do the card from scratch`); return 1; }
  const problem = AH.heldPatchProblem({ hold, names });
  if (show) {
    if (!hold || !hold.patch) { console.error(`${id}: ${problem}`); return 1; }
    console.error(`# ${id}: Codex's held change ${hold.sha}, drafted against main at ${hold.base} on ${hold.heldAt.slice(0, 10)}. Files: ${names.join(', ')}`);
    console.error(problem ? `# NOT for applying: ${problem}` : `# An unreviewed first draft. Review it (/second-opinion), record the plan verdict with --note="held-draft ${hold.sha}: ...", then --sha ${hold.sha} --out <file>.`);
    process.stdout.write(hold.patch);
    return 0;
  }
  if (problem) { console.error(`${id}: ${problem}`); return 1; }
  if (sha !== hold.sha) {
    console.error(`${id}: the draft on the card is ${hold.sha}${sha ? `, not ${sha}: it changed since you read it` : ''}. Read it (--show), review it, then pass --sha ${hold.sha}.`);
    return 1;
  }
  const sessionId = deps.sessionId !== undefined ? deps.sessionId : process.env.CLAUDE_CODE_SESSION_ID || '';
  if (!(await planReviewOnRecord({ sha: hold.sha, sessionId, nowMs, ledgerRoot: deps.ledgerRoot }))) {
    console.error(`${id}: ${sessionId ? 'this session\'s newest plan review does not name this draft' : 'CLAUDE_CODE_SESSION_ID is not set, so no plan review can be tied to this session'}. Read the draft (--show), run /second-opinion on it, record the verdict (node scripts/lib/review-gate.mjs --query=record-plan --reviewer=second-opinion --result=pass --session-id="$CLAUDE_CODE_SESSION_ID" --note="held-draft ${hold.sha}: <what the review found>"), then run this again.`);
    return 1;
  }
  fs.writeFileSync(out, hold.patch);
  console.log(`${id}: wrote Codex's held change ${hold.sha} to ${out} (${names.length} file(s): ${names.join(', ')}; drafted against main at ${hold.base}).`);
  console.log(`Next, in your worktree: git apply --check ${out} && git apply ${out}`);
  console.log('If the check fails, main has moved under it: do not force it. Redo the change by hand with the draft as a reference.');
  if (hold.ui) console.log('It also touches UI files: run /visual-qa and get the owner\'s yes (node scripts/visual-approval.js request) before landing.');
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { console.error(`held-automation-patch: ${e && e.message ? e.message : e}`); process.exitCode = 1; });
}

module.exports = { patchNames, planReviewOnRecord, main };
