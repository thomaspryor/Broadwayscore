#!/usr/bin/env node
/**
 * visual-approval.js (BRO-6241) — a worker asks the owner "does this look right?"
 * after running /visual-qa, without the owner in the session.
 *
 *   node scripts/visual-approval.js request --issue=BRO-N --what="the show page header" [--dir=<crops dir>] [--dry-run]
 *
 * Needs: the change committed on the current branch, a fresh verdict from
 * `node scripts/visual-qa.mjs` (.claude/visual-qa/<branch>/verdict.json).
 * Pushes the commits to visual-hold/bro-n and the screenshots to
 * visual-evidence/bro-n (neither ever lands), then writes ONE DECISION NEEDED
 * block on the card. The owner sees it in the project chat (hourly sweep) and in the daily
 * email; Approve lets visual-approval-land.yml ship the held change.
 * The held tip should carry a clean land-local-check verdict (BRO-7501); advisory warning by default,
 * VISUAL_APPROVAL_LAND_CHECK=strict refuses (--land-check-ok="<why>" overrides).
 * Exit: 0 asked, 1 refused (message says why), 2 usage.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');
const va = require('./lib/visual-approval.js');
const link = require('../src/lib/owner-decision-link.js');

const USAGE = 'Usage: node scripts/visual-approval.js status --issue=BRO-N | request --issue=BRO-N --what="<plain words>" [--dir=<crops dir>] [--summary="..."] [--dry-run] [--shared-style-change] [--land-check-ok="<why>"] [--page-shots-ok="<why whole pages show the change>"] [--ask-again] [--escalate]';

function arg(argv, name) { const a = argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : ''; }

async function request(argv) {
  const issueId = arg(argv, 'issue');
  const what = arg(argv, 'what');
  const dryRun = argv.includes('--dry-run');
  if (!/^BRO-\d+$/.test(issueId) || !what) { console.error(USAGE); return 2; }
  // BRO-9330: threads ask on a decision card; --escalate is the deliberate 24-hour escalation (owner rule 2026-12-11).
  const thread = require('./lib/project-thread.js');
  if (thread.isProjectThread() && !argv.includes('--escalate')) { console.error(`Refused: ${thread.THREAD_ASK} To escalate on purpose, re-run with --escalate.`); return 1; }
  if (argv.includes('--escalate')) {
    const reminder = thread.escalationReminder(issueId);
    if (reminder) console.error(`[visual-approval] ${reminder}`);
  }
  const whatBad = va.whatProblem(what);
  if (whatBad) { console.error(`Refused: --what ${whatBad} The owner reads it as the question "Does the change to <what> look right?".`); return 1; }
  const cwd = process.cwd();
  const branch = va.git(['branch', '--show-current'], { cwd }) || 'detached';
  const dir = arg(argv, 'dir') || path.join('.claude', 'visual-qa', branch);

  if (va.git(['status', '--porcelain'], { cwd })) { console.error('Refused: uncommitted changes. Commit first so the owner approves exactly what is saved.'); return 1; }
  va.git(['fetch', 'origin', 'main', '--quiet'], { cwd });
  // BRO-6876: only a change to a UI file is the owner's to judge. A data/scraper/lib fix that makes a page
  // look different is rendered by components nobody touched; asking costs the owner an email and a pause for nothing.
  const surface = va.visualSurfaceFiles('origin/main...HEAD', cwd);
  if (!surface.length && !argv.includes('--shared-style-change')) {
    console.error('Refused: this change touches no UI file (src/**/*.tsx|jsx|css|scss, tailwind/postcss config), so there is nothing visual for the owner to approve. Do NOT ask. Verify the page renders it (load it, check the output), then land it: git push origin HEAD:refs/heads/land/<name>. Copy-only edits are exempt too. Only if a shared .ts/.js module (colors, score buckets, layout constants) changes how existing pages LOOK, re-run with --shared-style-change.');
    return 1;
  }
  // BRO-7501: the held tip must have passed land-local-check, or the approved change can fail its land.
  let landCheckNote = '';
  const heldSha = va.git(['rev-parse', 'HEAD'], { cwd }); // the one commit checked, judged and pushed (a concurrent commit must not slip in)
  {
    const lc = require('./lib/land-local-check-log.js').verdictForRef(cwd, heldSha);
    const gate = va.landCheckGate({ status: lc.status, sha: lc.sha, env: process.env, okReason: arg(argv, 'land-check-ok') });
    if (gate.message) console.error(`[visual-approval] ${gate.message}`);
    if (gate.action === 'refuse') return 1;
    if (gate.reason) landCheckNote = ` land-local-check override: ${gate.reason}.`;
    else if (gate.action === 'warn') landCheckNote = ` land-local-check verdict for this tip: ${lc.status} (not clean).`;
  }
  // BRO-8462: a rebase (a conflict fixed next to the change, main moved) must not re-ask an owner who already said
  // yes. After the land-local-check gate, so a rebased tip that never passed it is not pushed as the approved hold.
  if (!argv.includes('--ask-again')) {
    const carried = await carryOverApproval({ issueId, heldSha, cwd, dryRun });
    if (carried !== null) return carried;
  }
  let verdict;
  try { verdict = JSON.parse(fs.readFileSync(path.join(dir, 'verdict.json'), 'utf8')); } catch { console.error(`Refused: no verdict.json in ${dir}. Run node scripts/visual-qa.mjs first.`); return 1; }
  if (!verdict.contentHash) { console.error('Refused: verdict.json has no contentHash.'); return 1; }
  if (verdict.overallPass !== true) { console.error('Refused: the visual check did not pass. Fix the findings, re-run visual-qa, then ask.'); return 1; }
  // BRO-10228: the owner is asked only about pictures ChatGPT or Gemini has looked at.
  if (!verdict.verdicts && verdict.finishedReview?.ok !== true) { console.error(`Refused: ${verdict.finishedReview?.why || 'neither ChatGPT nor Gemini looked at the finished pictures'}. Re-run node scripts/visual-qa.mjs.`); return 1; }
  const outsideLook = verdict.finishedReview ? (await import('./lib/picture-review.mjs')).ownerLine(verdict.finishedReview) : '';
  if (verdict.headSha && verdict.headSha !== va.git(['rev-parse', 'HEAD'], { cwd })) { console.error('Refused: the verdict was made on a different commit than HEAD. Re-run node scripts/visual-qa.mjs.'); return 1; }

  const patch = va.patchId('origin/main', 'HEAD', cwd);
  if (!patch) { console.error('Refused: no difference from origin/main.'); return 1; }
  const crops = va.pickCrops(dir);
  if (!crops.length) { console.error(`Refused: no screenshots in ${dir}; the owner needs something to look at.`); return 1; }
  const coverage = va.cropCoverageProblem(crops);
  if (coverage && !arg(argv, 'page-shots-ok')) { console.error(`Refused: ${coverage}`); return 1; }

  const linear = require('./lib/linear-client.js');
  let open = va.openVisualRequests(await linear.listOpenIssuesWithDescriptions());
  // BRO-10568: that list carries no comments, so read them for these few cards: a cleared ask must not use up a slot.
  if (open.length) {
    const byId = await linear.listIssueComments(open.map((i) => i.identifier));
    open = va.openVisualRequests(open.map((i) => ({ ...i, comments: { nodes: byId.get(i.identifier) || [] } })));
  }
  const mine = open.find((i) => i.identifier === issueId);
  if (!mine && open.length >= va.MAX_OPEN) { console.error(`Refused: ${open.length} visual approvals are already waiting on the owner (cap ${va.MAX_OPEN}). Leave this change committed and try again later.`); return 1; }

  const hold = va.holdBranch(issueId);
  const evBranch = va.evidenceBranch(issueId);
  const files = crops.map((abs) => ({ abs, name: va.flatName(dir, abs) }));
  // Each shot also gets a small email thumbnail (top of the shot, JPEG, under 300 KB). The card's Evidence
  // line points at the thumbnail; the full-size file sits beside it in the same commit.
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'va-thumbs-'));
  const thumbs = [];
  for (const f of files.slice()) {
    const name = va.thumbName(f.name);
    const abs = path.join(tmp, name);
    await va.makeEmailThumb(f.abs, abs);
    thumbs.push({ abs, name, full: f.name });
  }
  files.push(...thumbs);
  process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } });
  files.push({ abs: path.join(dir, 'verdict.json'), name: 'verdict.json' });
  // Screenshot URLs name the evidence COMMIT, not the branch: a branch can be force-pushed after the owner was emailed.
  const ev = va.buildEvidenceCommit(files, cwd, `Visual evidence for ${issueId}\n\nHeld tip: ${heldSha}`, heldSha);
  const evidence = thumbs.map((t) => ({ label: va.labelFor(t.full), url: va.rawUrl(ev, t.name) }));
  const block = va.buildBlock({ what, patch, verdict: verdict.contentHash, hold, evidence, summary: arg(argv, 'summary'), outsideLook });

  if (dryRun) { console.log(`[dry-run] would push HEAD -> ${hold} and ${files.length} files -> ${evBranch}\n\n${block}`); return 0; }

  // --no-verify: the repo pre-push code checks guard landing, not a hold or screenshots. On a new branch they
  // took 266s+ here (the upload itself: 3s) and pushed the ask past its timeout (BRO-10388). Land re-checks the hold.
  va.git(['push', '--no-verify', '--force', 'origin', `${heldSha}:refs/heads/${hold}`], { cwd });
  va.git(['push', '--no-verify', '--force', 'origin', `${ev}:refs/heads/${evBranch}`], { cwd });

  const issue = await linear.getIssue(issueId);
  if (!issue) { console.error(`Issue ${issueId} not found`); return 1; }
  // Replace an earlier ask on the same card instead of stacking blocks.
  const old = String(issue.description || '');
  const STRIP_RE = /^\s*(DECISION NEEDED:|Why this is your call:|Option [A-E]\s*[—–:-]|My recommendation:|Default:|Evidence:|VISUAL-APPROVAL:|ANSWERED by the owner)/i;
  const kept = link.parseVisualApproval(old) ? old.split('\n').filter((l) => !STRIP_RE.test(l)) : old.split('\n');
  await linear.updateIssue(issue.id, { description: `${kept.join('\n').trimEnd()}\n\n${block}\n` });
  const team = await linear.getTeam();
  const label = await linear.findOrCreateLabel(team.id, link.AWAITING_OWNER_LABEL);
  await linear.addLabelToIssue(issue.id, label.id);
  await linear.createComment(issue.id, `Asked the owner to look at ${thumbs.length} screenshot(s). Held change: ${hold} (patch ${patch.slice(0, 12)}). It ships by itself after Approve; Reject returns the card with the owner's note.${landCheckNote}`);
  // BRO-7491 Phase 1 (SHADOW): note what the before/after screenshot check found. It never changes the ask above
  // and a failure here must never undo it, so it sits after the ask and is fully guarded.
  try {
    const idf = path.join(dir, 'identical.json');
    let rep = null; try { rep = JSON.parse(fs.readFileSync(idf, 'utf8')); } catch { /* not run */ }
    const identical = require('./lib/visual-identical.js'); // loaded here so a broken module can never stop the ask
    await linear.createComment(issue.id, identical.shadowDecision(rep, patch).line);
  } catch (e) { console.error(`[visual-approval] shadow note skipped: ${e.message}`); }
  console.log(`Asked the owner on ${issueId}. Held on ${hold}; screenshots on ${evBranch}. The hourly sweep asks them in the project chat; in your report say "One question is coming in the project chat", never a card or a list. Stop work on this card now: end the session, do not wait or poll for the answer (the lander ships it).`);
  console.log(va.showInlineHint(crops, cwd));
  return 0;
}

