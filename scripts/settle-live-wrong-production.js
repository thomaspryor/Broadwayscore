#!/usr/bin/env node
'use strict';
/**
 * settle-live-wrong-production.js (BRO-9286): live reviews whose content check says "a different production" at too
 * low a confidence for the rebuild to act are settled by the Claude/OpenAI/Gemini vote the other review-dispute
 * settlers use (owner 2026-12-13: models settle disputes, nobody reads texts by hand). Rules and verdicts:
 * scripts/lib/live-wrong-production-settlement.js. Runs in enrich-reviews.yml every 6h, after settle-held-out-reviews.
 *
 *   node scripts/settle-live-wrong-production.js [--apply] [--show=ID] [--limit=220] [--max-usd=2.5]
 *        [--recent-days=N] [--first-check=1000] [--json=PATH]
 *   node scripts/settle-live-wrong-production.js --stuck [--alert]   rows the vote failed on 3x (no votes; the audit)
 *
 * Before the vote, up to --first-check live reviews no model has ever checked get their first content check, newest
 * text first (BRO-10082, scripts/lib/first-content-check.js); --first-check=0 turns that off.
 *
 * Scope: every show, newest opening first (BRO-10082; it was the last 90 days, which left 1,168 doubted reviews on
 * older shows live with no vote). --recent-days=N narrows it. Dry run by default (the model is still asked; nothing is
 * written). Prints file names, actions and vote counts only, never review
 * text (public CI logs). Exit 1 only when a write was refused or reverted.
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
const S = require('./lib/live-wrong-production-settlement');

const F = require('./lib/first-content-check');
// venue-write-guard-ok: show.venue is only passed to the content checker's prompt, never written

const ROOT = path.join(__dirname, '..');
// The workflow step is killed at 8 minutes. Both limits count from the start of the run, so slow reads of the corpus
// eat into them rather than adding to them, and the calls still in flight at the end have over a minute to finish.
const FIRST_CHECK_MS = 3 * 60 * 1000;
const VOTE_MS = 6.5 * 60 * 1000;
const FIRST_CHECK_CALL_MS = 45 * 1000; // the verifier's own calls have no time limit; one that hangs is tried next run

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
 * The settler's rows: live advisory wrong-production reviews in scope, fewer failed attempts first, then fresh verdicts, then newest show first.
 * @returns {{rows:Array<{show:string,file:string,failures:number}>, stuck:Array<{show:string,file:string,failures:number}>, showsById:object, shows:Array, scanned:number}}
 */
function collectRows({ only = null, recentDays = S.DEFAULT_RECENT_DAYS, all = recentDays === null, now = Date.now(), reviewDir = path.join(ROOT, 'data', 'review-texts'), showsPath = path.join(ROOT, 'data', 'shows.json') } = {}) {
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
  const { needsUrlPlaceVote, loadAcks } = require('./lib/url-place-included');
  // The reviewer acks belong to the real corpus; a fixture corpus has none.
  const urlPlaceAcks = reviewDir === path.join(ROOT, 'data', 'review-texts') ? loadAcks() : {};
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
      // BRO-10082: the content check can name another theatre and still approve the review (Jack Studio's Carol on the
      // Bridge Theatre page), so a named house that is not this show's asks the vote too.
      let venueInText = false;
      try { venueInText = !venueOnly && S.namesAnotherVenue(d, show); } catch { venueInText = false; }
      // BRO-9606: the url stages the show elsewhere (a Nottingham Playhouse review on the Donmar Sweet Charity page) but the
      // content check called it ours, and named our venue, which the text never does. Nothing else answers these.
      let urlPlace = null;
      try { urlPlace = venueOnly ? null : needsUrlPlaceVote(d, show, urlPlaceAcks, `${dir}/${name}`, new Date(now)); } catch { urlPlace = null; }
      venueMismatch = venueMismatch || venueInText || !!urlPlace;
      const articleDoubt = F.isArticleDoubt(d);
      const cvRow = !!(d.contentVerification && d.contentVerification.wrongProduction === true);
      if (venueOnly ? !venueMismatch : !(cvRow || venueMismatch || articleDoubt)) continue; // cheap pre-filter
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
      const why = S.whyNotRow(d, { live, promotion, venueMismatch, articleDoubt, laneHolds, now });
      // A row due its daily retry (BRO-9988) is still stuck until a vote lands, or the alert would clear by itself.
      if (why === 'settler-failing' || (why === null && S.failureCount(d) >= S.MAX_FAILURES)) stuck.push({ show: dir, file: `${dir}/${name}`, failures: S.failureCount(d) });
      if (why !== null) continue;
      rows.push({ show: dir, file: `${dir}/${name}`, failures: S.failureCount(d), fresh: !!urlPlace || S.freshVerdict(d, now), opening: show.openingDate || '', ...(venueMismatch ? { venueMismatch: true } : {}), ...(articleDoubt ? { articleDoubt: true } : {}), ...(urlPlace ? { urlPlace: urlPlace.replace(/-/g, ' ') } : {}), ...(venueInText ? { venueInText: String(d.contentVerification.reviewedVenue).slice(0, 120) } : {}), ...(borrowed ? { verdictFrom: dupVerdicts.source.get(name) } : {}) });
    }
  }
  // A verdict from this week goes ahead of the back catalogue: the daily sweep alarms on one that waits past 36 hours.
  rows.sort((a, b) => (a.failures - b.failures) || (Number(b.fresh) - Number(a.fresh)) || String(b.opening).localeCompare(String(a.opening)) || a.file.localeCompare(b.file));
  return { rows, stuck, shows, showsById, scanned };
}

