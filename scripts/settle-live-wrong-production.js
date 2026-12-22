#!/usr/bin/env node
'use strict';
/**
 * settle-live-wrong-production.js (BRO-9286): live reviews whose content check says "a different production" at too
 * low a confidence for the rebuild to act are settled by the Claude/OpenAI/Gemini vote the other review-dispute
 * settlers use (owner 2026-12-13: models settle disputes, nobody reads texts by hand). Rules and verdicts:
 * scripts/lib/live-wrong-production-settlement.js. Runs in enrich-reviews.yml every 6h, after settle-held-out-reviews.
 *
 *   node scripts/settle-live-wrong-production.js [--apply] [--show=ID] [--limit=30] [--max-usd=2]
 *        [--recent-days=90] [--all] [--json=PATH]
 *   node scripts/settle-live-wrong-production.js --stuck [--alert]   rows the vote failed on 3x (no votes; the audit)
 *
 * Scope: shows that opened in the last --recent-days days, or have not opened yet (--all: every show). Dry run by
 * default (votes are still cast; nothing is written). Prints file names, actions and vote counts only, never review
 * text (public CI logs). Exit 1 only when a write was refused or reverted.
 */
require('./lib/llm-usage-install'); // LLM spend meter before any client is built (BRO-5043)
const { hasHelpFlag } = require('./lib/cli-help.js');
if (require.main === module && hasHelpFlag(process.argv.slice(2))) {
  console.log(require('fs').readFileSync(__filename, 'utf8').split('*/')[0]);
  process.exit(0);
}
const fs = require('fs');
const path = require('path');
const S = require('./lib/live-wrong-production-settlement');

const ROOT = path.join(__dirname, '..');

// inScope lives in the pure lib so the lifetime sweep reads the same scope (BRO-7894).
const { inScope } = S;

/**
 * BRO-9511: kept-copy filename -> the contentVerification of a same-url duplicate copy (duplicateOf names the kept
 * copy) that says another production. `.source` maps the kept copy to that duplicate's filename.
 * @param {Array<[string, object]>} records [filename, record] pairs of one show directory
 */
function duplicateCopyVerdicts(records) {
  const out = new Map();
  out.source = new Map();
  const byName = new Map(records);
  for (const [name, d] of records) {
    const target = typeof d.duplicateOf === 'string' ? d.duplicateOf : '';
    const cv = d.contentVerification;
    if (!target || target === name || !cv || cv.wrongProduction !== true) continue;
    const kept = byName.get(target);
    if (!kept || kept.url !== d.url || out.has(target)) continue;
    out.set(target, cv);
    out.source.set(target, name);
  }
  return out;
}

/**
 * The settler's rows: live advisory wrong-production reviews in scope, fewer failed attempts first, newest show first.
 * @returns {{rows:Array<{show:string,file:string,failures:number}>, stuck:Array<{show:string,file:string,failures:number}>, showsById:object, shows:Array, scanned:number}}
 */
