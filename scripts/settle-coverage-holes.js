#!/usr/bin/env node
'use strict';
/**
 * settle-coverage-holes.js (BRO-9070): settles the coverage-holes rows that used to be routed to a person with
 * "read each text" (owner 2026-12-13: the pipeline is fully automated; models settle disputes). Rules and verdicts:
 * scripts/lib/coverage-hole-settlement.js. Runs in enrich-reviews.yml every 6h, before the review-texts push.
 *
 *   node scripts/settle-coverage-holes.js [--apply] [--show=ID] [--days=120] [--recent-only] [--limit=40] [--max-usd=2]
 *                                         [--max-minutes=6] [--json=PATH]
 *
 * Shows open or opened in the last --days come first; whatever is left of --limit goes to older shows, newest opening
 * first (BRO-10475: 175 rejected reviews on older pages were outside the window, so nothing ever judged them).
 *
 * Dry run by default (votes are still cast, so a dry run costs the same model calls; nothing is written). Prints file
 * names, actions and vote counts only, never review text (public CI logs). Exit 0 even when some rows failed: the
 * failure counter on each file is what escalates (audit-coverage-holes.js --alert files a worker card after 3).
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
require('./lib/llm-usage-install'); // LLM spend meter before any client is built (BRO-5043)
const { hasHelpFlag } = require('./lib/cli-help.js');
if (hasHelpFlag(process.argv.slice(2))) {
  console.log('Usage:\n  node scripts/settle-coverage-holes.js [--apply] [--show=ID] [--days=120] [--recent-only] [--limit=40] [--max-usd=2] [--max-minutes=6] [--json=PATH]\n  Settles coverage-holes B and C (model vote), G (teaser excluded) and unqueued F (anchored re-score) rows. Dry run unless --apply.');
  process.exit(0);
}
const fs = require('fs');
const path = require('path');
const S = require('./lib/coverage-hole-settlement');

const ROOT = path.join(__dirname, '..');
const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
const APPLY = process.argv.includes('--apply');
const LIMIT = Number(arg('limit') || 40);
const MAX_USD = Number(arg('max-usd') || 2);
const MAX_MINUTES = Number(arg('max-minutes') || 6); // the enrich-reviews.yml step is killed at 8
const ALL_DAYS = 365 * 400; // every show, whatever its opening date
const { buildVoters: buildSharedVoters, castVote: castSharedVote } = require('./lib/model-vote');

/** The voters this run can use (scripts/lib/model-vote.js, shared with settle-held-out-reviews.js since BRO-9281). */
function buildVoters() { return buildSharedVoters({ maxUsd: MAX_USD }); }

function castVote(voters, prompt) { return castSharedVote(voters, prompt, S.parseVerdict); }

/**
 * The rows this run settles: rows with fewer failed attempts first (so a few rows the models keep failing on cannot
 * starve the rest of the queue under --limit), then recent shows first. `older` ({ isCurrent, openedMs }): rows of
 * shows outside the current window go after every current row, newest opening first.
 */
function pickRows(out, older = null) {
  const { unsettledRows } = require('./audit-coverage-holes');
  const shows = [...new Set([...out.B, ...out.F, ...out.G, ...(out.C || [])].map((r) => r.show))];
  const recent = new Set(out.recentShows);
  shows.sort((a, b) => Number(recent.has(b)) - Number(recent.has(a)));
  if (older) shows.sort((a, b) => Number(older.isCurrent(b)) - Number(older.isCurrent(a)) || (older.isCurrent(a) ? 0 : older.openedMs(b) - older.openedMs(a)));
  const rows = shows.flatMap((s) => unsettledRows(out, s));
  const isOld = (r) => Number(!!older && !older.isCurrent(r.show));
  return rows.map((r, i) => [r, i]).sort((a, b) => (isOld(a[0]) - isOld(b[0])) || ((a[0].settlerFailures || 0) - (b[0].settlerFailures || 0)) || (a[1] - b[1])).map(([r]) => r);
}

/** The intended edits that did not survive the write (the write guard can revert protected fields). */
function editsThatDidNotStick(filePath, edits) {
  let after;
  try { after = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return ['(unreadable after write)']; }
  return Object.entries(edits || {}).filter(([k, v]) => (after[k] ?? null) !== v).map(([k]) => k);
}

/** planRow, told whether a person or another settler already ruled on this page. */
function planFor(row, d, opts = {}) {
  const { ruledElsewhere } = require('./lib/coverage-hole-prior-rulings');
  return S.planRow(row, d, { ...opts, ruledElsewhere: row.cls === 'B' && ruledElsewhere(d, opts.now) });
}

/** Put a parked body back as the live text (the release half of quarantine-body.js). */
function restoreBody(d, nowIso) {
  require('./lib/quarantine-body').restoreReleasedBody(d, require('./lib/content-quality').classifyContentTier, nowIso);
}

