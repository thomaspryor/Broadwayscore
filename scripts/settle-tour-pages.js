#!/usr/bin/env node
'use strict';
/**
 * settle-tour-pages.js (BRO-9550): Tours To You pages that tour-page-class.js could not classify
 * (needsClassification rows in data/audit/tour-roundup-candidates.json) are settled by a 3-model vote that writes
 * the page's entry in data/tour-page-classes.json, the same store a person used to fill by hand. Rules, prompt and
 * quorum: scripts/lib/tour-page-vote.js. Runs in scrape-new-aggregators.yml before create-tour-entries.js.
 *
 *   node scripts/settle-tour-pages.js [--apply] [--limit=3] [--max-usd=0.3] [--time-budget-min=4]
 *   node scripts/settle-tour-pages.js --backtest [--max-usd=1]   replay over the human entries; writes the gate file
 *
 * --apply writes only when data/audit/tour-page-vote-backtest.json holds a backtest of the current prompt version
 * with no tracked/untracked difference and few type/parent differences (backtestAllowsWrites). A split is recorded in data/audit/tour-page-votes.json and asked again
 * after 30 days; a second split stays until the page's engagements change. Every --apply run records state._health
 * (gate open or why not); route-tour-candidates.js routes unclassified pages as before unless that health is recent
 * and the gate open. One time budget covers the backtest and the votes. Logs slugs and answers only.
 * Kill switch: TOUR_PAGE_VOTE_DISABLED=1.
 */
require('./lib/llm-usage-install'); // LLM spend meter before any client is built (BRO-5043)
const { hasHelpFlag } = require('./lib/cli-help.js');
if (hasHelpFlag(process.argv.slice(2))) {
  console.log('Usage:\n  node scripts/settle-tour-pages.js [--apply] [--limit=3] [--max-usd=0.3] [--time-budget-min=4]\n  node scripts/settle-tour-pages.js --backtest [--max-usd=1]');
  process.exit(0);
}
const fs = require('fs');
const path = require('path');
const V = require('./lib/tour-page-vote');

const ROOT = path.join(__dirname, '..');
const CANDIDATES = path.join(ROOT, 'data', 'audit', 'tour-roundup-candidates.json');
const STATE = path.join(ROOT, 'data', 'audit', 'tour-page-votes.json');
const BACKTEST = path.join(ROOT, 'data', 'audit', 'tour-page-vote-backtest.json');
const SHOWS = path.join(ROOT, 'data', 'shows.json');

const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
const num = (v, d) => { if (v === null || v === undefined || v === '') return d; const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : d; };
const APPLY = process.argv.includes('--apply');
const BACKTEST_MODE = process.argv.includes('--backtest');
const LIMIT = num(arg('limit'), 3);
const MAX_USD = num(arg('max-usd'), BACKTEST_MODE ? 1 : 0.3);
const { parseTimeBudgetMin, createRunBudget } = require('./lib/run-budget');
// One budget for the backtest and the votes together (run-budget.js: stop cleanly before the step timeout).
const budget = createRunBudget(parseTimeBudgetMin(process.argv.slice(2)) || (BACKTEST_MODE ? 30 : 4));

const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return d; throw e; } };

