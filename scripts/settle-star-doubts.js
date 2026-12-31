#!/usr/bin/env node
'use strict';
/**
 * settle-star-doubts.js (BRO-10066): settles every review whose stored star sits far from how the models read its text
 * (star-score-mismatch.js), the same day it appears. Is the critic kinder than their words, or is it another review's
 * star? Rules: scripts/lib/star-doubt-settlement.js. Runs in enrich-reviews.yml every 6 h, after the steps that store
 * stars, so a star is judged before it can raise the morning alarm.
 *
 *   node scripts/settle-star-doubts.js [--apply] [--show=ID] [--limit=40] [--max-usd=1] [--time-budget-min=N]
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
const S = require('./lib/star-doubt-settlement');
const V = require('./lib/rating-vote-settlement');
const U = require('./lib/unsourced-star');

const ROOT = path.join(__dirname, '..');
const REVIEW_DIR = path.join(ROOT, 'data', 'review-texts');

/** Does the outlet's own star reader find a rating the models' plain view of the page lacks? Then "prints none" is not proven. */
function outletReaderSeesStar(d, html, ctx) {
  // That reader skips any record that already has a rating, so it gets this one without its doubted star.
  const bare = { ...d, originalScore: null, originalScoreCleared: undefined };
  return !!require('./lib/published-star-capture').findPublishedStarInPage(bare, html, ctx);
}

/**
 * What the live page prints, by model vote (never the outlet's star reader, which may be what misread it). Free fetch
 * first; the paid chain only on the last try.
 */
async function readPage(d, show, voters, starScale, { lastTry = false, filePath } = {}) {
  const { fetchPage } = require('./lib/scraper');
  const { pageIsAboutShow } = require('./lib/submission-show-match');
  const { pageIsAnotherCriticsReview } = require('./lib/page-critic-mismatch');
  const P = require('./lib/page-rating-policy');
  if (!/^https?:/.test(d.url || '') || !show) return { unreachable: true };
  let html;
  try { html = (await fetchPage(d.url, { directOnly: !lastTry, source: 'settle-star-doubts' })).content; } catch { /* below */ }
  if (!html) return { unreachable: true };
  try {
    if (!pageIsAboutShow(html, d.fullText || '', show.title) || pageIsAnotherCriticsReview(d, html)) return { unclear: true, other: true };
    const got = await require('./settle-page-ratings').voteOnPage(html, d, show, voters, starScale);
    if (got.result === 'none') return outletReaderSeesStar(d, html, { show, filePath }) ? { unclear: true, seen: true } : { none: true };
    if (got.result === 'failed') return null;
    // 'noview' is a page with nothing readable on it; anything else means the models saw a rating and disagreed on it.
    if (got.result !== 'rating') return { unclear: true, seen: got.result !== 'noview' };
    // One page can't show whether its outlet's icons ever vary, so icons alone need the outlet's registered scale.
    const store = P.storable({ ...got, iconsOnly: got.iconsOnly && !starScale }, null, starScale);
    return store.value ? { rating: store.value } : { unclear: true, seen: true };
  } catch { return null; }
}

/** The show's other records. */
function siblingRecords(showId, file, dir = REVIEW_DIR) {
  return fs.readdirSync(path.join(dir, showId)).filter((f) => f.endsWith('.json') && !f.startsWith('_') && f !== file).map((f) => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, showId, f), 'utf8')); } catch { return null; }
  }).filter(Boolean);
}

/** One review through the three questions. Returns { verdict, tally }. `io` = { ask(prompt, parse), page(), siblings() }. */
async function judge(d, title, io) {
  const tallies = [];
  if (S.ratingsConflict(d)) return { verdict: { result: 'conflict', reason: 'two stored ratings disagree with each other' }, tally: '' };
  if (!d.fullText) return { verdict: S.quoteOnlyVerdict(d, await io.page()), tally: 'no full text' };
  const owner = S.holdsAnotherCriticsText(d, io.siblings ? io.siblings() : []);
  if (owner) return { verdict: S.foreignTextVerdict(d, owner, await io.page()), tally: 'text not voted on' };
  const vote = async (prompt, parse, show) => {
    const votes = await io.ask(prompt, parse);
    tallies.push(votes.map((v) => `${v.model}=${v.verdict ? show(v.verdict) : 'err'}`).join(' '));
    return votes;
  };
  const texts = await vote(V.buildPrompt(d, title), V.parseReply, (v) => v.rating || 'none');
  let verdict = S.textVerdict(d, texts);
  if (!verdict) {
    const doubts = await vote(S.buildPrompt(d, title), S.parseReply, (v) => `${v.about ? '' : 'other-show,'}${v.fits ? 'fits' : 'no'}`);
    verdict = S.doubtVerdict(doubts) || S.pageVerdict(d, doubts, await io.page());
  }
  return { verdict, tally: tallies.join(' | ') };
}

