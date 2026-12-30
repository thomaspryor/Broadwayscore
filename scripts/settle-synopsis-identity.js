#!/usr/bin/env node
'use strict';
/**
 * settle-synopsis-identity.js (BRO-10303): find descriptions that belong to another show and replace them, with no
 * person asked. Rules and reasons: scripts/lib/synopsis-identity.js.
 *
 *  1. Two or more models read every text not read since it last changed, 15 shows to a prompt.
 *  2. Anything one of them doubts, and any recent text with no recorded source, is looked up on the web.
 *  3. If that lookup finds a fault, a second engine looks it up on its own; where the two differ, the one that saw less
 *     is shown the other's finding and answers again. A text changes only when a lookup calls it wrong and either the
 *     other lookup or one of the readers in step 1 does too.
 *  4. The replacement comes from the pages found, passes the usual text checks and is read by every model again. With
 *     no replacement that passes, the text is cleared and the daily fill jobs look for one. The wrong text is
 *     remembered (synopsisRejected), so the source it came from cannot put it back.
 *
 * When the text is right and our people are wrong, both engines name the people; credits both give replace unsourced
 * ones that neither found. Hand-written texts are checked like any other: several of the wrong ones came from plans.
 *
 * synopsisCheck marks the text as read, so a daily run costs only new and changed texts.
 * Kill switch: SYNOPSIS_IDENTITY_DISABLED=true.
 *
 * Usage: node scripts/settle-synopsis-identity.js [--apply] [--show=ID,ID] [--limit=400] [--max-usd=2] [--time-budget-min=N]
 *        [--plan-out=FILE] writes the changes as a list for a fix plan instead of saving them
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `settle-synopsis-identity.js: find show descriptions that belong to another show and replace them.

Usage:
  node scripts/settle-synopsis-identity.js [--apply] [--show=ID,ID] [--limit=N] [--max-usd=X] [--time-budget-min=N] [--plan-out=FILE]

  Without --apply nothing is written. Needs OPENAI_API_KEY and GEMINI_API_KEY (both search the web).`;

const BATCH = 15;
const WORKERS = 6;
const LOOKUPS_PER_WORKER = 3;
const MIN_REMAINING_MS_TO_START = 7 * 60_000; // up to three web answers of two minutes in a row, then the vote
// 1.3% of texts were wrong in Dec 2026. Far more than that means a changed prompt or model, so nothing is written.
const MAX_BAD_RATE = 0.12;
const BAD_RATE_MIN = 60;

/** First replacement that passes the text checks and that every model accepts; null if none; undefined if the models gave no answer. */
async function pickReplacement(show, candidates, { voters, castVote, T }) {
  const { isValidSynopsis, classifyBadSynopsis } = require('./lib/synopsis-validation');
  const { gateScrapedSynopsis } = require('./lib/synopsis-fact-check');
  // Our people may be the wrong half, so the models judge the new text on title, venue and date alone.
  const bare = { ...show, cast: [], creativeTeam: [] };
  let noAnswer = false;
  for (const c of candidates) {
    if (!c || !c.replacement || !c.source) continue;
    const text = c.replacement;
    if (!isValidSynopsis(text, { title: show.title }) || classifyBadSynopsis({ ...show, synopsis: text }).bad) continue;
    if (!gateScrapedSynopsis(show, text, { showsById: {}, checkAuthor: false }).ok) continue;
    if (T.textHash(text) === T.textHash(show.synopsis)) continue;
    const votes = await castVote(voters, T.buildScreenPrompt([{ ...bare, synopsis: text }]), T.parseScreenReply);
    const said = votes.map((v) => v.verdict && v.verdict[0]).filter(Boolean);
    if (said.length < 2) { noAnswer = true; continue; }
    if (said.every((v) => v === 'ok' || v === 'unsure') && said.includes('ok')) return c;
  }
  return noAnswer ? undefined : null;
}

/**
 * One text through the web lookups. `said`: what the models that read it answered. If one saw a fault, one clean lookup
 * is not enough, and one lookup that agrees with it settles the matter (a ticket offer needs no second search).
 * @returns {{result:string, why?:string, pick?:object, doubt?:string}|null} null = no answer, ask again next run
 */
