#!/usr/bin/env node
'use strict';
/**
 * settle-opening-dates.js (BRO-10089): replace estimated opening dates with the real opening night, by model vote.
 *
 * Regional and Off-West End importers can only store the date of the first review they found, or the first
 * performance. For each such show: read the write-ups we already hold, then (if they do not say) search and read up to
 * MAX_PAGES pages; every answering model must name the same night and quote the words that state it
 * (scripts/lib/opening-date-settlement.js). A settled row gets openingDateSource 'opening-night-vote', which every
 * other date writer treats as confirmed. Nothing found: tried once more after 30 days, then the estimate stays,
 * still marked as one. No person is asked.
 * Kill switch: OPENING_DATE_SETTLER_DISABLED=true.
 *
 * Usage: node scripts/settle-opening-dates.js [--apply] [--show=ID,ID] [--limit=40] [--max-usd=1] [--time-budget-min=N] [--no-web]
 */
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `settle-opening-dates.js — find the real opening night behind an estimated opening date, by model vote (BRO-10089).

Usage:
  node scripts/settle-opening-dates.js [--apply] [--show=ID,ID] [--limit=N] [--max-usd=X] [--time-budget-min=N] [--no-web]

  Without --apply nothing is written (dry run). --no-web reads only the write-ups we hold.
  Needs at least two of ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY; the web pass needs a SERP provider.`;

const argv = process.argv.slice(2);
const arg = (name, dflt) => { const a = argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.split('=').slice(1).join('=') : dflt; };
const REVIEW_TEXTS = path.join(__dirname, '..', 'data', 'review-texts');
const DAY = 864e5;
const WORKERS = 8;
const PAGE_DEADLINE_MS = 25_000; // a blocked site walks every provider and then a browser: give it up
const MAX_PAGES = 4;
const MIN_HELD_SHOWS = 1000;
const MIN_OUTLETS_TO_ANCHOR = 5;
const SAVED_FIELDS = ['openingDate', 'openingDateSource', 'previewsStartDate', 'openingDateCheck'];
const SAVE_EVERY = 10; // a cancelled step keeps what was settled
// One show is at worst a search, four parallel page fetches and two votes.
const MIN_REMAINING_MS_TO_START = 90_000;
// Our own pages repeat the estimate this job is checking; ticket resellers and social pages never state a press night.
const SKIP_URL_RE = /broadwayscorecard\.com|vividseats|stubhub|seatgeek|ticketmaster|(?:facebook|instagram|youtube|tiktok|x)\.com|\.pdf(?:$|\?)/i;

const near = (d, anchor, days) => Math.abs(Date.parse(d) - Date.parse(anchor)) <= days * DAY;

/** The write-ups we hold for this run (those naming the venue first) its reviews' days, and when they began. */
function heldEvidence(show, files, { reviewDay, countsAsRunReview, namesVenue, anchorReview }) {
  // A write-up a rule set aside is evidence only when it names this venue: a casting story is no review, but it is where
  // "press night is 8 October" is printed; one about another city's production is neither.
  const docs = files.filter((f) => f.fullText && (countsAsRunReview(f) || namesVenue(show, f.fullText)))
    .map((f) => ({ label: f.outlet || f.outletId || 'write-up', published: reviewDay(f.publishDate || f.date), text: f.fullText, url: f.url, named: namesVenue(show, f.fullText) }))
    .filter((d) => !d.published || near(d.published, show.openingDate, 90))
    .sort((a, b) => Number(b.named) - Number(a.named) || String(a.published || '9').localeCompare(String(b.published || '9')));
  // Within 45 days: a review of another run of the title must not become the anchor.
  const run = files.filter(countsAsRunReview).map((f) => ({ date: reviewDay(f.publishDate || f.date), outlet: f.outletId || f.outlet })).filter((r) => r.date && near(r.date, show.openingDate, 45));
  return { docs, run, firstReview: anchorReview(show, run) };
}

/** Enough outlets held to say when reviews began; one early write-up, or the stored date, then counts for nothing. */
const knowsStart = (show, run) => !!show.previewsStartDate && run.every((r) => r.date >= show.previewsStartDate) && new Set(run.map((r) => r.outlet)).size > MIN_OUTLETS_TO_ANCHOR;
/** The day a stated night is measured against. `others`: a stored review date (sometimes of a review we do not hold) and contradictions. */
const anchorDay = (show, { run, firstReview }, others) => (knowsStart(show, run) ? firstReview : [firstReview, ...others].filter(Boolean).sort()[0] || null);

