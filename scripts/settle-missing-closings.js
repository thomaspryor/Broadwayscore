#!/usr/bin/env node
'use strict';
/**
 * settle-missing-closings.js (BRO-10269): find the end of a run for Off-Broadway, Off-West End and regional shows that
 * have no closing date, by model vote, close the ones already over, and catch extensions of runs about to end. Rules: scripts/lib/missing-closing-settler.js.
 *
 * Reads the write-ups we hold, then searches when they do not settle it (always, for a day already past). A run about to
 * end is read again, whoever dated it, in case it was extended. Nobody is asked; unsettled rows are read again.
 * First, undated 'announced' rows whose reviews are old are closed (lib/announced-past-run.js, BRO-7277).
 * Daily in audit-we-closing-dates.yml. Kill switch: CLOSING_DATE_SETTLER_DISABLED=true.
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const path = require('path');
const fs = require('fs');
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `settle-missing-closings.js — fill in missing closing dates (Off-Broadway, Off-West End, regional) by model vote (BRO-10269).

Usage:
  node scripts/settle-missing-closings.js [--apply] [--show=ID,ID] [--limit=N] [--max-usd=X] [--time-budget-min=N] [--no-web]
  node scripts/settle-missing-closings.js --backtest=N [--no-web]

  Without --apply nothing is written (dry run). --no-web reads only the write-ups we hold.
  --backtest hides the known closing date of N finished shows and reports how often the vote finds it again. Never writes.
  Needs at least two of ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY; the web pass needs a SERP provider.`;

const argv = process.argv.slice(2);
const KNOWN_FLAGS = /^--(?:apply|no-web|help|(?:show|limit|max-usd|time-budget-min|backtest)=.*)$/;
const arg = (name, dflt) => { const a = argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.split('=').slice(1).join('=') : dflt; };
const REVIEW_TEXTS = path.join(__dirname, '..', 'data', 'review-texts');
const MIN_HELD_SHOWS = 1000;
const WORKERS = 8;
const SAVE_EVERY = 10; // a cancelled step keeps what was settled
const MIN_REMAINING_MS_TO_START = 90_000; // one show is at worst a search, four parallel page reads and two votes
const SAVED_FIELDS = ['closingDate', 'closingDateSource', 'closingDateUpdatedAt', 'closingExtensions', 'closingExtensionCount', 'status', 'closingDateCheck', '_staleMissingSince'];

/** The write-ups we hold for this run (those naming the venue first) and the day each outlet reviewed it. */
function heldEvidence(show, files, { reviewDay, countsAsRunReview, namesVenue }) {
  const docs = files.filter((f) => f.fullText && (countsAsRunReview(f) || (!f.wrongProduction && !f.wrongShow && namesVenue(show, f.fullText))))
    .map((f) => ({ label: f.outlet || f.outletId || 'write-up', published: reviewDay(f.publishDate || f.date), text: f.fullText, url: f.url, ours: true, named: namesVenue(show, f.fullText) }))
    .sort((a, b) => Number(b.named) - Number(a.named) || String(a.published || '9').localeCompare(String(b.published || '9')));
  const days = new Map();
  for (const f of files.filter(countsAsRunReview)) {
    const d = reviewDay(f.publishDate || f.date);
    const k = f.outletId || f.outlet;
    if (d && (!days.has(k) || d < days.get(k))) days.set(k, d);
  }
  return { docs, reviewDays: [...days.values()] };
}

/** Finished shows of recent months with a known end, spread evenly, their date hidden. */
function backtestRows(shows, S, today, n) {
  const known = shows.filter((s) => s.status === 'closed' && s.closingDate && !s.closingDateCheck
    && S.isCandidate({ ...s, closingDate: null, humanCorrectedClosingDate: false }, today));
  const step = Math.max(1, Math.floor(known.length / n));
  return known.filter((_, i) => i % step === 0).slice(0, n).map((s) => ({ ...s, closingDate: null, humanCorrectedClosingDate: false, status: 'open', known: s.closingDate }));
}

