#!/usr/bin/env node
'use strict';
/**
 * settle-unnamed-show-reviews.js (BRO-9409): live reviews of recent shows whose saved text never names the show (the
 * opening-night checklist's fulltext-mentions-show finding) are settled by the Claude/OpenAI/Gemini vote the other
 * review-dispute settlers use, instead of asking the owner. Rules: scripts/lib/unnamed-show-settlement.js. Runs in
 * enrich-reviews.yml every 6h, after settle-live-wrong-production.
 *
 *   node scripts/settle-unnamed-show-reviews.js [--apply] [--show=ID] [--limit=100] [--max-usd=1] [--recent-days=21]
 *
 * It also settles, on every show, reviews that are not hidden but are never scored because the saved text does not print
 * the title (showNotMentioned): 157 full reviews on Dec 31 2026 that no job asked about again. These come after the live rows.
 *
 * Scope of the live rows: shows that opened in the last --recent-days days or have not opened yet (the checklist's window and a
 * margin), plus every review the daily all-shows sweep has evidence against (audit-fulltext-mentions-show-lifetime.js
 * actionableKeys). Those are flagged copies of a review the site shows through another copy; the vote reads the live copy.
 * The digest reported them and nothing could settle them, because this job only looked at new shows and skipped flagged files. Dry run by default (votes are still cast; nothing is written). Prints file names, actions and vote counts
 * only, never review text (public CI logs). Exit 1 only when a write was refused or reverted.
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
require('./lib/llm-usage-install'); // LLM spend meter before any client is built (BRO-5043)
const { hasHelpFlag } = require('./lib/cli-help.js');
if (require.main === module && hasHelpFlag(process.argv.slice(2))) {
  console.log(require('fs').readFileSync(__filename, 'utf8').split('*/')[0]);
  process.exit(0);
}
const fs = require('fs');
const path = require('path');
const S = require('./lib/unnamed-show-settlement');

const ROOT = path.join(__dirname, '..');

function inScope(show, { recentDays, now = Date.now() }) {
  if (!show) return false;
  const open = Date.parse(show.openingDate || '');
  if (!Number.isFinite(open)) return /^(upcoming|previews|open)/i.test(String(show.status || ''));
  return open >= now - recentDays * 864e5;
}

/** A vote that left a review unscored does not answer for it once it is on the site (an excerpt or a star arrived). */
const settledForSite = (d) => { const s = S.liveSettlement(d); return !!s && s.verdict !== 'kept-unscored'; };

/** `<show>::<file>` of reviews on older shows that the last all-shows sweep has evidence against. */
function sweepKeys(dataDir) {
  try {
    const k = JSON.parse(fs.readFileSync(path.join(dataDir, 'audit', 'fulltext-mentions-show-lifetime.json'), 'utf8')).actionableKeys;
    return new Set(Array.isArray(k) ? k : []);
  } catch { return new Set(); }
}

/**
 * The settler's rows: the check's violations (shipped, never names the show) on in-scope shows and the sweep's evidence rows, minus rows already
 * settled or failing MAX_FAILURES times running.
 */