/** Engagement rows, a Wikipedia lead and the similar tracked show for one page. */
async function pageFacts(slug, knownTitle, shows) {
  const { fetchSchedule } = require('./lib/tours-to-you');
  const { parseTourSchedule, proseOnly } = require('./lib/tour-schedule');
  const { fetchWikiArticle } = require('./enrich-tour-dates');
  const { similarTrackedShow, pageTitleFromHtml } = require('./lib/tour-page-class');
  const fallback = (url) => { usedScraper = true; return require('./lib/scraper').fetchPage(url); };
  const { html } = await fetchSchedule({ id: null, title: knownTitle, tourScheduleSlug: slug }, fallback);
  const rows = parseTourSchedule(html);
  // The page's own title, as discovery reads it (tour-discovery.js); a URL slug is never a title.
  const title = (html && pageTitleFromHtml(html)) || knownTitle || null;
  if (!title) return { rows, wikiLead: '', similarTracked: [], title: null };
  let wikiLead = '';
  try {
    const a = await fetchWikiArticle(title, { requireTour: false });
    if (a) wikiLead = proseOnly(a.text).replace(/\{\{[^{}]*\}\}/g, ' ').replace(/\[\[(?:[^|\]]*\|)?([^\]]*)\]\]/g, '$1').replace(/'{2,}/g, '').replace(/\s+/g, ' ').trim();
  } catch (e) { console.log(`  ${slug}: wikipedia failed (${e.message})`); }
  // Every tracked show with a similar title (up to 4), not only the first: Million Dollar Quartet Christmas is a
  // tour of the Christmas show, not of the 2010 Broadway run that sorts first.
  const similarTracked = [];
  // Only shows a tour may be filed under (parseAnswer accepts no other parent): not our own tours, which would answer
  // for the page they came from, and not UK shows, which would leave the models no valid answer but 'event'.
  const { AUTO_TOUR_PARENT_CATEGORIES } = require('./lib/tour-family');
  let pool = shows.filter((s) => AUTO_TOUR_PARENT_CATEGORIES.includes(s.category || 'broadway'));
  for (let i = 0; i < 4; i++) {
    const like = similarTrackedShow(pool, slug, title);
    if (!like) break;
    similarTracked.push({ id: like.id, title: like.title, category: like.category });
    pool = pool.filter((s) => s !== like);
  }
  return { rows, wikiLead, similarTracked, title };
}

async function voteOn(voters, facts, title, slug, shows) {
  const { castVote } = require('./lib/model-vote');
  const prompt = V.buildPrompt({ title, slug, ...facts });
  const votes = await castVote(voters, prompt, (t) => V.parseAnswer(t, { similarTracked: facts.similarTracked, shows }));
  return { votes: votes.map((v) => ({ model: v.model, verdict: v.verdict, ...(v.error ? { error: v.error } : {}) })), result: V.settle(votes) };
}

let usedScraper = false;
// A page read can take ~2.5 min (fetchPage's paid tiers, then Playwright), so none starts with less left.
const ITEM_WORST_MS = 150000;
const overBudget = (totalUsd) => !budget.canStartItem(ITEM_WORST_MS) || totalUsd() >= MAX_USD;

/**
 * Replays the vote over the entries a person wrote in data/tour-page-classes.json (entries the vote wrote are never
 * its own evidence). Resumable: a partial backtest of the same prompt version and models continues where it stopped,
 * so a budget that cannot fit every case in one run still finishes over a few runs instead of restarting each time.
 */