/** Only an estimate gives way to a first review when nobody states the night; a listing's date needs a stated one (BRO-7895). */
const fallbackNight = (show, contradicted, today, { isCandidate, fromWave }, { run, firstReview } = { run: [] }) => {
  const day = contradicted.get(show.id);
  return day && isCandidate(show, today) && !fromWave(show) && !(knowsStart(show, run) && day < firstReview) ? day : null;
};

const pickFields = (show) => Object.fromEntries(SAVED_FIELDS.map((k) => [k, show[k]]));
/** Rows whose stored night is worth measuring against the reviews: every vote, and any London or Off-Broadway date.
 *  Broadway's official opening stands whatever the critics did: Elf 2012 opened November 9 and was reviewed from the 11th on. */
const datedByCritics = (show, S) => show.openingDateSource === S.SETTLED_SOURCE || (S.NIGHTLY_CRITICS.has(show.category) && show.category !== 'broadway');

/** Stored nights too long before the first critic to be the press night. */
const tooSoonIds = (shows, S, evidence, today) => new Set(shows.filter((s) => !s.humanCorrectedOpeningDate && s.openingDate && s.openingDate <= today
  && datedByCritics(s, S) && S.looksLikeFirstPreview(s, s.openingDate, evidence(s).run)).map((s) => s.id));