function collectRows({ only = null, recentDays = S.DEFAULT_RECENT_DAYS, all = false, now = Date.now(), reviewDir = path.join(ROOT, 'data', 'review-texts'), showsPath = path.join(ROOT, 'data', 'shows.json') } = {}) {
  const { explainExclusion } = require('./lib/review-guards');
  const { cvWrongProductionPromotion } = require('./lib/cv-wrongproduction-promotion');
  const { hasStrongDifferentShowSignal } = require('./lib/review-guards');
  const { laneBypasses } = require('./lib/opening-night-lane/trust-model');
  const raw = JSON.parse(fs.readFileSync(showsPath, 'utf8'));
  const shows = Array.isArray(raw) ? raw : raw.shows || [];
  const showsById = Object.fromEntries(shows.filter((s) => s && s.id).map((s) => [s.id, s]));
  const rows = [];
  const stuck = [];
  let scanned = 0;
  let dirs = [];
  try { dirs = fs.readdirSync(reviewDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { /* empty corpus: caller's guard */ }
  const { isVenueMismatch } = require('./lib/review-guards');
  for (const dir of dirs) {
    if (only && dir !== only) continue;
    const show = showsById[dir];
    if (!show) continue;
    // BRO-9400: venue-url-mismatch rows are settled for every West End / Off-West End show, whatever its date (the
    // rebuild re-flags them on every run, so an old show's row is as stuck as a new one's).
    // BRO-7894: an out-of-scope show is still read: a review whose verdict was stamped in the last
    // FRESH_VERDICT_DAYS is a row too (S.rowInScope), so a re-verified older review gets its vote.
    const showScoped = !!only || inScope(show, { recentDays, all, now });
    const weVenue = show.category === 'west-end' || show.category === 'off-west-end';
    let names = [];
    try { names = fs.readdirSync(path.join(reviewDir, dir)).filter((f) => f.endsWith('.json') && !f.startsWith('_')).sort(); } catch { continue; }
    const records = [];
    for (const name of names) {
      scanned++;
      let rec;
      try { rec = JSON.parse(fs.readFileSync(path.join(reviewDir, dir, name), 'utf8')); } catch { continue; }
      if (rec) records.push([name, rec]);
    }
    const dupVerdicts = duplicateCopyVerdicts(records);
    for (const [name, raw] of records) {
      const filePath = path.join(reviewDir, dir, name);
      // BRO-9511: a kept copy never content-checked borrows the wrong-production verdict of its same-url duplicate
      // copy (a byline rename can leave the checked copy as the duplicate), so the vote judges the copy that ships.
      // Resolved BEFORE the scope test so a fresh duplicate verdict on an older show reaches its kept copy (BRO-7894).
      const candidate = !raw.contentVerification ? dupVerdicts.get(name) : null;
      const effective = candidate ? { ...raw, contentVerification: candidate } : raw;
      const venueOnly = !showScoped && !S.rowInScope(show, effective, { recentDays, all, now });
      if (venueOnly && !weVenue) continue;
      const borrowed = candidate && !venueOnly ? candidate : null;
      const d = borrowed ? effective : raw;
      let venueMismatch = false;
      try { venueMismatch = !!(d.url && isVenueMismatch(d.url, show.venue, show.category || 'broadway').isMismatch); } catch { venueMismatch = false; }
      const cvRow = !!(d.contentVerification && d.contentVerification.wrongProduction === true);
      if (venueOnly ? !venueMismatch : !(cvRow || venueMismatch)) continue; // cheap pre-filter
      let live = false;
      try { live = explainExclusion(d, show, filePath) === null; } catch { live = false; }
      let promotion = null;
      // Same inputs the rebuild's CV pre-pass hands it (rebuild-all-reviews.js laneHolds / cvLowButStrong), so a lane
      // review comes back reason 'lane' and is never voted on.
      const cv = d.contentVerification || {};
      const cvLowButStrong = cv.confidence === 'low' && hasStrongDifferentShowSignal(cv.issues, cv.reasoning);
      let laneHolds = false;
      try { laneHolds = laneBypasses(d, 'wrongProduction', show); } catch { laneHolds = true; }
      try { promotion = S.rebuildEffectivePromotion(d, cvWrongProductionPromotion(d, show, { cvLowButStrong, laneHolds }), cvLowButStrong); } catch { promotion = null; }
      // The rebuild never sees a borrowed verdict (it reads the kept copy's own fields), so it stays advisory there.
      if (borrowed && promotion && promotion.promote) promotion = { promote: false, reason: 'cv-advisory' };
      const why = S.whyNotRow(d, { live, promotion, venueMismatch, laneHolds, now });
      if (why === 'settler-failing') stuck.push({ show: dir, file: `${dir}/${name}`, failures: S.failureCount(d) });
      if (why !== null) continue;
      rows.push({ show: dir, file: `${dir}/${name}`, failures: S.failureCount(d), opening: show.openingDate || '', ...(venueMismatch ? { venueMismatch: true } : {}), ...(borrowed ? { verdictFrom: dupVerdicts.source.get(name) } : {}) });
    }
  }
  rows.sort((a, b) => (a.failures - b.failures) || String(b.opening).localeCompare(String(a.opening)) || a.file.localeCompare(b.file));
  return { rows, stuck, shows, showsById, scanned };
}

async function main() {
  const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
  const APPLY = process.argv.includes('--apply');
  const LIMIT = Number(arg('limit') || 30);
  const MAX_USD = Number(arg('max-usd') || 2);
  const { explainExclusion } = require('./lib/review-guards');
  const { safeWriteReview } = require('./lib/review-write-guard');
  const { editsThatDidNotStick } = require('./settle-coverage-holes');
  const { buildVoters, castVote } = require('./lib/model-vote');
  const { siblingProductions } = require('./lib/held-out-settlement');
  const { assertCorpusScanned } = require('./lib/corpus-scan-guard');
  const { isVenueMismatch } = require('./lib/review-guards');
  const venueNamed = (d, show) => {
    try { return isVenueMismatch(d.url, show.venue, show.category || 'broadway').reason || 'another venue'; } catch { return 'another venue'; }
  };
  if (process.argv.includes('--stuck')) {
    // Audit mode (check-corpus-drift.yml): no votes, only the rows the settler keeps failing on. Exit 0 once it ran.
    const { stuck, scanned } = collectRows({ only: arg('show'), recentDays: Number(arg('recent-days') || S.DEFAULT_RECENT_DAYS), all: process.argv.includes('--all') });
    assertCorpusScanned(scanned, { gate: !arg('show') });
    console.log(`[settle-live-wp] ${stuck.length} live review(s) the model vote keeps failing on`);
    for (const r of stuck) console.log(`  ${r.file}  (vote failed ${r.failures}x)`);
    if (process.argv.includes('--alert') && !arg('show')) {
      const { routeAuditDecisions } = require('./lib/audit-alert');
      await routeAuditDecisions(S.decideStuckAlert({ scanned, rows: stuck }), 'settle-live-wrong-production')
        .catch((e) => { console.error(`alert routing failed: ${e && e.message}`); });
    }
    return;
  }

  const { rows, shows, showsById, scanned } = collectRows({ only: arg('show'), recentDays: Number(arg('recent-days') || S.DEFAULT_RECENT_DAYS), all: process.argv.includes('--all') });
  assertCorpusScanned(scanned, { gate: !arg('show') }); // an empty corpus must not read as "nothing to settle"
  const { voters, totalUsd } = buildVoters({ maxUsd: MAX_USD });
  console.log(`[settle-live-wp] ${rows.length} live review(s) the content check or the URL's venue called another production; voters: ${voters.map((v) => v.model).join(', ') || 'none'}; ${APPLY ? 'APPLY' : 'dry run'}`);

  const results = [];
  let writeProblems = 0;
  for (const row of rows.slice(0, LIMIT)) {
    if (totalUsd() >= MAX_USD) { results.push({ ...row, action: 'deferred (spend cap)' }); continue; }
    const filePath = path.join(ROOT, 'data', 'review-texts', row.file);
    let d;
    try { d = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { results.push({ ...row, action: 'unreadable' }); continue; }
    const show = showsById[row.show];
    const r = await S.settleRecord(d, {
      show, filePath, explain: explainExclusion, voterCount: voters.length, venueRow: !!row.venueMismatch,
      prompt: () => S.buildPrompt(show, d, siblingProductions(show, shows), { venueMismatch: row.venueMismatch ? venueNamed(d, show) : null }),
      castVote: (p) => castVote(voters, p, S.parseVerdict),
    });
    let action = r.action;
    if (APPLY && r.changed) {
      const w = safeWriteReview(filePath, r.next);
      if (!w || w.wrote === false) { action += ` [write refused: ${(w && w.skipped) || 'unknown'}]`; writeProblems++; }
      else {
        const intended = Object.fromEntries(Object.keys(r.next).filter((k) => JSON.stringify(r.next[k]) !== JSON.stringify(d[k]) && (r.next[k] === null || typeof r.next[k] !== 'object')).map((k) => [k, r.next[k]]));
        const lost = editsThatDidNotStick(filePath, intended);
        try {
          const back = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          if (JSON.stringify(back[S.STAMP]) !== JSON.stringify(r.next[S.STAMP])) lost.push(S.STAMP);
        } catch { lost.push(`${S.STAMP} (unreadable after write)`); }
        if (lost.length) { action += ` [write reverted: ${lost.join(', ')}]`; writeProblems++; }
      }
    }
    const tally = r.votes ? r.votes.map((v) => `${v.model}=${v.verdict || 'err'}`).join(' ') : '';
    results.push({ file: row.file, action, votes: tally || undefined, ...(row.verdictFrom ? { verdictFrom: row.verdictFrom } : {}) });
    console.log(`[settle-live-wp] ${row.file}: ${action}${tally ? ` (${tally})` : ''}${row.verdictFrom ? ` [content-check verdict from duplicate ${row.verdictFrom}]` : ''}`);
  }
  if (rows.length > LIMIT) console.log(`[settle-live-wp] ${rows.length - LIMIT} row(s) left for the next run (--limit=${LIMIT})`);
  console.log(`[settle-live-wp] model spend ~$${totalUsd().toFixed(3)}`);
  const reportPath = arg('json'); // a run report, never a review file
  if (reportPath) fs.writeFileSync(reportPath, JSON.stringify({ apply: APPLY, results, usd: totalUsd() }, null, 2));
  if (writeProblems) { console.error(`[settle-live-wp] ${writeProblems} write(s) refused or reverted; see the lines above`); process.exitCode = 1; }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = results.map((x) => `- ${x.file}: ${x.action}${x.votes ? ` (${x.votes})` : ''}`);
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Live wrong-production reviews settled by model vote (BRO-9286)\n${lines.join('\n') || 'Nothing to settle.'}\n`); } catch { /* cosmetic */ }
  }
}

module.exports = { collectRows, inScope, duplicateCopyVerdicts };

if (require.main === module) {
  main().catch((err) => { console.error(`[settle-live-wp] ${err.stack || err.message}`); process.exitCode = 1; });
}