async function lookUp(show, { ask, voters, castVote, T, said = [] }) {
  const doubted = T.isSuspect(said);
  const prompt = T.buildWebPrompt(show);
  let first = await ask('openai', prompt);
  if (!first) return null;
  if (first.verdict === 'ok' && !doubted) return { result: 'stands' };
  let second = await ask('gemini', prompt);
  if (!second) return null;
  if (T.settle(first, second, said) === 'split') {
    // The one that saw less is shown the other's finding and answers again.
    if (T.severity(second.verdict) > T.severity(first.verdict)) first = await ask('openai', T.buildRecheckPrompt(show, second)) || first;
    else second = await ask('gemini', T.buildRecheckPrompt(show, first)) || second;
  }
  const outcome = T.settle(first, second, said);
  const why = [first, second].sort((a, b) => T.severity(b.verdict) - T.severity(a.verdict))[0];
  if (outcome === 'split') return { result: 'stands', doubt: why.verdict };
  if (outcome === 'people') {
    const [a, b] = await Promise.all(['openai', 'gemini'].map((e) => ask(e, T.buildPeoplePrompt(show), T.parsePeopleReply)));
    if (!a || !b) return null; // asked again next run
    const team = T.agreedTeam(show.creativeTeam, a, b);
    return { result: 'people', why: why.why, ...(team ? { team } : {}) };
  }
  if (outcome !== 'bad') return { result: outcome };
  const pick = await pickReplacement(show, [first, second], { voters, castVote, T });
  if (pick === undefined) return null; // an outage must not clear a text
  // A tour always carries a description (tour-runtime-coverage.test.mjs), so with nothing better its text stays.
  if (!pick && show.category === 'tour') return { result: 'stands', doubt: why.verdict };
  return { result: 'bad', why: why.why, pick };
}

/** Write one outcome onto the show. Exported for the test. */
function applyOutcome(show, outcome, at, T = require('./lib/synopsis-identity')) {
  const { setSynopsis, clearSynopsis } = require('./lib/synopsis-source');
  const check = { at, result: outcome.result };
  if (outcome.result === 'bad') {
    show.synopsisRejected = [...new Set([...(show.synopsisRejected || []), T.textHash(show.synopsis)])].slice(-5);
    if (outcome.pick) { setSynopsis(show, outcome.pick.replacement, 'web-check'); check.source = outcome.pick.source; } else clearSynopsis(show);
    check.result = outcome.pick ? 'rewritten' : 'cleared';
    check.why = outcome.why;
  } else if (outcome.result === 'people') {
    check.why = outcome.why;
    if (outcome.team) { show.creativeTeam = outcome.team; check.result = 'credits-replaced'; }
  } else if (outcome.doubt) check.doubt = outcome.doubt;
  show.synopsisCheck = { ...check, key: T.checkKey(show) };
  return show;
}