async function main() {
  if (process.env.OPENING_DATE_SETTLER_DISABLED === 'true') { console.log('OPENING_DATE_SETTLER_DISABLED=true: nothing to do'); return; }
  const APPLY = argv.includes('--apply');
  const only = new Set((arg('show', '') || '').split(',').filter(Boolean));
  const picked = (s) => !only.size || only.has(s.id) || only.has(s.slug);
  const LIMIT = Number(arg('limit', 40)) || 40;
  const MAX_USD = Number(arg('max-usd', 1)) || 1;
  const WEB = !argv.includes('--no-web');
  const S = require('./lib/opening-date-settlement');
  const contradiction = require('./lib/opening-date-contradiction');
  const { loadShows, saveShows } = require('./lib/shows-write-guard');
  const { buildVoters, castVote } = require('./lib/model-vote');
  const { pool } = require('./lib/dual-model-client');
  const { pagePlainText } = require('./lib/pending-claim-verify');
  const { parseTimeBudgetMin, createRunBudget } = require('./lib/run-budget');

  const fs = require('fs');
  // Without the write-ups every show would read as "not found" and use up one of its two tries.
  if (!fs.existsSync(REVIEW_TEXTS) || fs.readdirSync(REVIEW_TEXTS).length < MIN_HELD_SHOWS) {
    console.log('::warning::review texts are not checked out; opening dates not checked this run'); process.exitCode = 1; return;
  }
  const data = loadShows();
  const shows = data.shows || data;
  const at = new Date().toISOString();
  const today = at.slice(0, 10);
  // BRO-7895: a date with a trusted label can be wrong too. When most critics reviewed before it, it is checked like an estimate.
  const disproved = new Map(contradiction.scanOpeningDateContradictions(shows.filter((s) => picked(s) && !s.humanCorrectedOpeningDate), REVIEW_TEXTS, contradiction.loadAcks()).flagged.map((f) => [f.id, f.pressNight]));
  // The other way round: a "night" too long before the first critic is the first preview. One of ours is put back and checked
  // again (BRO-10192); a listing's is checked like an estimate.
  const evidence = (s) => heldEvidence(s, contradiction.readShowReviewFiles(REVIEW_TEXTS, s.id), contradiction);
  const tooSoon = tooSoonIds(shows.filter(picked), S, evidence, today);
  const candidates = shows.filter((s) => S.isCandidate(s, today) || disproved.has(s.id) || tooSoon.has(s.id));
  // Two critics at the venue wrote before the stored date: those go first, anchored on the earlier review.
  const contradicted = new Map(contradiction.scanReviewsBeforeOpening(candidates.filter(picked), REVIEW_TEXTS, contradiction.loadAcks()).flagged.map((f) => [f.id, f.pressNight]));
  const early = (s) => contradicted.has(s.id) || disproved.has(s.id) || tooSoon.has(s.id);
  const due = candidates.filter((s) => picked(s) && (only.size || S.isDue(s) || (tooSoon.has(s.id) && s.openingDateSource === S.SETTLED_SOURCE))) // a show named by hand is always checked
    // Shows running now first, then never-tried before retries, then the newest.
    .sort((a, b) => Number(early(b)) - Number(early(a)) || Number(b.status === 'open') - Number(a.status === 'open')
      || Number(!!a.openingDateCheck) - Number(!!b.openingDateCheck) || b.openingDate.localeCompare(a.openingDate));
  if (only.size && !shows.some(picked)) { console.log(`::error::no show matches --show=${[...only].join(',')}`); process.exitCode = 1; return; }
  const batch = due.slice(0, LIMIT);
  console.log(`Opening dates that are estimates: ${candidates.length}; due for a check: ${due.length}; this run: ${batch.length}${APPLY ? '' : ' (dry run)'}`);
  if (!batch.length) return;

  const { voters, totalUsd } = buildVoters({ maxUsd: MAX_USD });
  if (voters.length < 2) { console.log(`::warning::only ${voters.length} model key(s) set; an opening date needs 2+ models. Nothing settled.`); process.exitCode = 1; return; }
  const web = WEB ? { ...require('./lib/scraper'), serpQuery: require('./lib/url-discovery').serpQuery } : null;
  const budget = createRunBudget(parseTimeBudgetMin(argv));
  const tally = { moved: 0, confirmed: 0, 'earlier review': 0, 'night before reviews': 0, 'not found': 0, 'not counted': 0, refused: 0, waiting: 0, outages: 0 };

  // The write guard refuses a whole save over one bad row: put this batch's rows back and carry on with the rest.
  let unsaved = [];
  let failedSaves = 0;
  const save = () => {
    if (!APPLY || !unsaved.length) return;
    const rows = unsaved;
    unsaved = [];
    try { saveShows(data); } catch (e) {
      failedSaves++;
      for (const { show, before } of rows) { for (const k of SAVED_FIELDS) { if (before[k] === undefined) delete show[k]; else show[k] = before[k]; } }
      console.log(`::warning::${rows.length} checked show(s) not saved: ${e.message.split('\n')[0]}`);
    }
  };

  const ask = async (show, docs, firstReview, run) => {
    const sources = S.buildSources(docs);
    if (!sources.length) return { none: true, reason: 'nothing about the opening' };
    return S.decide(show, await castVote(voters, S.buildPrompt(show, sources, firstReview), S.parseReply), sources, firstReview, run);
  };
  const webDocs = async (show) => {
    const uk = !/, [A-Z]{2}$/.test(show.venue || '');
    let results = null;
    try { results = await web.serpQuery(`"${show.title}" ${show.venue || ''} ${show.openingDate.slice(0, 4)} ${uk ? 'press night' : '"opening night" OR "press opening" previews'}`, { nbResults: 8, preferSpeed: true }); } catch { /* counted below */ }
    if (!results) return null;
    const hits = results.filter((r) => r && r.url && !SKIP_URL_RE.test(r.url));
    const pages = await pool(hits.slice(0, MAX_PAGES), MAX_PAGES, async (r) => {
      let timer;
      const page = await Promise.race([
        web.fetchPage(r.url, { timeout: 20_000, fast: true }).catch(() => null),
        new Promise((resolve) => { timer = setTimeout(resolve, PAGE_DEADLINE_MS, null); }),
      ]).finally(() => clearTimeout(timer));
      return { label: `web page ${r.url}`, published: null, url: r.url, text: pagePlainText(typeof page === 'string' ? page : (page && page.content) || '') };
    });
    return [...pages.filter((p) => p && p.text), ...hits.map((r) => ({ label: `search result ${r.url}`, published: null, url: r.url, text: `${r.title || ''}. ${r.description || r.snippet || ''}` }))];
  };

  try {
    await pool(batch, WORKERS, async (show) => {
      if (totalUsd() >= MAX_USD || !budget.canStartItem(MIN_REMAINING_MS_TO_START)) { tally.waiting++; return; }
      const before = pickFields(show);
      const restore = () => { for (const k of SAVED_FIELDS) { if (before[k] === undefined) delete show[k]; else show[k] = before[k]; } };
      // Put back only here, one row at a time: a row this run never reaches, or gets no answer for, stays as it was.
      const reopened = tooSoon.has(show.id) && S.reopen(show, evidence(show).run);
      if (reopened) console.log(`  ${show.id}: ${before.openingDate} was the first preview, back to ${show.openingDate} and checked again`);
      const held = evidence(show);
      const { docs, run } = held;
      const firstReview = anchorDay(show, held, [contradicted.get(show.id), disproved.get(show.id), S.estimateKind(show) === 'review' ? show.openingDate : null]);
      let d = await ask(show, docs, firstReview, run);
      let read = !d.outage;
      if (d.none && !d.outage && web) {
        const found = await webDocs(show);
        if (found) { d = await ask(show, found, firstReview, run); read = read && !d.outage; } else read = false;
      }
      if (d.outage) tally.outages++;
      const stored = show.openingDate;
      const storedSource = show.openingDateSource;
      const refused = d.none ? null : S.applyOpening(show, d.opening, shows, S.SETTLED_SOURCE, tooSoon.has(show.id) && !reopened);
      if (!read && d.none) { restore(); tally['not counted']++; console.log(`  ${show.id}: search or models did not answer; tried again next run`); return; }
      const settled = !d.none && !refused;
      const earlier = fallbackNight(show, contradicted, today, S, held);
      if (d.none && read && earlier && !S.applyOpening(show, earlier, shows, S.EARLIER_REVIEW_SOURCE)) {
        tally['earlier review']++;
        show.openingDateCheck = { value: earlier, at, attempts: 1, done: false, result: 'moved to the first review', was: stored, wasSource: storedSource || null };
        console.log(`  ${show.id}: ${stored} -> ${earlier} (first review at the venue; the night itself is not stated)`);
        unsaved.push({ show, before });
        if (unsaved.length >= SAVE_EVERY) save();
        return;
      }
      const eve = d.none && read && !earlier && S.nightBeforeWave(show, run);
      if (eve && !S.applyOpening(show, eve, shows, S.WAVE_SOURCE)) {
        tally['night before reviews']++;
        show.openingDateCheck = { value: eve, at, attempts: 1, done: false, result: 'moved to the night before the reviews', was: stored, wasSource: storedSource || null };
        console.log(`  ${show.id}: ${stored} -> ${eve} (the night before most reviews; the night itself is not stated)`);
        unsaved.push({ show, before });
        if (unsaved.length >= SAVE_EVERY) save();
        return;
      }
      const result = settled ? (d.opening === stored ? 'confirmed' : 'moved') : refused ? 'refused' : 'not found';
      tally[result]++;
      const attempts = (show.openingDateCheck && show.openingDateCheck.value === stored ? show.openingDateCheck.attempts || 0 : 0) + 1;
      show.openingDateCheck = { value: settled ? d.opening : stored, at, attempts, done: settled || !!refused, result: refused ? `refused: ${refused}` : result, ...(settled ? { was: stored, wasSource: storedSource || null, source: d.source.url } : {}) };
      console.log(`  ${show.id}: ${stored}${settled ? ` -> ${d.opening} (${d.source.url})` : ` stays, ${refused || d.reason}`}`);
      unsaved.push({ show, before });
      if (unsaved.length >= SAVE_EVERY) save();
    });
  } finally {
    save();
    if (web) await web.cleanup().catch(() => {});
  }
  console.log(`Opening dates: ${Object.entries(tally).map(([k, v]) => `${v} ${k}`).join(', ')}. Model spend $${totalUsd().toFixed(3)}.`);
  // More shows without an answer than with one: broken keys or search, not shows nobody wrote about.
  const tried = batch.length - tally.waiting;
  const answered = !tried || (tally['not counted'] * 2 < tried && tally.outages * 2 < tried);
  if (!answered) console.log('::error::most shows got no answer: check the model keys and the search provider');
  if (failedSaves || !answered) process.exitCode = 1;
}

if (require.main === module) {
  if (hasHelpFlag(process.argv)) { console.log(USAGE); process.exit(0); }
  main().then(() => process.exit(process.exitCode || 0)).catch((e) => { console.error(e); process.exit(1); });
}
module.exports = { datedByCritics, tooSoonIds, heldEvidence, anchorDay, fallbackNight };
