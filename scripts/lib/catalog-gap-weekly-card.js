'use strict';
const path = require('path');
const { spawnSync } = require('child_process');
const CARD_TITLE = 'Catalogue gaps: New York shows reviewed by tracked outlets that we do not list';

function cardNotes(plan) {
  const lines = [
    `Weekly list from the outlet census (${plan.week}): ${plan.candidates.length} New York title(s) that 2 or more tracked outlets reviewed and that data/shows.json does not carry. Evidence URLs are below (also in data/audit/outlet-census/_catalog-gap-weekly.json on main once the weekly commit lands).`,
    '',
    'For each title below: (1) check it is a staged New York production, not a concert, reading or another market; (2) run `node scripts/validate-show-venue.js` for it (two sources, CLAUDE.md rule 3; TDF + producer or venue page counts); (3) add it with an add-show approved-fix plan (scripts/pending-fix-actions.md; model data/pending-fixes/bro-4259.json); (4) dispatch gather-reviews.yml for the new id and confirm it scores; gather does not search every census outlet, so ingest each evidence URL below (the card lists up to 4 per title; _catalog-gap-weekly.json has the rest) that it missed with a `run-script` `ingest-review-from-url.js` action (`--show=<id> --url=<url>`) in an approved-fix plan (BRO-10020). Option A only (docs/specs/off-off-broadway-plan.md): do not add a title with one review. A title that is not a show, or cannot be validated, goes into data/audit/catalog-gap-dispositions.json as {"titles": {"<normalized title>": {"decision": "not-a-show|unvalidated|other-market", "reason": "..."}}} so next week does not list it again.',
    '',
  ];
  plan.candidates.forEach((c, i) => {
    lines.push(`${i + 1}. ${c.title} (${c.outlets.length} outlets: ${c.outlets.join(', ')}; reviews ${c.firstReview} to ${c.lastReview})`);
    if (c.diaryHint) lines.push(`   venue/date hint (diary catalogue, not a source): ${c.diaryHint.venue || '?'}, ${c.diaryHint.openingDate || '?'}`);
    c.urls.slice(0, 4).forEach((u) => lines.push(`   ${u}`));
  });
  if (plan.capped.length) lines.push('', `Over this week's cap, rolled to next week: ${plan.capped.map((c) => c.title).join('; ')}.`);
  lines.push('', 'Closes when every title above is added (PR-EVIDENCE on the add-show land) or has a disposition entry.');
  return lines.join('\n');
}

function run(cmd, args, opts) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

/** One card: file it, or add this week's list to the open one (ALREADY-OPEN). `exec` is injectable for tests. */
function fileWeeklyCard(plan, exec = run) {
  if (!plan.candidates.length) return { action: 'none', reason: 'no candidates this week' };
  return fileListCard({ title: CARD_TITLE, notes: cardNotes(plan), week: plan.week, verify: 'node scripts/catalog-gap-weekly.js --verify' }, exec);
}

/** The same one-card rule for any weekly list (uk-tour-gaps-weekly.js files its own title through it). */
function fileListCard({ title, notes, week, verify }, exec = run) {
  if (verify) notes += `\n\nVERIFY: ${verify}`;
  const brain = path.join(__dirname, '..', 'linear-brain.js');
  const open = exec('node', [brain, 'find', title, '--exact-title']);
  let existing = null;
  try { existing = JSON.parse(open.stdout.split('\n').filter((l) => !l.startsWith('[linear-request]')).join('\n') || 'null'); } catch { /* none */ }
  if (existing && existing.identifier) {
    const c = exec('node', [brain, 'update', existing.identifier, '--comment', `Update ${week}:\n\n${notes}`]);
    return { action: c.status === 0 ? 'commented' : 'comment-failed', issue: existing.identifier, status: c.status, detail: c.stderr.slice(-300) };
  }
  const c = exec('node', [brain, 'create', title, '--dispatch', '--priority', '2', '--source', 'workflow:audit-census-recall', '--model', 'sonnet',
    ...(verify ? [] : ['--no-verify', 'weekly lead list; closes with PR-EVIDENCE on the add-show land or a disposition entry, not a script check']), '--notes', notes]);
  // Exit 8: an open near-twin exists (NEAR_DUPLICATE_OPEN). Comment on it instead of failing the weekly job.
  if (c.status === 8) {
    const twin = /__BOARD_CARD_MATCH__=(BRO-\d+)/.exec(c.stdout + c.stderr);
    if (twin) {
      const u = exec('node', [brain, 'update', twin[1], '--comment', `Update ${week}:\n\n${notes}`]);
      return { action: u.status === 0 ? 'commented' : 'comment-failed', issue: twin[1], status: u.status, detail: u.stderr.slice(-300) };
    }
  }
  return { action: c.status === 0 ? 'created' : 'create-failed', status: c.status, detail: (c.stdout + c.stderr).slice(-300) };
}

module.exports = { cardNotes, fileWeeklyCard, fileListCard, CARD_TITLE };
