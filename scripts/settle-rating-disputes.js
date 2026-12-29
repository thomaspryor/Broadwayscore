#!/usr/bin/env node
'use strict';
/**
 * settle-rating-disputes.js (BRO-9400, owner 2026-12-15: nothing waits for a person). Reviews the adjudication queue
 * stopped on (autoAcceptBlocked: the LLM score keeps landing outside the critic's recorded rating) are settled by the
 * Claude/OpenAI/Gemini vote: which rating does the article print? Rules: scripts/lib/rating-vote-settlement.js.
 * Runs in enrich-reviews.yml every 6h, after the other dispute settlers.
 *
 *   node scripts/settle-rating-disputes.js [--apply] [--show=ID] [--limit=20] [--max-usd=1]
 *
 * Dry run by default (votes are cast, nothing is written). Prints file names, verdicts and vote counts only, never
 * review text (public CI logs). Exit 1 only when a write was refused.
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
require('./lib/llm-usage-install');
const { hasHelpFlag } = require('./lib/cli-help.js');
if (require.main === module && hasHelpFlag(process.argv.slice(2))) {
  console.log(require('fs').readFileSync(__filename, 'utf8').split('*/')[0]);
  process.exit(0);
}
const fs = require('fs');
const path = require('path');
const S = require('./lib/rating-vote-settlement');

const ROOT = path.join(__dirname, '..');

/** Blocked review files not yet settled for their current text and rating. */
function collectRows({ only = null, reviewDir = path.join(ROOT, 'data', 'review-texts') } = {}) {
  const rows = [];
  let scanned = 0;
  let dirs = [];
  try { dirs = fs.readdirSync(reviewDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { /* caller's guard */ }
  for (const dir of dirs) {
    if (only && dir !== only) continue;
    let names = [];
    try { names = fs.readdirSync(path.join(reviewDir, dir)).filter((f) => f.endsWith('.json') && !f.startsWith('_')); } catch { continue; }
    for (const name of names) {
      scanned++;
      const filePath = path.join(reviewDir, dir, name);
      let raw;
      try { raw = fs.readFileSync(filePath, 'utf8'); } catch { continue; }
      if (!raw.includes('"autoAcceptBlocked"')) continue; // cheap pre-filter
      let d;
      try { d = JSON.parse(raw); } catch { continue; }
      if (S.isRow(d)) rows.push({ show: dir, file: `${dir}/${name}`, failures: S.failureCount(d) });
    }
  }
  rows.sort((a, b) => (a.failures - b.failures) || a.file.localeCompare(b.file));
  return { rows, scanned };
}

async function main() {
  const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
  const APPLY = process.argv.includes('--apply');
  const LIMIT = Number(arg('limit') || 20);
  const MAX_USD = Number(arg('max-usd') || 1);
  const { buildVoters, castVote } = require('./lib/model-vote');
  const { safeWriteReview } = require('./lib/review-write-guard');
  const { assertCorpusScanned } = require('./lib/corpus-scan-guard');

  const { rows, scanned } = collectRows({ only: arg('show') });
  assertCorpusScanned(scanned, { gate: !arg('show') });
  const showsRaw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
  const titles = Object.fromEntries((Array.isArray(showsRaw) ? showsRaw : showsRaw.shows || []).filter((s) => s && s.id).map((s) => [s.id, s.title]));
  const { voters, totalUsd } = buildVoters({ maxUsd: MAX_USD });
  console.log(`[settle-ratings] ${rows.length} review(s) held on a rating dispute; voters: ${voters.map((v) => v.model).join(', ') || 'none'}; ${APPLY ? 'APPLY' : 'dry run'}`);

  let writeProblems = 0;
  const lines = [];
  for (const row of rows.slice(0, LIMIT)) {
    if (totalUsd() >= MAX_USD) { console.log(`[settle-ratings] spend cap $${MAX_USD} reached; the rest wait for the next run`); break; }
    const filePath = path.join(ROOT, 'data', 'review-texts', row.file);
    let d;
    try { d = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { continue; }
    const rec = S.recordedRating(d);
    // No vote is possible with fewer than 2 models: leave the row for a run that has them (never settle on silence).
    if (rec && voters.length < 2) { console.log(`[settle-ratings] ${row.file}: skipped (${voters.length} model key(s) set; a vote needs 2+)`); continue; }
    const votes = rec ? await castVote(voters, S.buildPrompt(d, titles[row.show]), S.parseReply) : [];
    const verdict = S.decide(d, votes);
    const tally = votes.map((v) => `${v.model}=${v.verdict ? (v.verdict.rating || 'none') : 'err'}`).join(' ');
    let action = `${verdict.result} (recorded ${rec ? rec.raw : '?'}; ${verdict.reason})`;
    if (APPLY) {
      // Re-read just before the write: another run (enrich-reviews overlaps) may have changed the file while the
      // models answered. Apply only to the text and rating the vote was about.
      let fresh = null;
      try { fresh = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { /* gone */ }
      if (!fresh || S.bindingKey(fresh) !== S.bindingKey(d) || !S.isRow(fresh)
        || JSON.stringify(S.recordedRating(fresh)) !== JSON.stringify(rec)) {
        action += ' [skipped: file changed during the vote]';
      } else {
        const next = S.applyVerdict(fresh, verdict, { votes: tally });
        const w = safeWriteReview(filePath, next);
        if (!w || w.wrote === false) { action += ` [write refused: ${(w && w.skipped) || 'unknown'}]`; writeProblems++; }
      }
    }
    console.log(`[settle-ratings] ${row.file}: ${action}${tally ? ` (${tally})` : ''}`);
    lines.push(`- ${row.file}: ${action}`);
  }
  if (rows.length > LIMIT) console.log(`[settle-ratings] ${rows.length - LIMIT} row(s) left for the next run (--limit=${LIMIT})`);
  console.log(`[settle-ratings] model spend ~$${totalUsd().toFixed(3)}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Rating disputes settled by model vote (BRO-9400)\n${lines.join('\n') || 'Nothing to settle.'}\n`); } catch { /* cosmetic */ }
  }
  if (writeProblems) { console.error(`[settle-ratings] ${writeProblems} write(s) refused`); process.exitCode = 1; }
}

module.exports = { collectRows };

if (require.main === module) {
  main().catch((err) => { console.error(`[settle-ratings] ${err.stack || err.message}`); process.exitCode = 1; });
}
