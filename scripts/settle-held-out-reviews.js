#!/usr/bin/env node
'use strict';
/**
 * settle-held-out-reviews.js (BRO-9281): settles the two review queues that used to end in "Read each text" for a
 * worker, by the same Claude/OpenAI/Gemini vote as settle-coverage-holes.js (owner 2026-12-13: the pipeline is fully
 * automated; models settle disputes, nobody reads them by hand).
 *   X  contradicted cross-show URL flags   (audit-cross-show-url-flags.js)
 *   H  the held-out review queue           (audit-excluded-with-own-show-evidence.js --queue)
 *   M  own-run reviews a blanket rule hides (lib/own-run-holds.js, BRO-10085; date-guard holds that name the theatre, BRO-10532)
 * Rules and verdicts: scripts/lib/held-out-settlement.js. Runs in enrich-reviews.yml every 6h, after the coverage-holes
 * settler and before the review-texts push.
 *
 *   node scripts/settle-held-out-reviews.js [--apply] [--show=ID] [--limit=30] [--max-usd=2] [--recent-days=N] [--date-guard-only] [--json=PATH]
 *
 * Dry run by default (votes are still cast; nothing is written). Prints file names, rules, actions and vote counts
 * only, never review text (public CI logs). Exit 1 only when a write was refused or reverted; failed votes are counted
 * on each file and reach a worker card after 3 (the audits' --alert), which fixes the settler.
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
const S = require('./lib/held-out-settlement');

const ROOT = path.join(__dirname, '..');
/** Every show by default (BRO-10475): reviews found while filling in older shows were never voted on under the old 45-day window. */
const ALL_DAYS = 365 * 400;
const openedMs = (show) => Date.parse((show && show.openingDate) || '') || 0;

/** X rows (not kept by hand, no live verdict), then H rows not already in X. Fewer failed attempts first. */
function collectRows({ only, recentDays }) {
  const { scanCrossShowUrlFlags } = require('./audit-cross-show-url-flags');
  const { collectHeldOutQueue } = require('./audit-excluded-with-own-show-evidence');
  const { listShowDirs } = require('./lib/list-show-dirs');
  const reviewDir = path.join(ROOT, 'data', 'review-texts');
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
  const shows = Array.isArray(raw) ? raw : raw.shows || [];
  const showsById = Object.fromEntries(shows.map((s) => [s.id, s]));
  const x = scanCrossShowUrlFlags({ root: reviewDir, onlyShows: only ? new Set([only]) : null });
  const showDirs = listShowDirs(reviewDir, { silent: true });
  const h = collectHeldOutQueue({ showsById, showDirs, reviewDir, only, recentDays });
  const xRows = x.suspects.filter((s) => !s.reviewed && !s.settled)
    .map((s) => ({ cls: 'X', show: s.show, file: s.file, settlerFailures: s.settlerFailures || 0 }));
  // Every cross-show suspect, also one kept by hand or already voted on, stays out of H: a second, independent vote
  // must not undo a hold (a split or a hand keep) the cross-show class already made.
  const seen = new Set(x.suspects.map((s) => s.file));
  const hRows = h.map((r) => ({ cls: 'H', show: r.showId, file: `${r.showId}/${r.file}`, settlerFailures: r.settlerFailures || 0 }))
    .filter((r) => !seen.has(r.file))
    // A date-guard hold is asked only through class M, which has its own vetoes (BRO-10532).
    .filter((r) => !isDateGuardRow(r, reviewDir))
    // Every age is queued (BRO-10475), so recent openings go first: an older backlog must not use up the run.
    .sort((p, q) => openedMs(showsById[q.show]) - openedMs(showsById[p.show]));
  for (const r of hRows) seen.add(r.file);
  const mRows = collectOwnRunRows({ shows, showsById, showDirs, reviewDir, only, liveUrls: readLiveUrls() }).filter((r) => !seen.has(r.file));
  return { rows: orderRows(xRows, hRows, mRows), shows, showsById, scanned: x.scanned, showDirs: showDirs.length };
}

/** canonical article link -> ids of the shows it is live on (reviews.json). */
function readLiveUrls(file = path.join(ROOT, 'data', 'reviews.json')) {
  const { canonicalArticleKey } = require('./lib/review-normalization');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const live = new Map();
  for (const r of Array.isArray(raw) ? raw : raw.reviews || []) {
    const key = r.url ? canonicalArticleKey(r.url) : null;
    if (key) live.set(key, [...(live.get(key) || []), r.showId]);
  }
  return live;
}

/**
 * BRO-10532: a date-guard hold that is another listed run's review: the link is already live on another show, or a
 * production of the same title was running when it was published.
 */