async function main() {
  if (process.env.SYNOPSIS_IDENTITY_DISABLED === 'true') { console.log('SYNOPSIS_IDENTITY_DISABLED=true: nothing to do'); return; }
  const argv = process.argv.slice(2);
  const arg = (name, dflt) => { const a = argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.split('=').slice(1).join('=') : dflt; };
  const APPLY = argv.includes('--apply');
  const MAX_USD = Number(arg('max-usd', 2)) || 2;
  const LIMIT = Number(arg('limit', 400)) || 400;
  const only = new Set(arg('show', '').split(',').filter(Boolean));
  if (argv.some((x) => x.startsWith('--show=')) && !only.size) { console.error('--show is empty: name at least one show'); process.exitCode = 2; return; }
  const T = require('./lib/synopsis-identity');
  const { loadShows, saveShows } = require('./lib/shows-write-guard');
  const { buildVoters, castVote } = require('./lib/model-vote');
  const { pool } = require('./lib/dual-model-client');
  const { runOpenAI, runGemini, costOf } = require('./lib/aeo-visibility');
  const { parseTimeBudgetMin, createRunBudget } = require('./lib/run-budget');

  const data = loadShows();
  const due = (data.shows || data).filter((s) => T.isIdentityCandidate(s) && (!only.size || only.has(s.id)))
    .sort((a, b) => (a.status === 'closed') - (b.status === 'closed') || String(b.openingDate || '9').localeCompare(String(a.openingDate || '9')));
  const batch = due.slice(0, LIMIT);
  console.log(`Descriptions not read since they last changed: ${due.length}; this run: ${batch.length}${APPLY ? '' : ' (dry run)'}`);
  if (!batch.length) return;
  const { voters, totalUsd } = buildVoters({ maxUsd: MAX_USD, claudeMaxTokens: 600 });
  if (!process.env.OPENAI_API_KEY || !process.env.GEMINI_API_KEY) { console.log('::warning::this check needs both OPENAI_API_KEY and GEMINI_API_KEY. Nothing settled.'); process.exitCode = 1; return; }
  const budget = createRunBudget(parseTimeBudgetMin(argv));
  let webUsd = 0;
  const canStart = () => totalUsd() + webUsd < MAX_USD && budget.canStartItem(MIN_REMAINING_MS_TO_START);
  const engines = { openai: runOpenAI, gemini: runGemini };
  const ask = async (engine, prompt, parse = T.parseWebReply, again = true) => {
    try { const r = await engines[engine](prompt); webUsd += costOf(engine, r.usage) || 0; return parse(r.text); } catch (e) {
      if (again) { await new Promise((r) => setTimeout(r, 5000)); return ask(engine, prompt, parse, false); }
      console.log(`  ${engine} lookup failed: ${String(e.message).slice(0, 100)}`);
      return null;
    }
  };

  const at = new Date().toISOString().slice(0, 10);
  let settled = []; // { show, outcome }
  let unread = 0;
  let deferred = 0;
  const groups = [];
  for (let i = 0; i < batch.length; i += BATCH) groups.push(batch.slice(i, i + BATCH));
  // A group is finished, lookups included, before its worker takes the next: a run that stops early leaves whole groups.
  const work = pool(groups, WORKERS, async (group) => {
    if (!canStart()) { deferred += group.length; return; }
    const votes = await castVote(voters, T.buildScreenPrompt(group), T.parseScreenReply);
    const doubted = [];
    group.forEach((show, i) => {
      const said = votes.map((v) => v.verdict && v.verdict[i]).filter(Boolean);
      if (said.length < 2) { unread++; return; } // an outage: read again next time
      if (T.isSuspect(said) || T.isUnsourced(show)) doubted.push([show, said]); else settled.push({ show, outcome: { result: 'stands' } });
    });
    await pool(doubted, LOOKUPS_PER_WORKER, async ([show, said]) => {
      if (!canStart()) { deferred++; return; }
      const outcome = await lookUp(show, { ask, voters, castVote, T, said });
      if (outcome) settled.push({ show, outcome }); else unread++;
    });
  });

  // Slow engines must not cost the whole run: what is settled by the deadline is saved, the rest is read next time.
  const budgetMin = parseTimeBudgetMin(argv);
  let timer;
  await Promise.race([work, new Promise((r) => { if (budgetMin) timer = setTimeout(r, (budgetMin + 2) * 60_000); })]);
  clearTimeout(timer);
  settled = [...settled]; // later answers no longer count
  const bad = settled.filter((s) => s.outcome.result === 'bad');
  const people = settled.filter((s) => s.outcome.result === 'people');
  for (const { show, outcome } of bad) console.log(`  ${show.id}: ${outcome.pick ? `rewritten (${outcome.pick.source})` : 'cleared'}: ${outcome.why}\n    was: ${show.synopsis}`);
  for (const { show, outcome } of people) console.log(`  ${show.id}: description fine, our cast or credits are not${outcome.team ? ` (credits now ${outcome.team.map((m) => m.name).join(', ')})` : ''}: ${outcome.why}`);
  console.log(`[synopsis-identity] read ${settled.length}, wrong ${bad.length} (${bad.filter((b) => b.outcome.pick).length} rewritten), wrong people ${people.length}, no answer ${unread}, left for the next run ${deferred}; model spend $${(totalUsd() + webUsd).toFixed(2)}`);
  const planOut = arg('plan-out', '');
  if (planOut) require('fs').writeFileSync(planOut, JSON.stringify(settled.filter((s) => s.outcome.result !== 'stands').map(({ show, outcome }) => ({ id: show.id, old: show.synopsis, ...outcome })), null, 1));
  // A hand-picked list of suspects is expected to be mostly wrong.
  if (!only.size && settled.length >= BAD_RATE_MIN && bad.length / settled.length > MAX_BAD_RATE) {
    console.error(`::error::${bad.length} of ${settled.length} descriptions called wrong; that is a prompt or model problem. Nothing written.`);
    process.exitCode = 1;
    return;
  }
  if (APPLY && settled.length) {
    for (const { show, outcome } of settled) applyOutcome(show, outcome, at, T);
    saveShows(data);
  }
  if (unread > (batch.length - deferred) / 2) { console.log('::error::most descriptions got no answer: check the model keys'); process.exitCode = 1; }
}

if (require.main === module) {
  if (hasHelpFlag(process.argv)) { console.log(USAGE); process.exit(0); }
  main().then(() => process.exit(process.exitCode || 0)).catch((e) => { console.error(e); process.exit(1); });
}
module.exports = { main, lookUp, pickReplacement, applyOutcome };