/**
 * BRO-8462: the card already holds an unshipped owner approval and HEAD changes exactly the lines the approved
 * tip (the evidence commit's parent) changed, in every file. Then only the hold is updated: the lander checks the
 * approved tip against the signed patch itself before it ships. Returns an exit code, or null to ask as usual.
 */
async function carryOverApproval({ issueId, heldSha, cwd, dryRun }) {
  const linear = require('./lib/linear-client.js');
  const issue = await linear.getIssue(issueId);
  if (!issue || !link.parseVisualApproval(issue.description)) return null;
  const comments = (await linear.listIssueComments([issueId])).get(issueId) || [];
  const state = va.classifyStatus(issue.description, comments);
  // approved: tapped, not shipped yet. void here can also be the lander's "held branch no longer matches" after an approval.
  // Only an approval of the LATEST ask counts (an older ask's yes was for another change).
  const askedAt = Math.max(0, ...comments.filter((c) => /^Asked the owner to look at/.test(link.unescapeMarkdown(c.body || '').trim())).map((c) => new Date(c.createdAt).getTime()).filter(Number.isFinite));
  const approvedOnCard = comments.some((c) => !(new Date(c.createdAt).getTime() < askedAt) && link.unescapeMarkdown(c.body || '').includes(va.MARK.approved));
  const reuse = va.reuseExistingAsk({ state, approvedOnCard, askedAt });
  if (!reuse) return null;
  const sha = va.evidenceSha(issue.description);
  if (!sha) return null;
  let tip;
  try {
    try { va.git(['fetch', '--quiet', 'origin', `+refs/heads/${va.evidenceBranch(issueId)}:refs/remotes/origin/${va.evidenceBranch(issueId)}`], { cwd }); } catch { /* sha may still be local */ }
    tip = va.git(['rev-parse', '--verify', '--quiet', `${sha}^1`], { cwd });
  } catch { return null; } // an older ask's evidence commit has no parent: ask as usual
  if (!/^[0-9a-f]{40}$/.test(tip)) return null;
  // The lander's own rule (carryOverOk): the evidence tip is the signed patch and HEAD changes the same lines.
  const signedPatch = (link.parseVisualApproval(issue.description) || {}).patch;
  const same = va.carryOverOk({ signedPatch, approvedTipPatch: va.patchId('origin/main', tip, cwd), approvedSig: va.changeSignature('origin/main', tip, cwd), currentSig: va.changeSignature('origin/main', heldSha, cwd) });
  const what = reuse === 'approval' ? 'an owner approval' : 'an open ask the owner has not answered';
  if (!same) { console.error(`[visual-approval] ${issueId} has ${what}, but this change edits different lines than the asked one (${tip.slice(0, 10)}); this is a real design change, so asking again.`); return null; }
  const hold = va.holdBranch(issueId);
  if (dryRun) { console.log(`[dry-run] ${reuse === 'approval' ? "the owner's approval carries over" : 'the open ask stands'}: would push HEAD -> ${hold} only`); return 0; }
  // Leased on the hold as read now: a concurrent request or the lander moving it makes this push fail (and ask as usual
  // on the next run) instead of overwriting the other session's tip.
  let leaseSha = '';
  try { leaseSha = va.git(['ls-remote', 'origin', `refs/heads/${hold}`], { cwd }).split(/\s+/)[0] || ''; } catch { return null; }
  try { va.git(['push', '--no-verify', `--force-with-lease=refs/heads/${hold}:${leaseSha}`, 'origin', `${heldSha}:refs/heads/${hold}`], { cwd }); } catch (e) {
    console.error(`[visual-approval] ${issueId}: the held change moved while this ran (another session?); not pushed. Re-run request. ${e.message}`);
    return 1;
  }
  if (reuse === 'approval') {
    await linear.createComment(issue.id, `Rebased the held change (${heldSha.slice(0, 10)}). It changes exactly the lines the owner approved (only the surrounding code moved), so the approval carries over and the owner is not asked again. The lander re-checks this before it ships.`);
    console.log(`[visual-approval] ${issueId}: the owner's approval carries over; pushed the rebased change to ${hold}. Do not ask again. Stop work on this card; the lander ships it.`);
  } else {
    await linear.createComment(issue.id, `Updated the held change (${heldSha.slice(0, 10)}). It changes exactly the lines already shown to the owner, so the open ask stands and no new ask was sent. An Approve on it ships this tip; the lander re-checks the lines first.`);
    console.log(`[visual-approval] ${issueId}: an ask for these exact screen changes is already waiting on the owner; pushed the new tip to ${hold} and sent no new ask. Do not ask again (no DECISION NEEDED in chat either). Stop work on this card; the lander ships it after Approve.`);
  }
  return 0;
}

