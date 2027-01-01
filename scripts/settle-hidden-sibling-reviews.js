#!/usr/bin/env node
'use strict';
/**
 * settle-hidden-sibling-reviews.js (BRO-10305): moves a review hidden as "another production" onto the page of the
 * production it reviews, once that page exists. Rules and why: scripts/lib/hidden-sibling-refile.js.
 *
 *   node scripts/settle-hidden-sibling-reviews.js [--apply] [--limit=30] [--max-usd=2] [--uk-tours] [--target=ID] [--json=PATH]
 *     --fetch=N [--fetch-min=6]: first download the article of up to N hidden reviews saved without one (BRO-10339); only with --apply
 *   node scripts/settle-hidden-sibling-reviews.js --count      # how many are waiting; no votes, no spend
 *
 * Dry run by default (votes are still cast; nothing is written). Asked: hidden reviews with a stored article whose date
 * falls inside another run of the same title that does not count that critic yet. OpenAI and Gemini answer;
 * Claude stands in when one of them does not. All must agree for a move. A review dated inside its own page's run is
 * asked too, and comes back there when every model names that page. One with no stored date is asked last, and only acted on when
 * its text also names the theatre or Claude agrees too. Runs in enrich-reviews.yml every 6 h.
 * Prints file names, verdict words and counts only, never review text (public CI logs).
 * Kill switch: HIDDEN_SIBLING_REFILE_DISABLED=true. Exit 1 when a stamp was refused or the corpus did not load.
 */
require('./lib/llm-usage-install'); // LLM spend meter before any client is built (BRO-5043)
const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');
const R = require('./lib/hidden-sibling-refile');
const { titleKey } = require('./lib/url-cross-production');
const { listedRehomeProblem } = require('./lib/listed-rehome');
const { plan, applyMoves, bodyKey, dropBorrowedBodies } = require('./rehome-listed-reviews');
const { isUkTourVenue } = require('./lib/market-label');
const { reviewDateMs, urlKey } = require('./lib/orphan-production-clusters');
const { isFallbackPublishDate } = require('./lib/fallback-date-source');
const { normalizeOutlet } = require('./lib/review-normalization');
const { readArticle, withArticle, datedByItsPage } = require('./lib/hidden-review-text');
const { explainWithMarketGate, explainForVote } = require('./lib/own-run-holds');

const { makeClassAVeto } = require('./lib/cross-market-contamination');
const { parseDate } = require('./lib/date-utils');
const { listShowDirs } = require('./lib/list-show-dirs');
const { safeWriteReview, writeReviewFileAtomic } = require('./lib/review-write-guard');
const { laneBypasses } = require('./lib/opening-night-lane/trust-model');

const ROOT = path.join(__dirname, '..');
const { pool } = require('./lib/dual-model-client');
const WORKERS = 6;
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };

/**
 * Shows grouped by exact title. A title with one production has nowhere to move to, only its own page. Exact on purpose: sameShowTitle() also matches
 * prefixes ("Annie" and "Annie Get Your Gun"), fine for a prompt but not for choosing where a review may move.
 */
function titleGroups(shows) {
  const by = new Map();
  for (const s of shows) {
    const k = titleKey(s.title);
    if (k) (by.get(k) || by.set(k, []).get(k)).push(s);
  }
  return [...by.values()];
}

/**
 * Every hidden review worth asking about, UK tours first, then newest first.
 * textless: the ones with no stored article instead, to be fetched first (fetchTexts).
 * @returns {{rows:Array, scanned:number, skipped:object}}
 */