/** Live reviews whose rating has no source and no star on its page (unsourced-star.js), not voted on yet. */
function unsourcedRows(shows, onlyShow) {
  const { isIncludableForRebuild } = require('./lib/review-guards');
  const out = [];
  for (const showId of onlyShow ? [onlyShow] : shows.keys()) {
    let files;
    try { files = fs.readdirSync(path.join(REVIEW_DIR, showId)); } catch { continue; }
    for (const file of files) {
      if (!file.endsWith('.json') || file.startsWith('_')) continue;
      const filePath = path.join(REVIEW_DIR, showId, file);
      let d;
      try { d = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { continue; }
      if (U.needsVote(d) && isIncludableForRebuild(d, shows.get(showId), filePath)) out.push({ showId, file, originalRating: d.originalScore, openReason: S.openReason(d), doubt: U.doubt(d) });
    }
  }
  return out;
}

/**
 * PURE. The digest's own rows come first, unless the last try was too recent for another to be the final one: each is on
 * a morning's list, and there are a handful (BRO-10359: The Wiz stood behind 379 rows no digest names, so its second
 * look never came). Then rows no vote has looked at, so rows that stay open cannot use up the limit; among those the most
 * doubtful star (War Horse's false 1/5 stood behind 600 harmless ones).
 */
function voteOrder(findings, unsourced) {
  const wait = (r) => (r.openReason && !r.dueAgain ? 1 : 0);
  return [...findings.map((f) => ({ ...f, doubt: Infinity })), ...unsourced]
    .sort((a, b) => wait(a) - wait(b) || (a.doubt === b.doubt ? 0 : b.doubt - a.doubt));
}

async function main() {
  const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
  const APPLY = process.argv.includes('--apply');
  const LIMIT = Number(arg('limit') || 40);
  const MAX_USD = Number(arg('max-usd') || 1);
  const { buildVoters, castVote } = require('./lib/model-vote');
  const { safeWriteReview } = require('./lib/review-write-guard');
  const { assertCorpusScanned } = require('./lib/corpus-scan-guard');
  const { scanReviewTexts, evaluateReview } = require('./lib/star-score-mismatch');

  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
  const shows = new Map((Array.isArray(raw) ? raw : raw.shows).map((s) => [s.id, s]));
  const registry = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'outlet-registry.json'), 'utf8')).outlets;
  const { findings, scanned } = scanReviewTexts(REVIEW_DIR, { showsById: shows, ...(arg('show') ? { shows: [arg('show')] } : {}) });
  assertCorpusScanned(scanned, { gate: !arg('show') });
  // BRO-10359: ratings with no recorded source whose page shows none. Their score was written to match them, so the scan
  // above cannot see a wrong one.
  const known = new Set(findings.map((f) => `${f.showId}/${f.file}`));
  const unsourced = unsourcedRows(shows, arg('show')).filter((f) => !known.has(`${f.showId}/${f.file}`));
  const { voters, totalUsd } = buildVoters({ maxUsd: MAX_USD });
  console.log(`[star-doubts] ${findings.length} star(s) far from the models' reading, ${unsourced.length} with no source and none on the page; voters: ${voters.map((v) => v.model).join(', ') || 'none'}; ${APPLY ? 'APPLY' : 'dry run'}`);
  if (voters.length < 2) { console.log('[star-doubts] a vote needs 2 model keys; nothing settled'); return; }

  const { createRunBudget, parseTimeBudgetMin } = require('./lib/run-budget');
  const budget = createRunBudget(parseTimeBudgetMin(process.argv.slice(2)));
  let writeProblems = 0;
  const tally = {};
  const rows = voteOrder(findings, unsourced);
  for (const row of rows.slice(0, LIMIT)) {
    if (budget.exceeded()) { console.log('[star-doubts] out of time; the rest wait for the next run'); break; }
    if (totalUsd() >= MAX_USD) { console.log(`[star-doubts] spend cap $${MAX_USD} reached; the rest wait for the next run`); break; }
    const rel = `${row.showId}/${row.file}`;
    const filePath = path.join(REVIEW_DIR, rel);
    let d;
    try { d = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { continue; }
    if (d._locked === true) { console.log(`[star-doubts] ${rel}: left alone (locked)`); tally['left alone'] = (tally['left alone'] || 0) + 1; continue; }
    const show = shows.get(row.showId);
    const scale = (registry[d.outletId] || {}).starScale;
    const { verdict, tally: votes } = await judge(d, show && show.title, { ask: (p, parse) => castVote(voters, p, parse), page: () => readPage(d, show, voters, scale, { lastTry: S.isLastTry(d), filePath }), siblings: () => siblingRecords(row.showId, row.file) });
    let note = '';
    if (APPLY) {
      // Re-read just before the write: another job may have changed the text or the star while the models answered.
      let fresh = null;
      try { fresh = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { /* gone */ }
      if (!fresh || V.bindingKey(fresh) !== V.bindingKey(d) || S.doubtedRating(fresh) !== S.doubtedRating(d) || !(evaluateReview(fresh) || U.needsVote(fresh))) note = ' [skipped: file changed during the vote]';
      else {
        const before = JSON.stringify(fresh);
        const next = S.applyVerdict(fresh, verdict, { votes });
        if (JSON.stringify(next) !== before) {
          const w = safeWriteReview(filePath, next);
          if (!w || w.wrote === false) { note = ` [write refused: ${(w && w.skipped) || 'unknown'}]`; writeProblems++; }
        }
      }
    }
    tally[verdict.result] = (tally[verdict.result] || 0) + 1;
    console.log(`[star-doubts] ${rel}: ${verdict.result} (stored ${row.originalRating}; ${verdict.reason}) (${votes})${note}`);
  }
  if (rows.length > LIMIT) console.log(`[star-doubts] ${rows.length - LIMIT} row(s) left for the next run (--limit=${LIMIT})`);
  const line = Object.entries(tally).map(([k, n]) => `${k} ${n}`).join(', ') || 'nothing to settle';
  console.log(`[star-doubts] ${line}; model spend ~$${totalUsd().toFixed(3)}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Stars far from the text, settled by model vote (BRO-10066)\n${line}\n`); } catch { /* cosmetic */ }
  }
  if (writeProblems) { console.error(`[star-doubts] ${writeProblems} write(s) refused`); process.exitCode = 1; }
}

module.exports = { judge, readPage, outletReaderSeesStar, siblingRecords, voteOrder };

if (require.main === module) {
  main().catch((err) => { console.error(`[star-doubts] ${err.stack || err.message}`); process.exitCode = 1; });
}
