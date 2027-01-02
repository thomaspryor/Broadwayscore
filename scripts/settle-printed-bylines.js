#!/usr/bin/env node
'use strict';
/**
 * settle-printed-bylines.js (BRO-10182): credit a review to the critic its own page names.
 *
 * audit-printed-byline-conflicts.js has listed these every day since BRO-6940, and nothing acted on the list: 82
 * reviews showed the wrong critic, or none, on 2026-12-28. This takes the same list (its re-creditable rows only), asks
 * the models who wrote each review without telling them the name we expect (printed-byline-conflict.js authorsAgree),
 * and stores the name when they agree. A "no" is remembered on the file, so it is not paid for daily.
 *
 *   node scripts/settle-printed-bylines.js [--apply] [--limit=60] [--max-usd=0.5] [--show=ID] [--outlet=ID]
 *
 * Dry run by default. Prints file and critic names only, never review text (public CI logs).
 * Exit 1 when fewer than two models are available, a row errored, or most questions went unanswered.
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
require('./lib/llm-usage-install');
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const path = require('path');
const { resolveReviewTextsDir } = require('./lib/review-texts-dir');
const { collectFindings, isActionable } = require('./audit-printed-byline-conflicts');
const { authorsAgree } = require('./lib/printed-byline-conflict');
const { safeWriteReview, safeRenameReview } = require('./lib/review-write-guard');
const { applyPageByline } = require('./lib/review-file-writer');
const { pool } = require('./lib/dual-model-client');

const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const today = () => new Date().toISOString().slice(0, 10);

function parseAuthor(text) {
  const m = /\{[\s\S]*\}/.exec(String(text || ''));
  try { const a = JSON.parse(m[0]); return { author: typeof a.author === 'string' ? a.author : null }; } catch { return null; }
}

function promptFor(r, show) {
  const t = String(r.fullText || '');
  return `Who wrote this theatre review of "${r.showTitle || show}" (${r.outlet || r.outletId})? Use only credits printed in the text. The playwright, director, photographer, the account that posted the page and names in menus are not the author. If the start and the end credit different people, answer null.
START: ${t.slice(0, 1500)}
...
END: ${t.slice(-900)}
Reply ONLY JSON {"author":"full name or null"}`;
}

/** Store the name, or with dryRun say whether it could be. Null when fine, else the write guard's reason. */
function store(file, r, f, dryRun) {
  if (f.unnamed) {
    const w = applyPageByline(file, r, { showId: f.show, criticName: f.printed, source: 'printed-text', dryRun });
    return w.applied ? null : w.reason || 'not-applied';
  }
  if (dryRun) return null; // the audit already dropped locked files and taken names
  const w = safeRenameReview(file, path.join(path.dirname(file), f.destFile), { newData: { ...r, criticName: f.printed, criticEnrichedFrom: 'printed-byline:models-agree' } });
  return w && w.wrote ? null : `rename-${(w && w.skipped) || 'failed'}`;
}

/**
 * Settle one corpus. A row the write guards would refuse is never asked about (nothing paid) and stays open, so it is
 * stored once whatever blocked it is gone; only the models' own "no" is remembered.
 */
async function settle({ root, voters, castVote, apply = false, limit = 60, log = console.log }) {
  const n = { open: 0, asked: 0, credited: 0, kept: 0, unanswered: 0, refused: 0, errors: 0, shows: new Set() };
  const read = (f) => JSON.parse(fs.readFileSync(path.join(root, f.show, f.file), 'utf8'));
  const label = (f) => `${f.show}/${f.file}: ${f.credited || 'nobody'} -> ${f.printed}`;
  const refuse = (f, why) => { n.refused++; log(`REFUSED    ${label(f)} (${why})`); };
  const open = collectFindings({ root }).findings.filter(isActionable);
  const work = open.filter((f) => {
    const why = store(path.join(root, f.show, f.file), read(f), f, true);
    if (why) refuse(f, why);
    return !why;
  }).slice(0, limit);
  n.open = open.length;
  n.asked = work.length;
  const results = await pool(work, 6, async (f) => {
    const file = path.join(root, f.show, f.file);
    const r = read(f);
    const votes = (await castVote(voters, promptFor(r, f.show), parseAuthor)).filter((v) => v.verdict);
    if (votes.length < 2) { n.unanswered++; log(`NO ANSWER  ${label(f)}`); return; } // asked again next run
    if (!authorsAgree(f.printed, votes.map((v) => v.verdict.author))) {
      n.kept++; log(`KEPT       ${label(f)} (models did not agree)`);
      if (apply) safeWriteReview(file, { ...r, printedBylineCheck: { name: f.printed, on: today(), agreed: false } });
      return;
    }
    const why = apply ? store(file, r, f, false) : null;
    if (why) { refuse(f, why); return; }
    n.shows.add(f.show);
    n.credited++; log(`${apply ? 'CREDITED  ' : 'WOULD     '} ${label(f)}`);
  });
  results.forEach((r, i) => { if (r && r.error) { n.errors++; log(`ERROR      ${label(work[i])} (${r.error})`); } });
  return n;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const { buildVoters, castVote } = require('./lib/model-vote');
  const { voters, totalUsd } = buildVoters({ maxUsd: Number(arg('max-usd', 0.5)), claudeMaxTokens: 200 });
  if (voters.length < 2) { console.error('fewer than two models available: nothing was asked'); process.exitCode = 1; return; }
  const n = await settle({ root: resolveReviewTextsDir(), voters, castVote, apply, limit: Number(arg('limit', 60)) });
  console.log(`${apply ? 'applied' : 'dry run'}: ${n.open} open, ${n.credited} credited, ${n.kept} kept, ${n.unanswered} unanswered, ${n.refused} refused, ${n.errors} errors, $${totalUsd().toFixed(2)}`);
  if (apply) require('./lib/flag-copies-after-naming').flagCopiesAfterNaming(n.shows);
  if (n.errors || n.unanswered > n.asked / 2) process.exitCode = 1;
}

module.exports = { parseAuthor, settle };
if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