async function backtest(voters, shows, totalUsd, prior) {
  const overrides = require('./lib/tour-page-class').loadTourPageClasses();
  const models = voters.map((v) => v.model);
  const resume = prior && prior.partial && prior.promptVersion === V.promptVersion() && JSON.stringify(prior.voters) === JSON.stringify(models);
  const out = resume
    ? { ...prior, partial: false, rows: [...(prior.rows || [])], done: [...(prior.done || [])] }
    : { promptVersion: V.promptVersion(), voters: models, at: new Date().toISOString(), cases: 0, agree: 0, classDiff: 0, detailDiff: 0, split: 0, skipped: 0, rows: [], done: [] };
  if (resume) console.log(`resuming the backtest (${out.done.length} page(s) already done)`);
  const done = new Set(out.done);
  const usdBefore = totalUsd();
  for (const [slug, o] of Object.entries(overrides)) {
    if (slug === '_doc' || !o || typeof o !== 'object' || V.writtenByVote(o) || done.has(slug)) continue;
    const human = V.canonicalOf(o);
    const mark = () => { done.add(slug); out.done.push(slug); };
    if (!human) { out.skipped++; mark(); continue; }
    if (overBudget(totalUsd)) { console.log('budget reached; the backtest continues from here next run'); out.partial = true; break; }
    let facts;
    try { facts = await pageFacts(slug, o.title || null, shows); } catch (e) { console.log(`  ${slug}: page read failed (${e.message}); next run`); out.partial = true; continue; }
    if (!facts.title || (!facts.rows.length && human !== 'event')) { out.skipped++; mark(); console.log(`  ${slug}: ${facts.title ? 'page has no engagements now' : 'no page title'}; skipped`); continue; }
    const { votes, result } = await voteOn(voters, facts, facts.title, slug, shows);
    out.cases++;
    const diff = result.outcome === 'decided' ? V.differenceKind(result.verdict, human) : undefined;
    const verdict = result.outcome !== 'decided' ? 'split' : diff === null ? 'agree' : `${diff}Diff`;
    out[verdict]++;
    mark();
    out.rows.push({ slug, human, vote: result.outcome === 'decided' ? result.verdict : null, outcome: verdict, answers: votes.map((v) => `${v.model}:${v.verdict || 'none'}`) });
    console.log(`  ${slug}: human ${human}; vote ${result.outcome === 'decided' ? result.verdict : result.outcome} -> ${verdict}`);
  }
  out.usd = Number(((resume ? prior.usd || 0 : 0) + totalUsd() - usdBefore).toFixed(4));
  fs.writeFileSync(BACKTEST, JSON.stringify(out, null, 2) + '\n');
  console.log(`backtest${out.partial ? ' (partial)' : ''}: ${out.cases} cases, ${out.agree} agree, ${out.classDiff} wrong-side or wrong-parent, ${out.detailDiff} type differences, ${out.split} split, ${out.skipped} skipped, $${out.usd}`);
  return out;
}