/** Where the owner's answer stands, read from the card itself (the Owner decision comment and the lander's markers). Never infer "still waiting" from memory. */
async function status(argv) {
  const issueId = arg(argv, 'issue');
  if (!/^BRO-\d+$/.test(issueId)) { console.error(STATUS_USAGE); return 2; }
  const linear = require('./lib/linear-client.js');
  const issue = await linear.getIssue(issueId);
  if (!issue) { console.error(`${issueId} not found`); return 1; }
  const comments = (await linear.listIssueComments([issueId])).get(issueId) || [];
  const state = va.classifyStatus(issue.description, comments);
  console.log(`${issueId}: ${state}${STATUS_TEXT[state] ? ` (${STATUS_TEXT[state]})` : ''}`);
  return 0;
}
const STATUS_USAGE = 'Usage: node scripts/visual-approval.js status --issue=BRO-N';
const STATUS_TEXT = {
  waiting: 'the owner has not answered yet',
  approved: 'the owner tapped Approve; the lander ships it on its next run',
  landed: 'pushed to a land ref; follow the Land run and prod',
  rejected: 'the owner said no; read their note on the card and rework',
  void: 'closed without an approval: the change shipped another way, or an approved hold no longer matches (re-run request: a rebase that kept the same lines carries the approval over)',
  answered: 'the owner answered in their own words; read their note on the card',
  unverified: 'approved, but the evidence check did not pass; ask again',
  cleared: 'a later OWNER-CLEARED comment says this is not the owner\'s question; do what that comment says, do not wait or ask again',
  expired: 'nobody answered in 14 days; redo and ask again',
  none: 'no visual approval request on this card',
};

async function main(argv = process.argv.slice(2)) {
  if (hasHelpFlag(argv)) { console.log(USAGE); return 0; }
  if (argv[0] === 'status') return status(argv.slice(1));
  if (argv[0] === 'request') return request(argv.slice(1));
  console.error(USAGE);
  return 2;
}

if (require.main === module) {
  main().then((c) => { process.exitCode = c; }, (e) => { console.error(`[visual-approval] ${e.stack || e.message}`); process.exitCode = 1; });
}
module.exports = { main };