async function main() {
  const { sweep } = require('./audit-coverage-holes');
  const guards = require('./lib/review-guards');
  const { isScoreable } = require('./lib/is-scoreable');
  const { markRescoreNeeded } = require('./lib/rescore-flagging');
  const { safeWriteReview } = require('./lib/review-write-guard');
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
  const showsById = new Map((Array.isArray(raw) ? raw : raw.shows || []).map((s) => [s.id, s]));

  const days = Number(arg('days') || 120);
  const startedAt = Date.now();
  const out = sweep({ days: process.argv.includes('--recent-only') ? days : Math.max(days, ALL_DAYS), only: arg('show') });
  const { isCurrentShow } = require('./lib/coverage-holes');
  const isCurrent = (id) => isCurrentShow(showsById.get(id) || {}, startedAt, days);
  const rows = pickRows(out, { isCurrent, openedMs: (id) => Date.parse((showsById.get(id) || {}).openingDate || '') || 0 });
  const allShows = [...showsById.values()];
  const { siblingProductions } = require('./lib/held-out-settlement');
  const { voters, totalUsd } = buildVoters();
  console.log(`[settle] ${rows.length} unsettled row(s) (B ${rows.filter((r) => r.cls === 'B').length}, C ${rows.filter((r) => r.cls === 'C').length}, F ${rows.filter((r) => r.cls === 'F').length}, G ${rows.filter((r) => r.cls === 'G').length}; older shows ${rows.filter((r) => !isCurrent(r.show)).length}); voters: ${voters.map((v) => v.model).join(', ') || 'none'}; ${APPLY ? 'APPLY' : 'dry run'}`);

  const results = [];
  let writeProblems = 0;
  for (const row of rows.slice(0, LIMIT)) {
    const filePath = path.join(ROOT, 'data', 'review-texts', row.file);
    let d;
    try { d = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (err) { results.push({ file: row.file, cls: row.cls, action: 'unreadable' }); continue; }
    const show = showsById.get(row.show);
    // A teaser is only dropped while the critic's full review is itself on the site; otherwise the critic would vanish.
    if (row.cls === 'G') {
      let twin = null;
      const twinPath = path.join(ROOT, 'data', 'review-texts', row.show, String(row.twin || ''));
      try { twin = JSON.parse(fs.readFileSync(twinPath, 'utf8')); } catch { /* handled below */ }
      if (!twin || guards.explainExclusion(twin, show, twinPath)) {
        results.push({ file: row.file, cls: row.cls, action: 'skipped (full review not counted)' });
        console.log(`[settle] G ${row.file}: skipped (full review not counted)`);
        continue;
      }
    }
    let plan = planFor(row, d, { scoreable: row.cls === 'F' ? isScoreable(d, show, filePath) : true });
    let votes = null;
    if (plan.needsVote) {
      if (Date.now() - startedAt > MAX_MINUTES * 6e4) { results.push({ file: row.file, cls: row.cls, action: 'deferred (time)' }); continue; }
      if (totalUsd() >= MAX_USD) { results.push({ file: row.file, cls: row.cls, action: 'deferred (spend cap)' }); continue; }
      // Under two voters no vote can reach quorum: count the failure without paying for a call.
      votes = voters.length >= 2 ? await castVote(voters, S.buildDisputePrompt(show, d, { siblings: siblingProductions(show, allShows) })) : [];
      plan = planFor(row, d, { tally: S.tallyVotes(votes) });
    }
    const next = S.applyPlan(JSON.parse(JSON.stringify(d)), plan, Date.now(), { restoreBody });
    if (plan.rescore) markRescoreNeeded(next, plan.rescore, undefined, { requeue: true });
    let action = plan.action;
    // A restore lifts the rejection only; another rule (duplicateOf, wrong show...) may still keep the file off.
    if (action === 'restore-review') {
      const still = guards.explainExclusion(next, show, filePath);
      if (still) action = `restore-review (still excluded by ${still})`;
    }
    const changed = JSON.stringify(next) !== JSON.stringify(d);
    // Enrichment runs concurrently (ship-check): if the file changed while the models voted, the vote judged an old copy.
    let moved = false;
    if (APPLY && changed && votes) {
      try { moved = S.binding(JSON.parse(fs.readFileSync(filePath, 'utf8'))) !== S.binding(d); } catch { moved = true; }
      if (moved) { action += ' [skipped: file changed during the vote]'; }
    }
    if (APPLY && changed && !moved) {
      const w = safeWriteReview(filePath, next);
      if (!w || w.wrote === false) { action += ` [write refused: ${(w && w.skipped) || 'unknown'}]`; writeProblems++; }
      else {
        const lost = editsThatDidNotStick(filePath, plan.edits);
        if (lost.length) { action += ` [write reverted: ${lost.join(', ')}]`; writeProblems++; }
      }
    }
    const tally = votes ? votes.map((v) => `${v.model}=${v.verdict || 'err'}`).join(' ') : '';
    results.push({ file: row.file, cls: row.cls, action, votes: tally || undefined });
    console.log(`[settle] ${row.cls} ${row.file}: ${action}${tally ? ` (${tally})` : ''}`);
  }
  if (rows.length > LIMIT) console.log(`[settle] ${rows.length - LIMIT} row(s) left for the next run (--limit=${LIMIT})`);
  console.log(`[settle] model spend ~$${totalUsd().toFixed(3)}`);
  if (arg('json')) fs.writeFileSync(arg('json'), JSON.stringify({ apply: APPLY, results, usd: totalUsd() }, null, 2));
  // A refused or reverted write would repeat (and re-bill) every run without ever reaching the failure counter, so it
  // turns the step red; enrich-reviews.yml's crash check reports it after the pushes.
  if (writeProblems) { console.error(`[settle] ${writeProblems} write(s) refused or reverted; see the lines above`); process.exitCode = 1; }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = results.map((r) => `- ${r.cls} ${r.file}: ${r.action}${r.votes ? ` (${r.votes})` : ''}`);
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Review disputes settled by model vote (BRO-9070)\n${lines.join('\n') || 'Nothing to settle.'}\n`); } catch { /* cosmetic */ }
  }
}

module.exports = { castVote, pickRows, planFor, restoreBody, editsThatDidNotStick };

if (require.main === module) {
  main().catch((err) => { console.error(`[settle] ${err.stack || err.message}`); process.exitCode = 1; });
}