function collectRows(shows, dir, { target = null, ukTours = false, leased = new Set(), now = Date.now(), textless = false } = {}) {
  const rows = [];
  const skipped = {};
  let scanned = 0;
  const skip = (why) => { skipped[why] = (skipped[why] || 0) + 1; };
  for (const group of titleGroups(shows)) {
    const files = new Map();
    for (const s of group) {
      let names = [];
      try { names = fs.readdirSync(path.join(dir, s.id)).filter((f) => f.endsWith('.json')); } catch { /* no reviews yet */ }
      files.set(s.id, names.map((f) => ({ f, d: readJson(path.join(dir, s.id, f)) })).filter((x) => x.d));
      scanned += names.length;
    }
    const counted = new Map(); // filled on first use: explainExclusion on every file is the slow part
    const countedOn = (s) => counted.get(s.id) || counted.set(s.id, files.get(s.id)
      .filter((x) => !x.d.duplicateOf && !explainWithMarketGate(x.d, s, path.join(dir, s.id, x.f))).map((x) => x.d)).get(s.id);
    for (const host of group) {
      for (const { f, d } of files.get(host.id)) {
        if (!R.isHiddenAsOtherRun(d)) continue;
        const undated = R.isUndated(d);
        if (undated && group.length > R.MAX_UNDATED_RUNS) { skip('no-date-too-many-runs'); continue; }
        const possible = undated ? R.runsForUndated(group, now) : null;
        let runs = undated ? possible.filter((s) => s.id !== host.id) : R.runsOnDate(d, host, group, now);
        // Dated inside its own page's run and not judged before: the flag itself may be the mistake.
        const own = (undated ? possible.includes(host) : R.runsOnDate(d, null, [host], now).length) && !R.ownPageHold(d) ? host : null;
        const fits = own ? [...runs, host] : runs;
        if (!fits.length || (target && !fits.some((r) => r.id === target)) || (ukTours && !fits.some((r) => isUkTourVenue(r.venue)))) continue;
        const bare = R.storedBody(d).trim().length < R.MIN_BODY;
        if (bare !== textless) { if (bare) skip('no-stored-article'); continue; }
        if (textless && !R.mayFetch(d, now)) { skip('no-page-to-read'); continue; }
        if (isFallbackPublishDate(d)) { skip('date-is-a-guess'); continue; }
        // Any fitting run under a lease waits as a whole: dropping it would change the question and pay for the vote twice.
        if (leased.has(host.id) || runs.some((r) => leased.has(r.id))) { skip('opening-night-lease'); continue; }
        // A copy marked as a duplicate of this file would lose its reason not to count here, unless it is hidden itself.
        if (files.get(host.id).some((x) => x.d.duplicateOf === f && (x.d.wrongProduction !== true || laneBypasses(x.d, 'wrongProduction')))) { skip('has-local-copies'); continue; }
        // This article already counts on some run of the title: it has its page.
        if (d.url && group.some((s) => countedOn(s).some((t) => t.url && urlKey(t.url) === urlKey(d.url)))) { skip('already-counts-on-a-run'); continue; }
        let why = null;
        runs = runs.filter((r) => {
          const there = files.get(r.id);
          const problem = R.alreadyCounted(d, countedOn(r), normalizeOutlet) ? 'already-on-that-page'
            : listedRehomeProblem(d, r, { destExists: there.some((x) => x.f === f), liveUrlsOnTarget: new Set(there.filter((x) => x.d.url).map((x) => urlKey(x.d.url))), allowUndated: true });
          why = problem || why;
          return !problem;
        });
        const back = own && !R.alreadyCounted(d, countedOn(host), normalizeOutlet) ? host : null;
        if (!runs.length && !back) { skip(why || 'already-on-that-page'); continue; }
        if (R.isSettled(d, runs, now, back)) { skip('already-asked'); continue; }
        rows.push({ rel: `${host.id}/${f}`, d, host, back, runs, group, undated, date: reviewDateMs(d) || 0, tour: !undated && runs.some((r) => isUkTourVenue(r.venue)), failures: (d[R.STAMP] || {}).failures || 0 });
      }
    }
  }
  rows.sort((a, b) => a.undated - b.undated || a.failures - b.failures || b.tour - a.tour || b.date - a.date || (a.rel < b.rel ? -1 : 1));
  return { rows, scanned, skipped };
}

/**
 * OpenAI and Gemini answer; Claude, the dearest, only stands in when one of them gives no answer, or breaks
 * the tie when one names a run and the other says none of them. On 60 live reviews
 * whose run is known (2026-12-30) the two sent none to a wrong run, so a third opinion on every move buys little.
 */
