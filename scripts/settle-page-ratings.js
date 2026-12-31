#!/usr/bin/env node
'use strict';
/**
 * settle-page-ratings.js (BRO-10182): does a review page print a rating we never stored?
 *
 * Reads the pages of live reviews that carry no rating, at any outlet, and has the models agree on what the page
 * itself prints for this show (page-rating-view.js, page-rating-vote.js). Which pages are worth reading, and which
 * readings may be stored, is decided in page-rating-policy.js. The outlet's own reader (score-extractors.js) goes
 * first when it has one. Free direct requests only; a page that refuses them is left alone.
 *
 *   node scripts/settle-page-ratings.js [--apply] [--limit=N] [--outlet=ID] [--show=ID] [--recent-days=N]
 *                                       [--max-usd=1] [--time-budget-min=N] [--shard=I/N] [--report=FILE]
 *                                       [--skip-outlets=ID,ID]
 *
 * Dry run by default. --shard=1/4 takes a quarter of the outlets, whole outlets at a time, since each outlet's scale
 * and habits are judged from its own pages. --recent-days reads only reviews published that recently. Prints file names and ratings only,
 * never review text (public CI logs). Exit 1 when a write was refused, 2 when the corpus is missing.
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const { toDateMs } = require('./lib/date-utils');
require('./lib/llm-usage-install');
const { hasHelpFlag } = require('./lib/cli-help.js');
if (require.main === module && hasHelpFlag(process.argv.slice(2))) {
  console.log(require('fs').readFileSync(__filename, 'utf8').split('*/')[0]);
  process.exit(0);
}
const fs = require('fs');
const path = require('path');
const P = require('./lib/page-rating-policy');
const V = require('./lib/page-rating-vote');

const ROOT = path.join(__dirname, '..');
const REVIEW_DIR = path.join(ROOT, 'data', 'review-texts');
const WORKERS = 16;
const PER_HOST = 2;
const SAVE_EVERY = 200;

/** Live reviews with a page and no rating of any kind. Pure apart from the inclusion gate it calls. */
function isUnrated(d, show, filePath) {
  if (!d || !d.url || !/^https?:/.test(d.url) || !d.outletId) return false;
  if (!P.blank(d.originalScore) || !P.blank(d.aggregatorStars) || d.originalScoreCleared === true) return false;
  if (d.humanReviewScore != null || d.adjudicatedScore != null || d._locked) return false;
  if (require('./lib/score-extractors').publishesNoCriticRating(d.outletId, d)) return false; // the write guard would discard it
  // One show's section of a multi-show page: the page's star may be another show's.
  if (require('./lib/section-record-kind').sectionRecordKind(d)) return false;
  // Not widened to records with neither text nor score (1,012 on 2026-12-31): of 97 whose page printed stars, about one in
  // five was another work (the Operation Mincemeat film, the Runaways TV series). Their text has to be read first.
  return require('./lib/review-guards').isIncludableForRebuild(d, show, filePath);
}

/** A review with no score goes first (it is not on the site until a rating is found), then text that draws stars, then the newest. */
const rank = (f) => (f.d.score == null ? 0 : f.d.marks ? 1 : 2);
const readFirst = (a, b) => rank(a) - rank(b) || (toDateMs(b.d.publishDate) || 0) - (toDateMs(a.d.publishDate) || 0);

const KEEP = ['outletId', 'outlet', 'url', 'publishDate', 'originalScore', 'originalScoreSource', 'pageRatingCheck'];
const detach = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v))); // a slice of a page would keep the whole page in memory

/**
 * Every review file, reduced to the few fields the decisions need (the texts alone are several GB in memory).
 * `unrated` marks the ones whose page may be read.
 */
