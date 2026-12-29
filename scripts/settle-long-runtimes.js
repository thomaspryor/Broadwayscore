#!/usr/bin/env node
'use strict';
/**
 * settle-long-runtimes.js (BRO-9400, owner rule 2026-12-15): runtimes over 3.5 hours are checked by models, never
 * by a person. Also settles a listing's runtime that differs from ours (compare-listing-runtimes.js, BRO-10182).
 * For each show with a held long runtime (runtime-check-guard.js) or a long published runtime nobody
 * verified, search for its running time, let Claude, OpenAI and Gemini read up to MAX_PAGES pages, and:
 *   - a page every answering model agrees on (quote found on the page) confirms the value -> runtimeVerified, published
 *   - it states a different time -> a published value is left as it is; a held value is retried
 *   - nothing settles it -> retried after 7 days; a held value never confirmed in 3 checks is dropped (never published)
 * A check counts toward the 3 only when the models could read at least one page (an outage or a dead search does not).
 * A source never writes its own number (pages for other stagings and broadcasts fooled the models in the dry run).
 * Decisions: scripts/lib/long-runtime-settlement.js. Kill switch: LONG_RUNTIME_SETTLER_DISABLED=true.
 *
 * Usage: node scripts/settle-long-runtimes.js [--apply] [--show=ID] [--limit=10] [--max-usd=1] [--time-budget-min=N]
 * Each settled show is saved at once (a step timeout loses nothing done); the least recently tried go first.
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `settle-long-runtimes.js — settle runtimes over 3.5h by model vote (BRO-9400).

Usage:
  node scripts/settle-long-runtimes.js [--apply] [--show=ID] [--limit=N] [--max-usd=X] [--time-budget-min=N]

  Without --apply nothing is written (dry run). Needs at least two of ANTHROPIC_API_KEY,
  OPENAI_API_KEY, GEMINI_API_KEY, and a SERP provider for the search.`;

const argv = process.argv.slice(2);
const arg = (name, dflt) => { const a = argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.split('=').slice(1).join('=') : dflt; };
const APPLY = argv.includes('--apply');
const ONLY = arg('show', null);
const LIMIT = Number(arg('limit', 10)) || 10;
const MAX_USD = Number(arg('max-usd', 1)) || 1;
const { parseTimeBudgetMin, createRunBudget } = require('./lib/run-budget');
// One show is a search, up to MAX_PAGES page fetches and one vote per page (about 2 minutes at worst):
// do not start one with less than that left, so the step's timeout stays a backstop.
const MIN_REMAINING_MS_TO_START = 2 * 60_000;
// venue-write-guard-ok: show.venue is only read into the model prompt; this script never writes a venue.
const MAX_PAGES = 4;
const PAGE_CHARS = 6000;
// "running time", "runs about", "4 hours", "4h 30m", "225 minutes"
const RUNTIME_MENTION = /(running|run)\s*time|runs\s+(approximately|about)|\b\d\s*(hours?|hrs?|h)\b|\b\d{2,3}\s*min(ute)?s?\b/i;

async function main() {
  if (process.env.LONG_RUNTIME_SETTLER_DISABLED === 'true') { console.log('LONG_RUNTIME_SETTLER_DISABLED=true: nothing to do'); return; }
  const { loadShows, saveShows } = require('./lib/shows-write-guard');
  const { isVerifiedRuntime } = require('./lib/runtime-check-guard');
  const S = require('./lib/long-runtime-settlement');
  const { independentUrls, nextCheck } = require('./lib/listing-runtime');
  const { pagePlainText } = require('./lib/pending-claim-verify');

  const data = loadShows();
  const shows = data.shows || data;
  const now = Date.now();
  const due = shows
    .map((show) => ({ show, cand: S.candidateOf(show, { isVerifiedRuntime }) }))
    .filter(({ show, cand }) => cand && (!ONLY || show.id === ONLY) && S.isDue(show, cand, now))
    .sort((a, b) => S.lastTried(a.show).localeCompare(S.lastTried(b.show)))
    .slice(0, LIMIT);
  console.log(`Long runtimes due for a model check: ${due.length}${APPLY ? '' : ' (dry run)'}`);
  if (!due.length) return;

  const { buildVoters, castVote } = require('./lib/model-vote');
  const { voters, totalUsd } = buildVoters({ maxUsd: MAX_USD });
  if (voters.length < 2) { console.log(`::warning::only ${voters.length} model key(s) set; a runtime needs 2+ models. Nothing settled.`); return; }
  const { serpQuery } = require('./lib/url-discovery');
  const { fetchPage, cleanup } = require('./lib/scraper');

  let changed = 0;
  const at = new Date().toISOString();
  const budget = createRunBudget(parseTimeBudgetMin(argv)); // no --time-budget-min = no wall-clock budget
  const save = () => { if (APPLY) saveShows(data); };
  try {
    for (const { show, cand } of due) {
      if (totalUsd() >= MAX_USD) { console.log(`Spend cap $${MAX_USD} reached; the rest wait for the next run.`); break; }
      if (!budget.canStartItem(MIN_REMAINING_MS_TO_START)) { console.log(`Time budget ${budget.minutes} min nearly used; the rest wait for the next run.`); break; }
      console.log(`— ${show.id}: ${cand.kind} ${cand.value}`);
      const queries = [`"${show.title}" running time${show.venue ? ` ${show.venue}` : ''}`, `"${show.title}" run time hours intermission`];
      const urls = [];
      let searched = 0;
      for (const q of queries) {
        let results = null;
        try { results = await serpQuery(q, { nbResults: 8, preferSpeed: true }); } catch (e) { console.log(`  search failed: ${e.message}`); }
        if (!results) continue;
        searched++;
        for (const r of results) if (r && r.url && !urls.includes(r.url)) urls.push(r.url);
      }
      if (!searched) {
        console.log('  no search answered; not counted as an attempt');
        // Stamp the try so this show goes to the back of the line and cannot starve the others.
        if (APPLY) { show.runtimeCheck = nextCheck(show.runtimeCheck, { ...(show.runtimeCheck && show.runtimeCheck.value === cand.value ? show.runtimeCheck : { value: cand.value, attempts: 0 }), triedAt: at }); save(); }
        continue;
      }

      // A listing's value that differs from ours (compare-listing-runtimes.js) needs a second site, not the same one again.
      const evidence = independentUrls(urls, cand.kind === 'held' ? show.runtimeHeld : null);
      let found = null;
      // Did any page give a real answer (2+ models read it, or it loaded and names no running time)? Only then does this
      // check count toward MAX_ATTEMPTS; failed fetches and model outages do not.
      let read = false;
      for (const url of evidence.slice(0, MAX_PAGES)) {
        let text = '';
        try {
          const page = await fetchPage(url, { timeout: 25_000 });
          text = pagePlainText(typeof page === 'string' ? page : (page && page.content) || '');
        } catch (e) { console.log(`  fetch failed ${url}: ${e.message}`); continue; }
        // The running-time passage, not the whole page: the first mention of a running time and what surrounds it.
        const hit = text.search(RUNTIME_MENTION);
        if (text.trim()) read = read || hit < 0; // a page that loaded and names no running time is a real "no"
        if (hit < 0) continue;
        const pageText = text.slice(Math.max(0, hit - PAGE_CHARS / 2), hit + PAGE_CHARS / 2);
        const prompt = S.buildPrompt({ title: show.title, venue: show.venue, category: show.category, openingDate: show.openingDate, url, pageText });
        const votes = await castVote(voters, prompt, (t) => S.parseReply(t));
        if (votes.filter((v) => v.verdict).length >= 2) read = true;
        const d = S.decidePage(votes, pageText);
        console.log(`  ${url}: ${d.none ? `no (${d.reason})` : `${d.minutes} minutes`}`);
        if (!d.none) { found = { ...d, url }; break; }
      }

      const attemptsBefore = show.runtimeCheck && show.runtimeCheck.value === cand.value ? (show.runtimeCheck.attempts || 0) : 0;
      if (!found && !read) {
        console.log('  no page could be read (fetch or model failures); not counted as an attempt');
        if (APPLY) { show.runtimeCheck = nextCheck(show.runtimeCheck, { ...(show.runtimeCheck && show.runtimeCheck.value === cand.value ? show.runtimeCheck : { value: cand.value, attempts: 0 }), triedAt: at }); save(); }
        continue;
      }
      const outcome = S.settle(cand, found, attemptsBefore);
      console.log(`  => ${outcome.action}${outcome.runtime ? ` ${outcome.runtime}` : ''}`);
      if (!APPLY) continue;
      const source = found ? found.url : null;
      if (outcome.action === 'verify') {
        show.runtimeVerified = { runtime: outcome.runtime, source, by: 'model-vote', at };
        if (show.runtimeHeld && show.runtimeHeld.intermissions != null && show.intermissions == null) show.intermissions = show.runtimeHeld.intermissions;
        if (show.runtimeHeld && show.runtimeHeld.source) show.runtimeSource = show.runtimeHeld.source;
        if (show.runtimeHeld) delete show.runtimeHeld;
        show.runtime = outcome.runtime;
        show.runtimeCheck = nextCheck(show.runtimeCheck, { value: cand.value, at, attempts: attemptsBefore + 1, done: true, result: 'verified', source });
      } else if (outcome.action === 'drop') {
        delete show.runtimeHeld; // never published; the earlier runtime (or none) stays
        show.runtimeCheck = nextCheck(show.runtimeCheck, { value: cand.value, at, attempts: attemptsBefore + 1, done: true, result: `dropped: ${outcome.reason}`, source });
      } else {
        const done = outcome.action === 'stop';
        show.runtimeCheck = nextCheck(show.runtimeCheck, { value: cand.value, at, attempts: attemptsBefore + 1, done, result: done ? `left as published: ${outcome.reason}` : (outcome.reason ? `not confirmed yet: ${outcome.reason}` : 'no source yet'), source });
      }
      changed++;
      save(); // per show: a cancelled step keeps what was settled
    }
  } finally {
    await cleanup().catch(() => {});
  }
  console.log(`Model spend: $${totalUsd().toFixed(3)}`);
  if (APPLY && changed) console.log(`shows.json updated (${changed} show(s)).`);
}

if (require.main === module) {
  if (hasHelpFlag(process.argv)) { console.log(USAGE); process.exit(0); }
  main().catch((e) => { console.error(e); process.exit(1); });
}
module.exports = { main };