async function vote(row, voters, castVote) {
  const listed = R.listedRuns(row.d, row.host, row.runs, row.group);
  const prompt = R.buildPrompt(row.d, listed);
  const parse = (t) => R.parseChoice(t, listed);
  const first = voters.filter((v) => v.model !== 'claude');
  let votes = await castVote(first, prompt, parse);
  if (votes.filter((v) => v.verdict).length < 2 || (!row.undated && R.openQuestion(votes, listed, row.runs))) votes = [...votes, ...await castVote(voters.filter((v) => v.model === 'claude'), prompt, parse)];
  const decide = () => R.decide(votes, listed, row.runs, row.back, row.undated ? row : null);
  let decision = decide();
  if (decision.verdict === R.NO_PROOF && votes.length < 3) { votes = [...votes, ...await castVote(voters.filter((v) => v.model === 'claude'), prompt, parse)]; decision = decide(); }
  if (decision.verdict === R.NO_PROOF) decision = { action: 'failed', verdict: null }; // Claude gave no answer: asked again next run
  return { votes, decision };
}

// A "none of these" stays on record: a two-to-one move is not the unanimous vote that outranks the date rule (votedReviewOfThisRun).
/**
 * Download the article of hidden reviews stored without one (BRO-10339). Each stays hidden; the vote after this decides.
 * @param {(url:string) => Promise<{html:string|null, via:string|null}>} o.getPage
 * @returns {Promise<{kinds:object, problems:number}>} problems: pages paid for whose result was not saved
 */
async function fetchTexts(rows, { dir, getPage, untilMs = Infinity, pageMs = 180000 }) {
  const kinds = {};
  let problems = 0;
  const done = await pool(rows, WORKERS, async (row) => {
    const { url, criticName: critic, outletId } = row.d;
    let got = { why: 'later' };
    if (Date.now() < untilMs) {
      let page = null;
      let timer; // one slow site must not use up the step's minutes
      try { page = await Promise.race([getPage(url), new Promise((r) => { timer = setTimeout(r, pageMs, null); })]); } catch { /* same as no page */ }
      clearTimeout(timer);
      page = page || { html: null, via: null };
      try { got = { ...readArticle(page, { url, critic, outletId, title: row.host.title }), via: page.via }; } catch { got = { why: 'unreadable' }; }
      const file = path.join(dir, row.rel);
      const d = readJson(file);
      if (!d || d.url !== url) got = { why: 'changed-meanwhile' };
      else {
        const w = safeWriteReview(file, withArticle(d, got));
        if (w && w.wrote === false) { problems++; got = { why: 'write-refused' }; }
      }
      console.log(`[hidden-sibling] ${row.rel}: fetch ${got.why}`);
    }
    kinds[got.why] = (kinds[got.why] || 0) + 1;
  });
  const crashed = done.filter((x) => x && x.error); // pool() turns a throw into a result
  for (const c of crashed) console.error(`[hidden-sibling] fetch crashed: ${c.error}`);
  return { kinds, problems: problems + crashed.length };
}

const asReviewVotes = (votes) => Object.fromEntries(votes.filter((v) => v.verdict).map((v) => [v.model, v.verdict === R.OTHER ? 'other' : 'review']));

/** The other copy of this article, or this critic, may have been moved a moment ago: read the pages again. */
function countsNow(row, target, dir) {
  const files = (id) => { try { return fs.readdirSync(path.join(dir, id)).filter((f) => f.endsWith('.json')); } catch { return []; } };
  for (const s of row.group) {
    const all = files(s.id).map((f) => ({ f, d: readJson(path.join(dir, s.id, f)) }))
      .filter(({ d }) => d && !d.duplicateOf && (s.id === target.id || (d.url && row.d.url && urlKey(d.url) === urlKey(row.d.url))));
    const counted = all.filter(({ f, d }) => !explainWithMarketGate(d, s, path.join(dir, s.id, f))).map((x) => x.d);
    if (s.id === target.id ? R.alreadyCounted(row.d, counted, normalizeOutlet) : counted.length) return s.id;
  }
  return null;
}