/**
 * BRO-10082: live reviews no model has checked, newest text first. Reads every file once; the slow "is it live?" test
 * runs only until `limit` rows are found.
 * @returns {{rows:Array<{show:string,file:string}>, waiting:number}} waiting = unchecked files before the live test
 */
function collectUnchecked({ only = null, limit = Infinity, reviewDir = path.join(ROOT, 'data', 'review-texts'), showsPath = path.join(ROOT, 'data', 'shows.json') } = {}) {
  const { explainExclusion } = require('./lib/review-guards');
  const { laneBypasses } = require('./lib/opening-night-lane/trust-model');
  const raw = JSON.parse(fs.readFileSync(showsPath, 'utf8'));
  const showsById = Object.fromEntries((Array.isArray(raw) ? raw : raw.shows || []).filter((s) => s && s.id).map((s) => [s.id, s]));
  const waiting = [];
  let dirs = [];
  try { dirs = fs.readdirSync(reviewDir, { withFileTypes: true }).filter((e) => e.isDirectory() && showsById[e.name]).map((e) => e.name); } catch { /* collectRows' corpus guard reports it */ }
  for (const dir of dirs) {
    if (only && dir !== only) continue;
    const records = [];
    for (const name of fs.readdirSync(path.join(reviewDir, dir))) {
      if (!name.endsWith('.json') || name.startsWith('_')) continue;
      try { records.push([name, JSON.parse(fs.readFileSync(path.join(reviewDir, dir, name), 'utf8'))]); } catch { continue; }
    }
    // BRO-9511: a duplicate copy's doubt already sends the kept copy to the vote; a first check would hide it.
    const borrows = duplicateCopyVerdicts(records.filter(([, d]) => d));
    for (const [name, d] of records) {
      if (F.needsFirstCheck(d) && !borrows.has(name)) waiting.push({ show: dir, file: `${dir}/${name}`, at: F.arrivedAt(d) });
    }
  }
  waiting.sort((a, b) => b.at - a.at || a.file.localeCompare(b.file));
  const rows = [];
  for (const w of waiting) {
    if (rows.length >= limit) break;
    const filePath = path.join(reviewDir, w.file);
    try {
      const d = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const show = showsById[w.show];
      if (explainExclusion(d, show, filePath) !== null || laneBypasses(d, 'wrongProduction', show)) continue;
    } catch { continue; }
    rows.push({ show: w.show, file: w.file });
  }
  return { rows, waiting: waiting.length };
}

/** Run the first checks, a few at a time, until the rows or the time run out. Counts only; never review text. */
async function runFirstChecks({ rows, showsById, apply, verify, write, reviewDir = path.join(ROOT, 'data', 'review-texts'), stop = Date.now() + FIRST_CHECK_MS, workers = 16, callMs = FIRST_CHECK_CALL_MS, now = () => Date.now() }) {
  const { verifierExcerpt } = require('./lib/excerpt-fields');
  const { resolveCvMarket } = require('./lib/content-verifier');
  const { isLongRunningProduction } = require('./lib/long-runner-registry');
  const out = { checked: 0, doubted: 0, unanswered: 0, refused: 0, refusals: [] };
  let next = 0;
  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < rows.length && now() < stop) {
      const row = rows[next++];
      const filePath = path.join(reviewDir, row.file);
      const show = showsById[row.show];
      try {
        const d = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        let timer;
        const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), callMs); });
        const result = await Promise.race([late, verify({
          scrapedText: d.fullText, excerpt: verifierExcerpt(d), showTitle: show.title, outletName: d.outlet || d.outletId || '',
          criticName: d.criticName || '', openingDate: show.openingDate || '', publishDate: d.publishDate || '', venue: show.venue || '',
          market: resolveCvMarket(show), show, isLongRunningProduction: isLongRunningProduction(show), url: d.url || '',
        })]).finally(() => clearTimeout(timer));
        const record = F.firstCheckRecord(result, now(), d.fullText);
        if (!record) { out.unanswered++; continue; }
        if (apply) {
          const w = write(filePath, { ...d, contentVerification: record });
          if (!w || w.wrote === false) { out.refused++; out.refusals.push(`${row.file} (${(w && w.skipped) || 'unknown'})`); continue; }
        }
        out.checked++;
        if (F.isDoubt(result)) out.doubted++;
      } catch { out.unanswered++; }
    }
  }));
  return out;
}