async function main() {
  if (process.env.CLOSING_DATE_SETTLER_DISABLED === 'true') { console.log('CLOSING_DATE_SETTLER_DISABLED=true: nothing to do'); return; }
  // A mistyped --show would otherwise run, and write, for every show.
  const unknown = argv.filter((a) => !KNOWN_FLAGS.test(a));
  if (unknown.length) { console.log(`::error::unknown option ${unknown.join(' ')}\n${USAGE}`); process.exitCode = 2; return; }
  const BACKTEST = Number(arg('backtest', 0)) || 0;
  const APPLY = argv.includes('--apply') && !BACKTEST;
  const only = new Set((arg('show', '') || '').split(',').filter(Boolean));
  const LIMIT = Number(arg('limit', 40)) || 40;
  const MAX_USD = Number(arg('max-usd', 1)) || 1;
  const WEB = !argv.includes('--no-web');
  const S = require('./lib/missing-closing-settler');
  const held = require('./lib/opening-date-contradiction');
  const { loadShows, saveShows } = require('./lib/shows-write-guard');
  const { writeClosingDate, extendPinnedClosingDate } = require('./lib/closing-date-guard');
  const { closeAnnouncedPastRuns } = require('./lib/announced-past-run');
  const { getMarketDate, closeExpiredShows } = require('./lib/auto-close-expired');
  const { isPerennialClosingOverlap } = require('./lib/show-date-integrity');
  const { pageMatchesShowTitle } = require('./lib/show-title-match');
  const { buildVoters, castVote } = require('./lib/model-vote');
  const { pool } = require('./lib/dual-model-client');
  const { searchAndRead } = require('./lib/settler-web-docs');
  const { parseTimeBudgetMin, createRunBudget } = require('./lib/run-budget');

  if (!fs.existsSync(REVIEW_TEXTS) || fs.readdirSync(REVIEW_TEXTS).length < MIN_HELD_SHOWS) {
    console.log('::warning::review texts are not checked out; closing dates not checked this run'); process.exitCode = 1; return;
  }
  let data = loadShows();
  const at = new Date().toISOString();
  const todayFor = (s) => getMarketDate(s.category, new Date(at), s.venue);
  // BRO-7277: undated 'announced' rows whose reviews show the run came and went get an opening day first, so the vote below can find their end.
  if (!BACKTEST) {
    let pastRuns = [];
    const closePastRuns = (fresh) => {
      pastRuns = closeAnnouncedPastRuns((fresh.shows || fresh).filter((s) => !only.size || only.has(s.id)), {
        todayFor, explainExclusion: require('./lib/review-guards').explainExclusion, readFiles: (id) => held.readShowReviewFiles(REVIEW_TEXTS, id),
      });
      return pastRuns.length > 0;
    };
    // Judged on the rows as they are under the write lock: another job may have dated one since the load.
    if (!APPLY) closePastRuns(data);
    else try { saveShows(data, { mutateFresh: closePastRuns }); data = loadShows(); } catch (e) {
      console.log(`::warning::${pastRuns.length} past run(s) not saved: ${e.message.split('\n')[0]}`);
      pastRuns = [];
      process.exitCode = 1;
    }
    for (const { show, reviews } of pastRuns) console.log(`  ${show.id}: announced -> closed, ${reviews} review(s), first here ${show.openingDate}`);
    console.log(`Undated announced rows whose run is over: ${pastRuns.length}`);
  }
  const shows = data.shows || data;
  if (only.size && !shows.some((s) => only.has(s.id))) { console.log(`::error::no show matches --show=${[...only].join(',')}`); process.exitCode = 1; return; }
  const reread = (s) => S.needsReread(s, todayFor(s));
  const candidates = shows.filter((s) => (!only.size || only.has(s.id)) && (S.isCandidate(s, todayFor(s)) || reread(s)));
  const due = candidates.filter((s) => only.size || reread(s) || S.isDue(s, todayFor(s)))
    // Shows marked as playing first (undated ones and runs about to end alike), then never-read rows, then the oldest look.
    .sort((a, b) => Number(b.status === 'open' || reread(b)) - Number(a.status === 'open' || reread(a))
      || String((a.closingDateCheck || {}).at || '').localeCompare(String((b.closingDateCheck || {}).at || '')));
  const batch = BACKTEST ? backtestRows(shows, S, at.slice(0, 10), BACKTEST) : due.slice(0, LIMIT);
  console.log(BACKTEST ? `Backtest on ${batch.length} finished shows` : `Shows without a closing date: ${candidates.length}; due: ${due.length}; this run: ${batch.length}${APPLY ? '' : ' (dry run)'}`);
  if (!batch.length) return;

  const { voters, totalUsd } = buildVoters({ maxUsd: MAX_USD });
  if (voters.length < 2) { console.log(`::warning::only ${voters.length} model key(s) set; a closing date needs 2+ models. Nothing settled.`); process.exitCode = 1; return; }
  const web = WEB ? { ...require('./lib/scraper'), serpQuery: require('./lib/url-discovery').serpQuery } : null;
  const budget = createRunBudget(parseTimeBudgetMin(argv));
  const tally = { closed: 0, dated: 0, extended: 0, 'same date': 0, 'not found': 0, refused: 0, 'not counted': 0, waiting: 0 };
  const bt = { right: 0, 'within a day': 0, wrong: 0, 'not found': 0 };

  // The write guard refuses a whole save over one bad row: put this batch's rows back and carry on with the rest.
  let unsaved = [];
  let failedSaves = 0;
  const putBack = (show, before) => { for (const k of SAVED_FIELDS) { if (before[k] === undefined) delete show[k]; else show[k] = before[k]; } };
  const save = () => {
    if (!APPLY || !unsaved.length) return;
    const rows = unsaved;
    unsaved = [];
    try { saveShows(data); } catch (e) {
      failedSaves++;
      for (const r of rows) putBack(r.show, r.before);
      console.log(`::warning::${rows.length} checked show(s) not saved: ${e.message.split('\n')[0]}`);
    }
  };

  const webDocs = async (show) => {
    const docs = await searchAndRead(web, `"${show.title}" ${show.venue || ''} ${show.openingDate.slice(0, 4)} until OR extended OR "final performance"`);
    // Another year's or another theatre's production prints a run too: only a page naming both the show and the house counts.
    return docs && docs.map((d) => ({ ...d, ours: pageMatchesShowTitle(d.text, show.title) && held.namesVenue(show, d.text) }))
      .sort((a, b) => Number(b.ours) - Number(a.ours));
  };

  const settle = async (show, today) => {
    const { docs, reviewDays } = heldEvidence(show, held.readShowReviewFiles(REVIEW_TEXTS, show.id), held);
    const vote = async (list, searched) => {
      const sources = S.buildSources(list, show.openingDate);
      if (!sources.length) return { none: true, reason: 'nothing states an end' };
      return S.decide(show, await castVote(voters, S.buildPrompt(show, sources, today), S.parseReply), sources, { today, searched, reviewDays });
    };
    const again = !!show.closingDate;
    let d = again || !docs.length ? { none: true, reason: 'nothing held' } : await vote(docs, false);
    if (!d.none || d.outage || !web) return d;
    const found = await webDocs(show);
    if (!found) return { none: true, outage: true, reason: 'the search did not answer' };
    // Pages first: the newest word on an extension is there, and the held reviews must not crowd it out.
    return vote([...found.filter((x) => x.ours).slice(0, 6), ...docs], true);
  };

  try {
    // pool() turns a throw into an { error } entry: count it, or a run that failed on every show would look fine.
    const results = await pool(batch, WORKERS, async (show) => {
      if (totalUsd() >= MAX_USD || !budget.canStartItem(MIN_REMAINING_MS_TO_START)) { tally.waiting++; return; }
      const today = todayFor(show);
      const d = await settle(show, today);
      if (BACKTEST) {
        const off = d.none ? null : Math.abs(Date.parse(d.end) - Date.parse(show.known)) / 864e5;
        const k = off === null ? 'not found' : off === 0 ? 'right' : off <= 1 ? 'within a day' : 'wrong';
        bt[k]++;
        console.log(`  ${k.padEnd(12)} ${show.id}: known ${show.known}, ${d.none ? d.reason : `${d.end} (${d.source.url})`}`);
        return;
      }
      if (d.outage) { tally['not counted']++; console.log(`  ${show.id}: ${d.reason}; read again next run`); return; }
      const before = Object.fromEntries(SAVED_FIELDS.map((k) => [k, show[k]]));
      const stored = show.closingDate || null;
      let result = 'not found';
      if (!d.none && stored && d.end <= stored) result = 'same date'; // a review keeps quoting the first run: never moved earlier
      else if (!d.none && isPerennialClosingOverlap(show, d.end, shows)) result = 'refused';
      else if (!d.none) {
        const wasClosed = show.status === 'closed';
        if (wasClosed && d.end >= today) show.status = 'open'; // first: an extension is not recorded on a closed row
        const from = `${S.SOURCE_PREFIX}${d.source.url || d.source.label}`;
        const wrote = show.humanCorrectedClosingDate ? extendPinnedClosingDate(show, d.end, from, { todayStr: at.slice(0, 10) })
          : writeClosingDate(show, d.end, from, { todayStr: at.slice(0, 10), recordExtension: !!stored });
        if (!wrote && wasClosed) show.status = 'closed';
        const closed = wrote && closeExpiredShows([show], { apply: true, now: new Date(at) }).length;
        result = !wrote ? 'refused' : closed ? 'closed' : stored ? 'extended' : 'dated';
      }
      tally[result]++;
      show.closingDateCheck = { at, result: d.none ? `not found: ${d.reason}` : result };
      console.log(`  ${show.id}: ${result}${d.none ? `, ${d.reason}` : ` ${d.end} (${d.source.url || d.source.label})`}`);
      unsaved.push({ show, before });
      if (unsaved.length >= SAVE_EVERY) save();
    });
    results.forEach((r, i) => { if (r && r.error) { tally['not counted']++; console.log(`::warning::${batch[i].id}: ${r.error.message || r.error}`); } });
  } finally {
    save();
    if (web) await web.cleanup().catch(() => {});
  }
  console.log(`${BACKTEST ? 'Backtest' : 'Closing dates'}: ${Object.entries(BACKTEST ? bt : tally).map(([k, v]) => `${v} ${k}`).join(', ')}. Model spend $${totalUsd().toFixed(3)}.`);
  const tried = batch.length - tally.waiting;
  const blind = tried >= 3 && tally['not counted'] * 2 >= tried;
  if (blind) console.log('::error::most shows got no answer: check the model keys and the search provider');
  if (failedSaves || blind) process.exitCode = 1;
}

if (require.main === module) {
  if (hasHelpFlag(process.argv)) { console.log(USAGE); process.exit(0); }
  main().then(() => process.exit(process.exitCode || 0)).catch((e) => { console.error(e); process.exit(1); });
}
module.exports = { heldEvidence, backtestRows };