/** The review already counted on that page that this one repeats, read again so a move made a moment ago is seen. */
function copyThere(next, row, show, dir) {
  const folder = path.join(dir, show.id);
  let files = [];
  try { files = fs.readdirSync(folder).filter((f) => f.endsWith('.json')); } catch { return null; }
  const counted = files.map((f) => ({ f, d: readJson(path.join(folder, f)) }))
    .filter(({ f, d }) => d && `${show.id}/${f}` !== row.rel && !d.duplicateOf && !explainWithMarketGate(d, show, path.join(folder, f)));
  return R.copyOf(next, counted);
}

/** Which pages hold each stored text, so a move compares its own against a few pages and not all 6,000 (6 s each). */
function bodyIndex(dir) {
  const index = new Map();
  const add = (id, d) => { const k = bodyKey(d && d.fullText); if (k) (index.get(k) || index.set(k, new Set()).get(k)).add(id); };
  for (const id of listShowDirs(dir, { silent: true })) for (const f of fs.readdirSync(path.join(dir, id))) if (f.endsWith('.json')) add(id, readJson(path.join(dir, id, f)));
  return { add, pages: (d) => [...(index.get(bodyKey(d.fullText)) || [])] };
}

/**
 * Would the site's zero-tolerance date rule still call this another run's review on that page? The vote outranks the rule
 * inside a run whose end is known (isVotedOwnRunReview); past that, showing it only trips the alarm (BRO-9676).
 */
const datedLikeAnotherRun = (next, show, group) => makeClassAVeto(group, parseDate)(next, show);

/** The placed review with its page's own date (BRO-9312), unless that is outside the run (a site move re-dates old pages) or would hide it again: then it stays undated, as before. */
function withPageDate(next, show, group, file) {
  const dated = datedByItsPage(next, show);
  return dated && R.runsOnDate(dated, null, [show]).length && !datedLikeAnotherRun(dated, show, group) && !explainForVote(dated, show, file) ? dated : next;
}

/** Every model names the page it is hidden on: stop hiding it there. Returns null when done, or why it stayed. */
function releaseOne(row, votes, dir, index = bodyIndex(dir)) {
  const now = countsNow(row, row.host, dir);
  if (now) return now === row.host.id ? 'already-on-that-page' : `already-counts-on ${now}`;
  const file = path.join(dir, row.rel);
  const { next: cleared, held } = R.clearForTarget(readJson(file), (d) => explainForVote(d, row.host, file), asReviewVotes(votes), Date.now(), row.host.id);
  if (held) return `held-there-by ${held}`;
  if (datedLikeAnotherRun(cleared, row.host, row.group)) return 'dated-like-another-run';
  const next = withPageDate(cleared, row.host, row.group, file);
  next.showId = row.host.id; // some still name the page they were first filed on
  const m = { data: next, from: file, to: file, host: row.host.id };
  const borrowed = dropBorrowedBodies([m], dir, [...new Set([row.host.id, ...index.pages(next)])]);
  if (borrowed.length) return `same-text-as ${borrowed[0].twin}`;
  const copy = copyThere(m.data, row, row.host, dir);
  if (copy) return `same-text-as ${row.host.id}/${copy}`;
  const before = fs.readFileSync(file, 'utf8');
  const w = safeWriteReview(file, m.data);
  if (w && w.wrote === false) return `write-refused ${w.skipped || ''}`;
  // The write guard may put a field back. Then the page still hides it, so leave the file as it was.
  const still = explainForVote(readJson(file), row.host, file);
  if (still) { writeReviewFileAtomic(file, before); return `held-there-by ${still}`; }
  index.add(row.host.id, next);
  return null;
}