async function main() {
  const startedAt = Date.now();
  const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
  const APPLY = process.argv.includes('--apply');
  const LIMIT = Number(arg('limit') || 220);
  const MAX_USD = Number(arg('max-usd') || 2.5);
  const RECENT = arg('recent-days') === null || process.argv.includes('--all') ? S.DEFAULT_RECENT_DAYS : Number(arg('recent-days'));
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
    const { stuck, scanned } = collectRows({ only: arg('show'), recentDays: RECENT });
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

  let writeProblems = 0;
  const FIRST = arg('first-check') === null ? 1000 : Number(arg('first-check'));
  if (FIRST > 0) {
    const un = collectUnchecked({ only: arg('show'), limit: FIRST });
    const rawShows = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
    const { verifyContent } = require('./lib/content-verifier');
    // The verifier logs its reasoning about each text; public CI logs get the counts only.
    const log = console.log;
    console.log = () => {};
    let r;
    try {
      r = await runFirstChecks({ rows: un.rows, showsById: Object.fromEntries((rawShows.shows || rawShows).map((s) => [s.id, s])), apply: APPLY, verify: verifyContent, write: safeWriteReview, stop: startedAt + FIRST_CHECK_MS });
    } finally { console.log = log; }
    console.log(`[settle-live-wp] first content check: ${r.checked} checked, ${r.doubted} doubted, ${r.unanswered} unanswered, ${r.refused} write(s) refused; about ${Math.max(0, un.waiting - r.checked)} unchecked file(s) left`);
    for (const x of r.refusals) console.log(`[settle-live-wp] first check not written: ${x}`);
    writeProblems += r.refused;
  }

  const { rows, shows, showsById, scanned } = collectRows({ only: arg('show'), recentDays: RECENT });
  assertCorpusScanned(scanned, { gate: !arg('show') }); // an empty corpus must not read as "nothing to settle"
  const { voters, totalUsd } = buildVoters({ maxUsd: MAX_USD });
  console.log(`[settle-live-wp] ${rows.length} live review(s) the content check or the URL's venue called another production; voters: ${voters.map((v) => v.model).join(', ') || 'none'}; ${APPLY ? 'APPLY' : 'dry run'}`);

  const results = [];
  const stopVotes = startedAt + VOTE_MS;
  // Four at a time (BRO-10082): one run of the first content check raises about 120 doubts, and 90 votes one by one took
  // 3 minutes, so the line grew. Each row is its own file.
  const queue = rows.slice(0, LIMIT);
  const voteNext = async () => { while (queue.length) {
    if (Date.now() >= stopVotes) { console.log(`[settle-live-wp] time is up after ${results.length} vote(s); the rest wait for the next run`); queue.length = 0; return; }
    const row = queue.shift();
    if (totalUsd() >= MAX_USD) { results.push({ ...row, action: 'deferred (spend cap)' }); continue; }
    const filePath = path.join(ROOT, 'data', 'review-texts', row.file);
    let d;
    try { d = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { results.push({ ...row, action: 'unreadable' }); continue; }
    const show = showsById[row.show];
    const r = await S.settleRecord(d, {
      show, filePath, explain: explainExclusion, voterCount: voters.length, venueRow: !!row.venueMismatch, articleDoubt: !!row.articleDoubt, urlPlace: row.urlPlace || null,
      ...(row.verdictFrom ? { doubted: true } : {}), // the doubt is on the same-url duplicate (BRO-9511)
      prompt: () => S.buildPrompt(show, d, siblingProductions(show, shows), S.promptContext(row, () => venueNamed(d, show))),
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
    const tally = r.votes ? r.votes.map((v) => `${v.model}=${v.verdict || `err${v.error ? `[${v.error}]` : ''}`}`).join(' ') : '';
    results.push({ file: row.file, action, votes: tally || undefined, ...(row.verdictFrom ? { verdictFrom: row.verdictFrom } : {}) });
    console.log(`[settle-live-wp] ${row.file}: ${action}${tally ? ` (${tally})` : ''}${row.verdictFrom ? ` [content-check verdict from duplicate ${row.verdictFrom}]` : ''}`);
  } };
  await Promise.all(Array.from({ length: 4 }, voteNext));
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

module.exports = { collectRows, collectUnchecked, runFirstChecks, inScope, duplicateCopyVerdicts };

if (require.main === module) {
  main().catch((err) => { console.error(`[settle-live-wp] ${err.stack || err.message}`); process.exitCode = 1; })
    .finally(() => process.exit(process.exitCode || 0)); // a hung call's open socket must not hold the step to its kill time
}