function collectRows({ only = null, recentDays = 21, now = Date.now(), dataDir = path.join(ROOT, 'data') } = {}) {
  const check = require('./lib/opening-night-checks/fulltext-mentions-show.check.js');
  const { explainExclusion } = require('./lib/review-guards');
  const { laneBypasses } = require('./lib/opening-night-lane/trust-model');
  const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'shows.json'), 'utf8'));
  const shows = Array.isArray(raw) ? raw : raw.shows || [];
  const reviewsRaw = JSON.parse(fs.readFileSync(path.join(dataDir, 'reviews.json'), 'utf8'));
  const reviewsDoc = {};
  for (const r of (Array.isArray(reviewsRaw) ? reviewsRaw : reviewsRaw.reviews || [])) (reviewsDoc[r.showId] = reviewsDoc[r.showId] || []).push(r);
  const reviewTextsRoot = path.join(dataDir, 'review-texts');
  const swept = sweepKeys(dataDir);
  const sweptShows = new Set([...swept].map((k) => k.split('::')[0]));
  const rows = [];
  const stuck = [];
  let scannedShows = 0;
  let checkErrors = 0;
  for (const show of shows) {
    if (!show || !show.id || (only && show.id !== only)) continue;
    const wholeShow = !!only || inScope(show, { recentDays, now });
    if (!wholeShow && !sweptShows.has(show.id)) continue;
    scannedShows++;
    let res;
    try { res = check.run(show, { reviewsDoc, reviewTextsRoot }); } catch (err) { checkErrors++; console.error(`[settle-unnamed] check failed on ${show.id}: ${err && err.message}`); continue; }
    const isLive = (d, p) => { try { return explainExclusion(d, show, p) === null; } catch { return false; } };
    let saved = null;
    for (const v of (res && res.details && res.details.violations) || []) {
      if (!wholeShow && !swept.has(`${show.id}::${v.filename}`)) continue;
      const read = (filename) => {
        const filePath = path.join(reviewTextsRoot, show.id, filename);
        try { return { filename, filePath, data: JSON.parse(fs.readFileSync(filePath, 'utf8')) }; } catch { return null; }
      };
      const reported = read(v.filename);
      if (!reported) continue;
      // A flagged copy is never re-voted (its flag may only be waiting for the next rebuild). If the site shows another
      // copy of the same article, the vote is about that one.
      const flaggedCopy = reported.data.wrongProduction === true || reported.data.wrongShow === true;
      if (flaggedCopy && !saved) saved = fs.readdirSync(path.join(reviewTextsRoot, show.id)).filter((f) => f.endsWith('.json')).map(read).filter(Boolean);
      for (const { filename, filePath, data: d } of flaggedCopy ? S.liveCopiesOf(reported, saved, isLive) : [reported]) {
        const file = `${show.id}/${filename}`;
        if (d._locked === true || !String(d.fullText || '').trim() || settledForSite(d) || rows.some((r) => r.file === file)) continue;
        // Only reviews the rebuild includes: a duplicate sharing the shipped URL, or a file excluded for another reason,
        // is not what the site shows and must not collect a flag.
        if (!isLive(d, filePath)) continue;
        // A lane review is the opening-night lane's to rule on (trust-model.js): never voted or flagged here.
        let laneHolds = false;
        try { laneHolds = laneBypasses(d, 'wrongProduction', show); } catch { laneHolds = true; }
        if (laneHolds) continue;
        if (S.failureCount(d) >= S.MAX_FAILURES) { stuck.push({ file, failures: S.failureCount(d) }); continue; }
        rows.push({ show: show.id, file, failures: S.failureCount(d), ...(flaggedCopy ? { flaggedCopy: true } : {}) });
      }
    }
  }
  for (const show of shows) {
    if (!show || !show.id || (only && show.id !== only)) continue;
    const dir = path.join(reviewTextsRoot, show.id);
    let names;
    try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { continue; }
    for (const name of names) {
      const filePath = path.join(dir, name);
      const file = `${show.id}/${name}`;
      let d;
      try {
        const text = fs.readFileSync(filePath, 'utf8');
        // Cheap test first (~100,000 files): marked, or without a model score.
        if (!/"showNotMentioned":\s*true/.test(text) && /"llmScore":\s*\{/.test(text)) continue;
        d = JSON.parse(text);
        if (d._locked === true || !S.isUnscoredForMark(d, show, filePath)) continue;
        if (laneBypasses(d, 'wrongProduction', show)) continue; // the opening-night lane's to rule on, as above
        if (S.liveSettlement(d) && !S.votedThisShow(d)) continue; // asked, and the models did not agree it is this show
      } catch (err) { checkErrors++; console.error(`[settle-unnamed] could not judge ${file}: ${err && err.message}`); continue; }
      if (rows.some((r) => r.file === file)) continue;
      if (S.failureCount(d) >= S.MAX_FAILURES) { stuck.push({ file, failures: S.failureCount(d) }); continue; }
      // Voted, unmarked and still unscored: the page is longer than the models were shown then, so it is asked again.
      const relift = S.votedThisShow(d) && d.showNotMentioned === true;
      rows.push({ show: show.id, file, failures: S.failureCount(d), unscored: true, ...(relift ? { relift: true } : {}) });
    }
  }
  rows.sort((a, b) => (Number(!!a.unscored) - Number(!!b.unscored)) || (a.failures - b.failures) || a.file.localeCompare(b.file));
  return { rows, stuck, shows, scannedShows, checkErrors };
}