/** Move one voted review. Returns null when moved, or why it stayed. */
function moveOne(row, targetId, votes, shows, dir, index = bodyIndex(dir)) {
  const target = shows.find((s) => s.id === targetId);
  const now = countsNow(row, target, dir);
  if (now) return now === targetId ? 'already-on-that-page' : `already-counts-on ${now}`;
  const { moves, skipped } = plan({ [targetId]: [row.rel] }, shows, dir, { allowUndated: new Set([row.rel]), checkBodies: false });
  if (!moves.length) return (skipped[0] || {}).why || 'not-planned';
  const m = moves[0];
  const { next: cleared, held } = R.clearForTarget(m.data, (d) => explainForVote(d, target, m.to), asReviewVotes(votes), Date.now(), targetId);
  if (held) return `held-there-by ${held}`;
  if (datedLikeAnotherRun(cleared, target, row.group)) return 'dated-like-another-run';
  const next = withPageDate(cleared, target, row.group, m.to);
  m.data = next;
  // Checked last, once a parked body is back: the rebuild keeps one copy per text, so a borrowed one could drop a real review.
  const borrowed = dropBorrowedBodies([m], dir, [...new Set([row.host.id, targetId, ...index.pages(next)])]);
  if (borrowed.length) return `same-text-as ${borrowed[0].twin}`;
  const copy = copyThere(m.data, row, target, dir);
  if (copy) return `same-text-as ${targetId}/${copy}`;
  applyMoves([m]);
  index.add(targetId, next);
  return null;
}

/** Vote on each row and act on it. */
async function settle(rows, { shows, dir, voters, castVote, totalUsd = () => 0, maxUsd = Infinity, apply = false }) {
  const results = [];
  let problems = 0;
  let index = null;
  const done = await pool(rows, WORKERS, async (row) => {
    if (totalUsd() >= maxUsd) { results.push({ file: row.rel, action: 'deferred' }); return; }
    const { votes, decision } = await vote(row, voters, castVote);
    const tally = votes.map((v) => `${v.model}=${v.verdict || 'err'}`).join(' ');
    // Out of budget is no answer: leave the file for the next run instead of counting a failure on it.
    if (decision.action === 'failed' && votes.some((v) => /spend cap/i.test(v.error || ''))) { results.push({ file: row.rel, action: 'deferred' }); return; }
    let action = decision.verdict || 'failed';
    let stamp = decision;
    // Everything below is synchronous, so two workers never touch the same page at once.
    const acts = decision.action === 'move' || decision.action === 'release';
    if (acts) {
      const moving = decision.action === 'move';
      const why = !apply ? null : moving
        ? moveOne(row, decision.targetId, votes, shows, dir, index = index || bodyIndex(dir))
        : releaseOne(row, votes, dir, index = index || bodyIndex(dir));
      action = why ? `kept (${why})` : moving ? `move -> ${decision.targetId}` : 'back on its own page';
      if (why) stamp = { ...decision, action: 'keep', verdict: `kept: ${why}` };
    }
    if (apply && !(acts && stamp === decision)) {
      const file = path.join(dir, row.rel);
      const w = safeWriteReview(file, { ...readJson(file), [R.STAMP]: R.stampFor(row.d, row.runs, stamp, Date.now(), votes.filter((v) => v.verdict).length) });
      if (w && w.wrote === false) { problems++; action += ` [stamp refused: ${w.skipped || 'unknown'}]`; }
    }
    results.push({ file: row.rel, action, target: decision.targetId, tour: row.tour, votes: tally, why: votes.map((v) => v.why || v.error) });
    console.log(`[hidden-sibling] ${row.rel}: ${action} (${tally})`);
  });
  const crashed = done.filter((x) => x && x.error); // pool() turns a throw into a result
  for (const c of crashed) console.error(`[hidden-sibling] crashed: ${c.error}`);
  problems += crashed.length;
  return { results, problems };
}