async function main() {
  const state = readJson(STATE, {});
  const saveState = () => { if (APPLY) fs.writeFileSync(STATE, JSON.stringify(state, null, 2) + '\n'); };
  // Recorded on every --apply run, so route-tour-candidates.js knows whether the vote is settling pages right now.
  const health = (gateOk, why, extra = {}) => { state._health = { at: new Date().toISOString(), gateOk, ...(why ? { why } : {}), ...extra }; saveState(); };
  if (process.env.TOUR_PAGE_VOTE_DISABLED === '1') { console.log('TOUR_PAGE_VOTE_DISABLED=1: nothing to do'); health(false, 'switched off'); return; }
  // No default: an empty catalog would silently hide every similar tracked show from the vote.
  const shows = JSON.parse(fs.readFileSync(SHOWS, 'utf8')).shows;
  const { buildVoters } = require('./lib/model-vote');
  const { voters, totalUsd } = buildVoters({ maxUsd: MAX_USD });
  if (voters.length < 2) { console.log(`only ${voters.length} model key(s) set; a vote needs two. Nothing done.`); health(false, `${voters.length} model key(s)`); return; }
  if (BACKTEST_MODE) return backtest(voters, shows, totalUsd, readJson(BACKTEST, null));

  // The gate's evidence is made here, by machine, never by a person: a run with --apply and no backtest of this prompt
  // version (or one taken with fewer models than this run has) replays the vote over the human entries first, once.
  let recorded = readJson(BACKTEST, null);
  const stale = !recorded || recorded.partial || recorded.promptVersion !== V.promptVersion() || (recorded.voters || []).length < voters.length;
  if (APPLY && stale && process.env.TOUR_PAGE_VOTE_AUTO_BACKTEST !== '0') {
    console.log('no backtest for this prompt version and these models; running it first');
    recorded = await backtest(voters, shows, totalUsd, recorded);
  }
  const gate = V.backtestAllowsWrites(recorded);
  const write = APPLY && gate.ok;
  if (APPLY && !gate.ok) console.log(`writes held: ${gate.why} (the backtest reruns on its own); no votes until it opens`);
  const { openTourCandidates } = require('./lib/tour-roundup-candidate');
  const { loadTourPageClasses, OVERRIDES_PATH, overrideProblems } = require('./lib/tour-page-class');
  const rows = readJson(CANDIDATES, []);
  const overrides = loadTourPageClasses();
  const all = openTourCandidates(rows, shows, { overrides })
    .filter((c) => c.needsClassification && c.tourScheduleSlug && !c.ended)
    .filter((c, i, a) => a.findIndex((x) => x.tourScheduleSlug === c.tourScheduleSlug) === i);
  const todo = all.filter((c) => V.shouldVote({ entry: overrides[c.tourScheduleSlug], s: state[c.tourScheduleSlug], segmentStart: c.segmentStart }));
  const splitFinal = all.filter((c) => !overrides[c.tourScheduleSlug] && (state[c.tourScheduleSlug] || {}).outcome === 'split-final').length;
  health(gate.ok, gate.ok ? '' : gate.why, { open: all.length, splitFinal });
  // A shut gate means nothing can be written, so an --apply run spends nothing voting (a hand run without --apply
  // still votes, as a dry run).
  if (APPLY && !gate.ok) { console.log(`${todo.length} unclassified page(s) wait for the gate to open`); console.log(`spend $${totalUsd().toFixed(4)}`); return; }
  console.log(`${todo.length} unclassified page(s) to vote on${todo.length > LIMIT ? ` (first ${LIMIT})` : ''}; ${splitFinal} left untracked after two splits`);
  for (const c of todo.slice(0, LIMIT)) {
    if (overBudget(totalUsd)) { console.log('budget reached; the rest wait for the next run'); break; }
    const slug = c.tourScheduleSlug;
    let facts;
    try { facts = await pageFacts(slug, c.title, shows); } catch (e) { console.log(`  ${slug}: page read failed (${e.message}); next run`); continue; }
    if (!facts.rows.length || !facts.title) { console.log(`  ${slug}: no engagements read; next run`); continue; }
    const { votes, result } = await voteOn(voters, facts, facts.title, slug, shows);
    console.log(`  ${slug}: ${votes.map((v) => `${v.model}:${v.verdict || 'none'}`).join(' ')} -> ${result.outcome}${result.verdict ? ` ${result.verdict}` : ''}`);
    if (result.outcome === 'no-quorum') { state[slug] = { at: new Date().toISOString(), outcome: 'no-quorum' }; saveState(); continue; } // models down: ask tomorrow
    if (result.outcome === 'split') {
      const prev = state[slug];
      state[slug] = { at: new Date().toISOString(), outcome: prev && prev.outcome === 'split' ? 'split-final' : 'split', segmentStart: c.segmentStart || null };
      saveState();
      continue;
    }
    const entry = V.toOverride(result.verdict, { title: facts.title, today: new Date() });
    const problems = overrideProblems({ [slug]: entry });
    if (problems.length) { console.log(`  ${slug}: not written (${problems.join('; ')})`); continue; }
    if (!write) { console.log(`  ${slug}: would write ${JSON.stringify(entry)}`); continue; } // not recorded: asked again once writes open
    // Re-read just before writing and only add the key: a person's entry (or another run's) always wins.
    const live = JSON.parse(fs.readFileSync(OVERRIDES_PATH, 'utf8'));
    if (live[slug]) { console.log(`  ${slug}: an entry appeared meanwhile; kept it`); continue; }
    live[slug] = entry;
    fs.writeFileSync(OVERRIDES_PATH, JSON.stringify(live, null, 2) + '\n');
    state[slug] = { at: new Date().toISOString(), outcome: 'decided', answer: result.verdict };
    saveState();
    console.log(`  ${slug}: wrote ${entry.class}${entry.parentId ? ` of ${entry.parentId}` : entry.type ? ` (${entry.type})` : ''}`);
  }
  console.log(`spend $${totalUsd().toFixed(4)}`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  // A Playwright fallback keeps Node alive until its browser closes (create-tour-entries.js does the same).
  .finally(() => (usedScraper ? require('./lib/scraper').cleanup().catch(() => {}) : Promise.resolve()).finally(() => process.exit(process.exitCode || 0)));