function belongsElsewhere(d, show, shows, liveUrls) {
  const { canonicalArticleKey } = require('./lib/review-normalization');
  const key = d.url ? canonicalArticleKey(d.url) : null;
  if (key && (liveUrls.get(key) || []).some((id) => id !== show.id)) return true;
  const { isReviewWithinOwnProductionWindow } = require('./lib/review-guards');
  return S.siblingProductions(show, shows, Infinity).some((o) => isReviewWithinOwnProductionWindow(o, d.publishDate));
}

/** Class M (BRO-10085): every stored article a blanket rule hides although it names this run's theatre or cast. */
function collectOwnRunRows({ shows, showsById, showDirs, reviewDir, only, liveUrls = new Map() }) {
  const { ownRunHold, explainWithMarketGate } = require('./lib/own-run-holds');
  const { humanClearsWrongProduction } = require('./lib/review-guards');
  const { fabricatedFlagClearDecision } = require('./lib/gap-acceptance');
  const rows = [];
  for (const id of showDirs) {
    const show = showsById[id];
    if (!show || (only && id !== only)) continue;
    for (const f of fs.readdirSync(path.join(reviewDir, id))) {
      if (!f.endsWith('.json')) continue;
      const file = path.join(reviewDir, id, f);
      let d;
      try { d = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
      if (!d || String(d.fullText || '').length < 1000 || humanClearsWrongProduction(d)) continue;
      if (S.CLASSES.some((c) => S.liveSettlement(d, c))) continue; // already voted on this text
      if (S.failureCount(d, 'M') >= S.MAX_FAILURES * 3) continue; // three days of failed votes on this text: stop paying for it
      const hold = ownRunHold(d, show, explainWithMarketGate(d, show, file), file);
      if (hold === 'dateGuard' && belongsElsewhere(d, show, shows, liveUrls)) continue;
      // An invented row also needs its byline proven, not only its production (the BRO-7171 identity gate).
      if (hold === 'fabricatedEntry' && !fabricatedFlagClearDecision({ filePath: file, preDiscovery: d, fetchedText: d.fullText, url: d.url, llmVerified: true }).clear) continue;
      if (hold) rows.push({ cls: 'M', show: id, file: `${id}/${f}`, settlerFailures: S.failureCount(d, 'M') });
    }
  }
  return rows;
}

/**
 * Fewer failed attempts first; within that, the queues alternate, so a backlog in one never uses the whole per-run
 * limit while recent reviews in the other wait.
 */
function orderRows(...queues) {
  const all = queues.flatMap((rows, q) => rows.map((r, i) => ({ r, i, q })));
  return all.sort((a, b) => (a.r.settlerFailures - b.r.settlerFailures) || (a.i - b.i) || (a.q - b.q)).map((e) => e.r);
}

const isDateGuardRow = (row, reviewDir = path.join(ROOT, 'data', 'review-texts')) => {
  try { return require('./lib/own-run-holds').isDateGuardHold(JSON.parse(fs.readFileSync(path.join(reviewDir, row.file), 'utf8'))); } catch { return false; }
};

/** The file of this outlet that already shows d's link (BRO-9183), or null. `shown(rec, file)`: does the site include it? */
function shownTwin(d, file, showDir, shown) {
  const { findShowSameUrlLiveGroups } = require('./lib/same-url-live-groups');
  const { canonicalArticleKey } = require('./lib/review-normalization');
  let key = null;
  try { key = d && d.url ? canonicalArticleKey(d.url) : null; } catch { /* not a link */ }
  if (!key) return null;
  for (const g of findShowSameUrlLiveGroups(showDir, { minMembers: 1 })) {
    if (g.key !== key) continue;
    for (const m of g.members) {
      if (m.file === file || m.outletId !== d.outletId) continue;
      if (shown(JSON.parse(fs.readFileSync(path.join(showDir, m.file), 'utf8')), path.join(showDir, m.file))) return m.file;
    }
  }
  return null;
}

async function main() {
  const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
  const APPLY = process.argv.includes('--apply');
  const LIMIT = Number(arg('limit') || 30);
  const DATE_GUARD_ONLY = process.argv.includes('--date-guard-only');
  const MAX_USD = Number(arg('max-usd') || 2);
  const { explainForVote } = require('./lib/own-run-holds'); // explainExclusion plus the market gates of the rebuild and the data check
  const { hasValidScore } = require('./lib/review-guards');
  const { safeWriteReview } = require('./lib/review-write-guard');
  const { editsThatDidNotStick } = require('./settle-coverage-holes');
  const { buildVoters, castVote } = require('./lib/model-vote');
  const { assertCorpusScanned } = require('./lib/corpus-scan-guard');

  const collected = collectRows({ only: arg('show'), recentDays: Number(arg('recent-days') || ALL_DAYS) });
  const { shows, showsById, scanned } = collected;
  const rows = DATE_GUARD_ONLY ? collected.rows.filter((r) => isDateGuardRow(r)) : collected.rows;
  assertCorpusScanned(scanned, { gate: !arg('show') }); // an empty corpus must not read as "nothing to settle"
  const { voters, totalUsd } = buildVoters({ maxUsd: MAX_USD });
  console.log(`[settle-held-out] ${rows.length} row(s) (cross-show ${rows.filter((r) => r.cls === 'X').length}, held-out ${rows.filter((r) => r.cls === 'H').length}, own-run ${rows.filter((r) => r.cls === 'M').length}); voters: ${voters.map((v) => v.model).join(', ') || 'none'}; ${APPLY ? 'APPLY' : 'dry run'}`);

  const results = [];
  let writeProblems = 0;
  for (const row of rows.slice(0, LIMIT)) {
    if (totalUsd() >= MAX_USD) { results.push({ ...row, action: 'deferred (spend cap)' }); continue; }
    const filePath = path.join(ROOT, 'data', 'review-texts', row.file);
    let d;
    try { d = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { results.push({ ...row, action: 'unreadable' }); continue; }
    const show = showsById[row.show];
    const twin = shownTwin(d, path.basename(filePath), path.dirname(filePath), (rec, file) => hasValidScore(rec) && !explainForVote(rec, show, file));
    const r = twin ? { action: `kept: ${twin} already shows this link`, changed: true, next: S.copyOfShown(d, row.cls, twin) } : await S.settleRecord(row, d, {
      show, filePath, explain: explainForVote, voterCount: voters.length,
      prompt: () => S.buildPrompt(show, d, S.siblingProductions(show, shows)),
      castVote: (p) => castVote(voters, p, S.parseVerdict),
    });
    let action = r.action;
    if (APPLY && r.changed) {
      const w = safeWriteReview(filePath, r.next);
      if (!w || w.wrote === false) { action += ` [write refused: ${(w && w.skipped) || 'unknown'}]`; writeProblems++; }
      else {
        const intended = Object.fromEntries(Object.keys(r.next).filter((k) => JSON.stringify(r.next[k]) !== JSON.stringify(d[k]) && (r.next[k] === null || typeof r.next[k] !== 'object')).map((k) => [k, r.next[k]]));
        const lost = editsThatDidNotStick(filePath, intended);
        // The stamp is an object, so the check above skips it; a dropped stamp would re-bill this row every run.
        try {
          const back = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          const want = r.next[S.STAMP] && r.next[S.STAMP][row.cls];
          const got = back[S.STAMP] && back[S.STAMP][row.cls];
          if (want && JSON.stringify(got) !== JSON.stringify(want)) lost.push(`${S.STAMP}.${row.cls}`);
        } catch { lost.push(`${S.STAMP} (unreadable after write)`); }
        if (lost.length) { action += ` [write reverted: ${lost.join(', ')}]`; writeProblems++; }
      }
    }
    const tally = r.votes ? r.votes.map((v) => `${v.model}=${v.verdict || `err${v.error ? `[${String(v.error).slice(0, 60)}]` : ''}`}`).join(' ') : '';
    results.push({ file: row.file, cls: row.cls, action, votes: tally || undefined });
    console.log(`[settle-held-out] ${row.cls} ${row.file}: ${action}${tally ? ` (${tally})` : ''}`);
  }
  const kinds = {};
  for (const x of results) { const k = String(x.action).split(/[ (]/)[0]; kinds[k] = (kinds[k] || 0) + 1; }
  console.log(`[settle-held-out] summary: ${Object.entries(kinds).map(([k, n]) => `${k} ${n}`).join(', ') || 'nothing to settle'}`);
  if (rows.length > LIMIT) console.log(`[settle-held-out] ${rows.length - LIMIT} row(s) left for the next run (--limit=${LIMIT})`);
  console.log(`[settle-held-out] model spend ~$${totalUsd().toFixed(3)}`);
  const reportPath = (process.argv.find((v) => v.startsWith('--json=')) || '').slice(7); // a run report, never a review file
  if (reportPath) fs.writeFileSync(reportPath, JSON.stringify({ apply: APPLY, results, usd: totalUsd() }, null, 2));
  if (writeProblems) { console.error(`[settle-held-out] ${writeProblems} write(s) refused or reverted; see the lines above`); process.exitCode = 1; }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = results.map((x) => `- ${x.cls} ${x.file}: ${x.action}${x.votes ? ` (${x.votes})` : ''}`);
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Held-out reviews settled by model vote (BRO-9281)\n${lines.join('\n') || 'Nothing to settle.'}\n`); } catch { /* cosmetic */ }
  }
}

module.exports = { belongsElsewhere, readLiveUrls, shownTwin, collectRows, collectOwnRunRows, orderRows };

if (require.main === module) {
  main().catch((err) => { console.error(`[settle-held-out] ${err.stack || err.message}`); process.exitCode = 1; });
}