async function main(argv) {
  if (hasHelpFlag(argv)) { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); return 0; }
  if (process.env.HIDDEN_SIBLING_REFILE_DISABLED === 'true') { console.log('[hidden-sibling] disabled by HIDDEN_SIBLING_REFILE_DISABLED'); return 0; }
  const arg = (n) => { const a = argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
  const known = /^--(apply|count|uk-tours|(limit|max-usd|target|json|fetch|fetch-min)=.+)$/;
  const bad = argv.find((a) => !known.test(a));
  if (bad) { console.error(`unknown argument ${bad}`); return 2; }
  const APPLY = argv.includes('--apply');
  const LIMIT = Number(arg('limit') || 30);
  const MAX_USD = Number(arg('max-usd') || 2);
  const FETCH = Number(arg('fetch') || 0);
  const FETCH_MIN = Number(arg('fetch-min') || 6);
  if (!(LIMIT > 0) || !(MAX_USD > 0) || !(FETCH >= 0) || !(FETCH_MIN > 0)) { console.error('--limit, --max-usd, --fetch and --fetch-min need positive numbers'); return 2; }
  const dir = require('./lib/review-texts-dir').resolveReviewTextsDir();
  const raw = readJson(path.join(ROOT, 'data', 'shows.json'));
  const shows = (raw && (raw.shows || raw)) || [];
  const leaseGuard = require('./lib/opening-night-lane/lease-guard');
  if (APPLY) leaseGuard.syncNow(); // the push re-syncs right before it enforces, so read the same leases
  const leased = new Set(leaseGuard.writeBlockedShowIds().shows);
  const wanted = { target: arg('target'), ukTours: argv.includes('--uk-tours'), leased };
  let unsaved = 0;
  if (FETCH && APPLY && !argv.includes('--count')) {
    const bare = collectRows(shows, dir, { ...wanted, textless: true }).rows;
    const { fetchPage, cleanup } = require('./lib/scraper');
    const { fetchWithArchiveFallback } = require('./lib/fetch-archive-fallback');
    const getPage = (url) => fetchWithArchiveFallback(url, { fetchPageFn: (u) => fetchPage(u, { source: 'hidden-sibling' }) });
    const { kinds, problems: lost } = await fetchTexts(bare.slice(0, FETCH), { dir, getPage, untilMs: Date.now() + FETCH_MIN * 60000 });
    unsaved = lost;
    await cleanup().catch(() => {});
    console.log(`[hidden-sibling] articles fetched: ${Object.entries(kinds).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}; ${bare.length} hidden review(s) had no stored article`);
  }
  const { rows, scanned, skipped } = collectRows(shows, dir, wanted);
  if (scanned < 100) { console.error(`[hidden-sibling] only ${scanned} review files found; the corpus did not load`); return 1; }
  console.log(`[hidden-sibling] ${rows.length} hidden review(s) may belong to another run or were hidden by mistake (${rows.filter((r) => r.tour).length} UK tour); not asked: ${Object.entries(skipped).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}`);
  if (argv.includes('--count')) return 0;

  const { buildVoters, castVote } = require('./lib/model-vote');
  const { voters, totalUsd } = buildVoters({ maxUsd: MAX_USD });
  if (voters.length < 2) { console.error('[hidden-sibling] fewer than two model keys: nothing can be settled'); return 1; }
  const { results, problems } = await settle(rows.slice(0, LIMIT), { shows, dir, voters, castVote, totalUsd, maxUsd: MAX_USD, apply: APPLY });
  const kinds = {};
  for (const r of results) { const k = r.action.split(/ [(>-]/)[0]; kinds[k] = (kinds[k] || 0) + 1; }
  const line = `${APPLY ? 'applied' : 'dry run'}: ${Object.entries(kinds).map(([k, n]) => `${k} ${n}`).join(', ') || 'nothing to ask'}; ${Math.max(0, rows.length - LIMIT)} left; ~$${totalUsd().toFixed(3)}`;
  console.log(`[hidden-sibling] ${line}`);
  if (arg('json')) fs.writeFileSync(arg('json'), JSON.stringify({ apply: APPLY, results, usd: totalUsd() }, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) {
    const moved = results.filter((r) => /^(move|back)/.test(r.action)).map((r) => `- ${r.file}: ${r.action}`);
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Hidden reviews moved to the run they review (BRO-10305)\n${line}\n${moved.join('\n')}\n`); } catch { /* cosmetic */ }
  }
  if (results.length && results.every((r) => r.action === 'failed')) { console.error('[hidden-sibling] every vote failed'); return 1; }
  return problems || unsaved ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(`[hidden-sibling] ${e.stack || e.message}`); process.exitCode = 1; })
    .finally(() => setTimeout(() => process.exit(), 10000).unref()); // a page given up on may still be loading
}
module.exports = { collectRows, fetchTexts, titleGroups, moveOne, releaseOne, vote, settle };