async function main() {
  const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
  const APPLY = process.argv.includes('--apply');
  const LIMIT = Number(arg('limit') || 100);
  const MAX_USD = Number(arg('max-usd') || 1);
  const { explainExclusion } = require('./lib/review-guards');
  const { safeWriteReview } = require('./lib/review-write-guard');
  const { editsThatDidNotStick } = require('./settle-coverage-holes');
  const { buildVoters, castVote } = require('./lib/model-vote');
  const { siblingProductions } = require('./lib/held-out-settlement');

  const { rows, stuck, shows, scannedShows, checkErrors } = collectRows({ only: arg('show'), recentDays: Number(arg('recent-days') || 21) });
  const showsById = Object.fromEntries(shows.filter((s) => s && s.id).map((s) => [s.id, s]));
  const { voters, totalUsd } = buildVoters({ maxUsd: MAX_USD });
  console.log(`[settle-unnamed] ${rows.filter((r) => !r.unscored).length} live review(s) never name their show, ${rows.filter((r) => r.unscored).length} unscored for the same reason (${scannedShows} show(s) checked); voters: ${voters.map((v) => v.model).join(', ') || 'none'}; ${APPLY ? 'APPLY' : 'dry run'}`);
  if (checkErrors) process.exitCode = 1; // a crashing check must not read as "nothing to settle"
  if (rows.length && voters.length < 2) {
    console.log(`::warning::[settle-unnamed] only ${voters.length} model key(s) set; a vote needs 2. Nothing settled or written.`);
    process.exitCode = 1;
  }
  for (const r of stuck) console.log(`[settle-unnamed] ${r.file}: vote failed ${r.failures}x running, left for the checklist`);

  const results = [];
  let writeProblems = 0;
  const settleOne = async (row) => {
    if (totalUsd() >= MAX_USD) { results.push({ ...row, action: 'deferred (spend cap)' }); return; }
    const filePath = path.join(ROOT, 'data', 'review-texts', row.file);
    let d;
    try { d = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { results.push({ ...row, action: 'unreadable' }); return; }
    const show = showsById[row.show];
    const r = row.relift ? { action: 'mark-lifted (voted before)', changed: true, next: { ...d, showNotMentioned: false } } : await S.settleRecord(d, {
      show, filePath, explain: explainExclusion, voterCount: voters.length, unscored: row.unscored === true,
      prompt: () => S.buildPrompt(show, d, siblingProductions(show, shows), { flaggedCopy: row.flaggedCopy }),
      castVote: (p) => castVote(voters, p, S.parseVerdict),
    });
    let action = r.action;
    if (APPLY && r.changed) {
      // The vote is about the text read above: never write it over a file that changed while the models answered.
      let same = false;
      try { same = S.binding(JSON.parse(fs.readFileSync(filePath, 'utf8'))) === S.binding(d); } catch { /* gone */ }
      if (!same) { results.push({ ...row, action: 'text changed during the vote; asked again next run' }); return; }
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
    results.push({ file: row.file, action, votes: tally || undefined });
    console.log(`[settle-unnamed] ${row.file}: ${action}${tally ? ` (${tally})` : ''}`);
  };
  // Five at a time: the workflow step has 6 minutes. Each row is its own file, read and written by one worker.
  const queue = rows.slice(0, LIMIT);
  await Promise.all(Array.from({ length: 5 }, async () => { for (let row = queue.shift(); row; row = queue.shift()) await settleOne(row); }));
  if (rows.length > LIMIT) console.log(`[settle-unnamed] ${rows.length - LIMIT} row(s) left for the next run (--limit=${LIMIT})`);
  console.log(`[settle-unnamed] model spend ~$${totalUsd().toFixed(3)}`);
  if (writeProblems) { console.error(`[settle-unnamed] ${writeProblems} write(s) refused or reverted; see the lines above`); process.exitCode = 1; }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = results.map((x) => `- ${x.file}: ${x.action}${x.votes ? ` (${x.votes})` : ''}`);
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Reviews that never name their show, settled by model vote (BRO-9409)\n${lines.join('\n') || 'Nothing to settle.'}\n`); } catch { /* cosmetic */ }
  }
}

module.exports = { collectRows, inScope };

if (require.main === module) {
  main().catch((err) => { console.error(`[settle-unnamed] ${err.stack || err.message}`); process.exitCode = 1; });
}