function loadCorpus({ onlyShow, onlyOutlet, shows, wantsOutlet }) {
  const files = [];
  for (const dir of fs.readdirSync(REVIEW_DIR, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name.startsWith('_')) continue;
    for (const name of fs.readdirSync(path.join(REVIEW_DIR, dir.name))) {
      if (!name.endsWith('.json') || name.startsWith('_')) continue;
      const filePath = path.join(REVIEW_DIR, dir.name, name);
      let full;
      try { full = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { continue; } // unreadable: another check's job
      if (!wantsOutlet(full.outletId)) continue;
      const wanted = shows.has(dir.name) && (!onlyShow || dir.name === onlyShow) && (!onlyOutlet || full.outletId === onlyOutlet);
      const d = {};
      for (const k of KEEP) if (full[k] !== undefined) d[k] = detach(full[k]);
      d.score = (full.llmScore && full.llmScore.score) ?? full.assignedScore ?? null;
      d.marks = P.blank(d.originalScore) && require('./lib/page-rating-view').drawsMarks(full.fullText);
      files.push({ showId: dir.name, filePath, rel: `${dir.name}/${name}`, d, wanted, unrated: wanted && isUnrated(full, shows.get(dir.name), filePath) });
    }
  }
  return files;
}

/** Read one page. Returns the pageRatingCheck to remember. */
async function readPage(file, show, voters, starScale) {
  try { return await readPageOnce(file, show, voters, starScale); } catch (err) {
    // One odd page must not lose the run; "failed" is retried the next day.
    console.log(`[page-ratings] ${file.rel}: ${err.message}`);
    return { at: new Date().toISOString(), url: file.d.url, v: V.PROMPT_VERSION, result: 'failed' };
  }
}

async function readPageOnce(file, show, voters, starScale) {
  const { fetchPage } = require('./lib/scraper');
  const { pageIsAboutShow } = require('./lib/submission-show-match');
  const { pageIsAnotherCriticsReview } = require('./lib/page-critic-mismatch');
  const { findPublishedStarInPage } = require('./lib/published-star-capture');
  const d = JSON.parse(fs.readFileSync(file.filePath, 'utf8'));
  const base = { at: new Date().toISOString(), url: d.url, v: V.PROMPT_VERSION };
  // A site that refuses us may still have given us the text once, stars included (Substack, from GitHub's servers).
  const fromStoredText = async (why) => {
    const v = require('./lib/page-rating-view').storedTextView(d.fullText);
    if (!v) return { ...base, result: why };
    const got = await voteOnView(v, d, show, voters, starScale);
    if (got.result === 'failed') return { ...base, result: 'failed' }; // the models did not answer: tomorrow
    return { ...base, ...(got.result === 'rating' ? got : { result: why }), fromText: why };
  };
  if (file.hostRefuses) return fromStoredText('nopage'); // eight pages in a row refused: don't ask again
  let html;
  try { html = (await fetchPage(d.url, { directOnly: true, source: 'settle-page-ratings' })).content; } catch { return fromStoredText('nopage'); }
  // Not this review's page: the text stored from that address is no better a witness.
  if (!pageIsAboutShow(html, d.fullText || '', show.title) || pageIsAnotherCriticsReview(d, html)) return { ...base, result: 'noview' };
  const own = findPublishedStarInPage(d, html, { show, filePath: file.filePath });
  if (own) return { ...base, result: 'rating', own };
  const read = await voteOnPage(html, d, show, voters, starScale);
  return read.result === 'noview' ? fromStoredText('noview') : { ...base, ...read };
}

/** What the models agree the page prints for this show: {result, rating?, shownScale?, iconsOnly?, evidence?}. */
async function voteOnPage(html, d, show, voters, starScale) {
  const v = require('./lib/page-rating-view').ratingView(html, show.title);
  return v ? voteOnView(v, d, show, voters, starScale) : { result: 'noview' };
}

async function voteOnView(v, d, show, voters, starScale) {
  const { castVote } = require('./lib/model-vote');
  v.view = P.halfStarNames(v.view, starScale);
  const votes = await castVote(voters, V.buildPrompt({ title: show.title, outlet: d.outlet || d.outletId, critic: d.criticName, view: v.view }), V.parseReply);
  const got = V.decide(votes.map((x) => x.verdict), v.view);
  if (got.result !== 'rating') return { result: got.result };
  const shown = P.shownScale(got.scale, got.evidence, v.view, got.rating);
  return { result: 'rating', rating: got.rating, ...(shown ? { shownScale: shown } : {}), ...(P.iconsOnly(got.evidence, shown) ? { iconsOnly: true } : {}), evidence: got.evidence.slice(0, 60) };
}

async function main() {
  const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
  const APPLY = process.argv.includes('--apply');
  const LIMIT = Number(arg('limit') || 0) || Infinity;
  const MAX_USD = Number(arg('max-usd') || 1);
  const recentDays = Number(arg('recent-days') || 0);
  const { buildVoters } = require('./lib/model-vote');
  const { createRunBudget, parseTimeBudgetMin } = require('./lib/run-budget');
  const { CORPUS_NOT_SCANNED_EXIT_CODE } = require('./lib/corpus-scan-guard');
  const skip = new Set((arg('skip-outlets') || '').split(',').filter(Boolean));
  if (!fs.existsSync(REVIEW_DIR)) { console.error('[page-ratings] data/review-texts is missing'); process.exitCode = CORPUS_NOT_SCANNED_EXIT_CODE; return; }
  const budget = createRunBudget(parseTimeBudgetMin(process.argv.slice(2)));
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
  const shows = new Map((Array.isArray(raw) ? raw : raw.shows).map((s) => [s.id, s]));
  const registry = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'outlet-registry.json'), 'utf8')).outlets;
  const scaleOf = (o) => registry[o] && registry[o].starScale;

  const [shard, shards] = (arg('shard') || '1/1').split('/').map(Number);
  const mine = (o) => [...String(o)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % shards === shard - 1;
  const files = loadCorpus({ onlyShow: arg('show'), onlyOutlet: arg('outlet'), shows, wantsOutlet: (o) => !skip.has(o) && (shards === 1 || mine(o)) });
  if (!files.length && !arg('show') && !arg('outlet')) { console.error('[page-ratings] no review file was read'); process.exitCode = CORPUS_NOT_SCANNED_EXIT_CODE; return; }
  const stats = P.outletStats(files.map((f) => f.d));
  const unrated = files.filter((f) => f.unrated);
  const when = (f) => toDateMs(f.d.publishDate) || 0;
  unrated.sort(readFirst);
  const cutoff = recentDays ? Date.now() - recentDays * 864e5 : 0;
  const queue = P.sampleFirst(unrated.filter((f) => when(f) >= cutoff), (f) => f.d.outletId, (f) => !!f.d.pageRatingCheck);

  if (!(shard >= 1 && shard <= shards)) throw new Error(`--shard must be I/N, got ${arg('shard')}`);
  const { voters, totalUsd } = buildVoters({ maxUsd: MAX_USD });
  console.log(`[page-ratings] ${unrated.length} live reviews without a rating, ${queue.length} in scope; voters: ${voters.map((v) => v.model).join(', ') || 'none'}; ${APPLY ? 'APPLY' : 'dry run'}`);
  if (voters.length < 2) { console.log('[page-ratings] a vote needs 2 model keys; nothing read'); return; }

  const reads = [];
  // Saved in batches, so a cancelled job keeps what it read. A reading its outlet's pages can't back up yet is kept as
  // "unproven" and judged again at the end.
  const { setExtractedScore } = require('./lib/score-routing');
  const { safeWriteReview } = require('./lib/review-write-guard');
  const { starBandBounds } = require('./lib/star-band-bounds');
  const outcome = new Map(); // file -> what the run made of it
  let settled = 0;
  let refused = 0;
  const settleReads = (batch) => {
    for (const { f, check } of batch) {
      let store = null;
      const { own, ...remember } = check;
      const before = JSON.stringify(f.d.pageRatingCheck);
      if (check.result === 'rating') {
        store = own ? { value: own.originalScore, normalized: own.normalizedScore, source: own.source } : { ...P.storable(check, stats[f.d.outletId], scaleOf(f.d.outletId)), source: P.SOURCE };
        if (store.hold) { remember.result = 'unproven'; remember.hold = store.hold; store = null; } else delete remember.hold;
      }
      f.d.pageRatingCheck = remember;
      const shown = f.d.score;
      const band = store && starBandBounds(store.value);
      const row = { file: f.rel, outlet: f.d.outletId, url: f.d.url, result: remember.result, hold: remember.hold, value: store && store.value, source: store && store.source, score: shown ?? null, outsideBand: !!(band && shown != null && (shown < band[0] || shown > band[1])), evidence: check.evidence };
      outcome.set(f.rel, row);
      if (store) { f.unrated = false; console.log(`[page-ratings] ${f.rel}: ${store.value} [${store.source}] (score ${shown ?? 'none'})`); }
      if (!APPLY || (!store && JSON.stringify(remember) === before)) continue; // still waiting: nothing to write
      // Re-read before writing: another job may have saved a rating or a new url meanwhile.
      let fresh;
      try { fresh = JSON.parse(fs.readFileSync(f.filePath, 'utf8')); } catch { continue; }
      if (fresh.url !== f.d.url || !P.blank(fresh.originalScore) || fresh.originalScoreCleared === true || fresh._locked) { row.result = 'changed meanwhile'; continue; }
      fresh.pageRatingCheck = remember;
      if (store) {
        setExtractedScore(fresh, { value: store.value, normalizedValue: store.normalized, source: store.source });
        fresh.scoreExtractedFrom = 'scraped-html';
        fresh.scoreRecoveredAt = remember.at;
      }
      const w = safeWriteReview(f.filePath, fresh, { force: true });
      if (!w || w.wrote === false) { refused++; row.result = 'write refused'; }
    }
  };

  const planned = {}; // reads handed out this run, so sampling stops at SAMPLE_PAGES
  const busy = {};
  const refusals = {}; // pages in a row a host would not give us
  let started = 0; // counts reads under way too, so --limit is never overshot by the other workers
  const host = (f) => { try { return new URL(f.d.url).hostname; } catch { return ''; } };
  const take = () => {
    if (started >= LIMIT || totalUsd() >= MAX_USD || budget.exceeded()) return null;
    for (let i = 0; i < queue.length; i++) {
      const f = queue[i];
      if (P.hostRefuses(refusals[host(f)] || 0) && !f.d.marks) { queue.splice(i, 1); i--; continue; } // not marked as read: due again next run
      if ((busy[host(f)] || 0) >= PER_HOST) continue;
      const st = stats[f.d.outletId];
      const pending = planned[f.d.outletId] || 0;
      if (!P.wantsRead(f.d, { ...st, read: st.read + pending, lastRead: pending ? Date.now() : st.lastRead }, Date.now(), V.PROMPT_VERSION)) {
        // Dropped for good only when this file itself is settled; a silent outlet's others may be wanted once one prints.
        if (!pending) { queue.splice(i, 1); i--; }
        continue;
      }
      f.hostRefuses = P.hostRefuses(refusals[host(f)] || 0);
      queue.splice(i, 1);
      started++;
      return f;
    }
    return undefined; // everything left is waiting on a busy host or a sample
  };
  const worker = async () => {
    for (;;) {
      const f = take();
      if (f === null) return;
      if (f === undefined) {
        if (!Object.values(busy).some((n) => n > 0)) return;
        await new Promise((r) => setTimeout(r, 200));
        continue;
      }
      const o = f.d.outletId;
      const h = host(f);
      busy[h] = (busy[h] || 0) + 1;
      planned[o] = (planned[o] || 0) + 1;
      const check = detach(await readPage(f, shows.get(f.showId), voters, scaleOf(f.d.outletId)));
      busy[h]--;
      refusals[h] = check.result === 'nopage' || check.fromText === 'nopage' ? (refusals[h] || 0) + 1 : 0;
      if (refusals[h] === P.REFUSALS) console.log(`[page-ratings] ${h} is refusing us; its other pages wait for another run`);
      planned[o]--;
      const s = P.outletStats([{ outletId: o, pageRatingCheck: check }])[o];
      stats[o].read += s.read; stats[o].printed += s.printed; stats[o].above4 += s.above4; stats[o].lastRead = Math.max(stats[o].lastRead, s.lastRead);
      stats[o].top = Math.max(stats[o].top, s.top);
      for (const [k, n] of Object.entries(s.scales)) stats[o].scales[k] = (stats[o].scales[k] || 0) + n;
      for (const v of s.iconValues) stats[o].iconValues.add(v);
      reads.push({ f, check });
      if (reads.length - settled >= SAVE_EVERY) {
        const batch = reads.slice(settled);
        settled = reads.length;
        settleReads(batch);
        console.log(`[page-ratings] ${reads.length} read, ~$${totalUsd().toFixed(2)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: WORKERS }, worker));

  settleReads(reads.slice(settled));
  // Readings, from this run or an earlier one, that waited for their outlet's scale: enough of its pages may be known now.
  settleReads(P.waitingReads(files.filter((f) => f.unrated)));

  const tally = {};
  for (const o of outcome.values()) { const k = o.result === 'rating' ? 'rating found' : o.result === 'unproven' ? `held: ${o.hold}` : o.result; tally[k] = (tally[k] || 0) + 1; }
  console.log(`[page-ratings] read ${reads.length} page(s): ${JSON.stringify(tally)}; model spend ~$${totalUsd().toFixed(2)}${budget.exceeded() ? '; time budget reached' : ''}`);
  if (arg('report')) fs.writeFileSync(arg('report'), [...outcome.values()].map((r) => JSON.stringify(r)).join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) {
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Ratings printed on review pages (BRO-10182)\nRead ${reads.length}: ${Object.entries(tally).map(([k, n]) => `${k} ${n}`).join(', ') || 'nothing due'}\n`); } catch { /* cosmetic */ }
  }
  if (refused) { console.error(`[page-ratings] ${refused} write(s) refused`); process.exitCode = 1; }
}

module.exports = { isUnrated, readFirst, voteOnPage };

if (require.main === module) main().catch((err) => { console.error(`[page-ratings] ${err.stack || err.message}`); process.exitCode = 1; });
