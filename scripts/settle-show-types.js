#!/usr/bin/env node
'use strict';
/**
 * settle-show-types.js (BRO-10182): correct shows filed under the wrong label (a musical, a stand-up set or an opera
 * shown as a PLAY), by model vote plus a web check. Rules and reasons: scripts/lib/show-type-settlement.js.
 *
 * Ordinary listings are read once: two or more models judge our synopsis, 20 shows to a prompt; where all of them name a
 * different kind, a web search has to name it too. typeCheck then marks the show as read, so a weekly run costs only
 * the new shows. Sibling mismatches use production sources first, including regional and historical listings with
 * no synopsis. A conclusive sourced vote is cached until its evidence changes (BRO-10466).
 * No person is asked. Kill switch: SHOW_TYPE_SETTLER_DISABLED=true.
 *
 * Usage: node scripts/settle-show-types.js [--apply] [--show=ID,ID] [--limit=400] [--max-usd=1] [--time-budget-min=N]
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `settle-show-types.js: correct shows filed under the wrong type, by model vote and a web check.

Usage:
  node scripts/settle-show-types.js [--apply] [--show=ID,ID] [--limit=N] [--max-usd=X] [--time-budget-min=N]

  Without --apply nothing is written. Needs OPENAI_API_KEY and one of ANTHROPIC_API_KEY, GEMINI_API_KEY.`;

const BATCH = 20;
const WORKERS = 6;
const MIN_REMAINING_MS_TO_START = 2.5 * 60_000; // one web answer may take 2 minutes
// More than this share moving means a changed prompt or model, not mislabelled shows (5% in Dec 2026).
const MAX_MOVE_RATE = 0.15;
const MOVE_RATE_MIN = 60;

async function main() {
  if (process.env.SHOW_TYPE_SETTLER_DISABLED === 'true') { console.log('SHOW_TYPE_SETTLER_DISABLED=true: nothing to do'); return; }
  const argv = process.argv.slice(2);
  const arg = (name, dflt) => { const a = argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.split('=').slice(1).join('=') : dflt; };
  const APPLY = argv.includes('--apply');
  const MAX_USD = Number(arg('max-usd', 1)) || 1;
  const LIMIT = Number(arg('limit', 400)) || 400;
  const only = new Set(arg('show', '').split(',').filter(Boolean));
  const T = require('./lib/show-type-settlement');
  const S = require('./lib/sibling-type-mismatch');
  const { loadShows, saveShows } = require('./lib/shows-write-guard');
  const { buildVoters, castVote } = require('./lib/model-vote');
  const { pool } = require('./lib/dual-model-client');
  const { runOpenAI, costOf } = require('./lib/aeo-visibility');
  const { parseTimeBudgetMin, createRunBudget } = require('./lib/run-budget');

  const data = loadShows();
  const due = S.selectTypeCandidates(data.shows || data).filter(({ show }) => !only.size || only.has(show.id));
  const batch = due.slice(0, LIMIT);
  console.log(`Shows needing a type check: ${due.length}; this run: ${batch.length} (${batch.filter(x => x.mismatch).length} sibling mismatches)${APPLY ? '' : ' (dry run)'}`);
  if (!batch.length) return;
  const { voters, totalUsd } = buildVoters({ maxUsd: MAX_USD, claudeMaxTokens: 600 });
  if (voters.length < 2 || !process.env.OPENAI_API_KEY) { console.log('::warning::a show type needs two model keys, one of them OpenAI for the web check. Nothing settled.'); process.exitCode = 1; return; }
  const budget = createRunBudget(parseTimeBudgetMin(argv));
  let webUsd = 0;
  const canStart = () => totalUsd() + webUsd < MAX_USD && budget.canStartItem(MIN_REMAINING_MS_TO_START);

  const at = new Date().toISOString().slice(0, 10);
  const checked = []; // { show, typeCheck, fields? }
  let unread = 0; // asked, no usable answer
  let deferred = 0; // out of time or money: next run
  const siblingIds = new Set(batch.filter(x => x.mismatch).map(x => x.show.id));
  // A synopsis can omit every song, or belong to another adaptation. Fetch production evidence BEFORE the vote.
  // Serial to keep this extra source check inside the existing run's spend and time budgets.
  // The first few sibling rows go before the ordinary batch, the rest after it (selectTypeCandidates orders them so).
  const readSiblings = async (rows) => { for (const { show, mismatch } of rows) {
    if (!canStart()) { deferred++; continue; }
    let web;
    try {
      const result = await runOpenAI(S.buildSiblingWebPrompt(show));
      webUsd += costOf('openai', result.usage) || 0;
      web = S.parseSiblingWebReply(result);
    } catch (e) { console.log(`  ${show.id}: sibling source check failed: ${String(e.message).slice(0, 100)}`); }
    if (!web) { unread++; checked.push(S.unresolvedSiblingType(mismatch, at)); continue; }
    if (!canStart()) { deferred++; continue; }
    const votes = await castVote(voters, S.buildSiblingVotePrompt(show, web), T.parseWebReply);
    const settled = S.settleSiblingType(mismatch, web, votes.map(v => v.verdict?.kind), at);
    if (settled) checked.push(settled);
    else { unread++; checked.push(S.unresolvedSiblingType(mismatch, at)); } // never a terminal "stands"
  } };
  const { first, rest } = S.splitSiblingQueue(batch);
  await readSiblings(first);
  const ordinary = batch.filter(x => !x.mismatch).map(x => x.show);
  const groups = [];
  for (let i = 0; i < ordinary.length; i += BATCH) groups.push(ordinary.slice(i, i + BATCH));
  const webCheck = async (show, kind) => {
    if (!canStart()) { deferred++; return; }
    let web = null;
    try { const r = await runOpenAI(T.buildWebPrompt(show)); webUsd += costOf('openai', r.usage) || 0; web = T.parseWebReply(r.text); } catch (e) { console.log(`  ${show.id}: web check failed: ${String(e.message).slice(0, 100)}`); }
    if (!web) { unread++; return; }
    if (web.kind !== kind) { checked.push({ show, typeCheck: { at, result: 'stands', text: kind, web: web.kind } }); return; }
    checked.push({ show, fields: T.fieldsFor(show, kind), typeCheck: { at, result: `was ${show.type}, is ${kind}`, source: web.source } });
  };
  // Each group is finished, web checks included, before the next one starts: a run that stops early leaves whole groups,
  // never a pile of suspects that would trip the move-rate stop below on every later run.
  await pool(groups, WORKERS, async (group) => {
    if (!canStart()) { deferred += group.length; return; }
    const votes = await castVote(voters, T.buildTextPrompt(group), T.parseTextReply);
    const suspects = [];
    group.forEach((show, i) => {
      const kinds = votes.map((v) => v.verdict && v.verdict[i]);
      if (kinds.filter(Boolean).length < 2) { unread++; return; } // an outage: read again next time
      const kind = T.unanimous(kinds);
      if (T.isMove(show.type, kind)) suspects.push([show, kind]);
      else checked.push({ show, typeCheck: { at, result: 'stands' } });
    });
    await Promise.all(suspects.map(([show, kind]) => webCheck(show, kind)));
  });

  await readSiblings(rest);

  const moves = checked.filter((c) => c.fields);
  for (const { show, fields, typeCheck } of moves) console.log(`  ${show.id}: ${typeCheck.result} -> ${JSON.stringify(fields)} (${typeCheck.source || 'no address given'})`);
  console.log(`[show-types] read ${checked.length}, moved ${moves.length}, no answer ${unread}, left for the next run ${deferred}; model spend $${(totalUsd() + webUsd).toFixed(2)}`);
  // This threshold is for the unselected synopsis population, not a batch selected for known disagreements.
  const ordinaryChecked = checked.filter(c => !siblingIds.has(c.show.id));
  if (ordinaryChecked.length >= MOVE_RATE_MIN && ordinaryChecked.filter(c => c.fields).length / ordinaryChecked.length > MAX_MOVE_RATE) {
    console.error(`::error::${moves.length} of ${checked.length} shows would change type; that is a prompt or model problem. Nothing written.`);
    process.exitCode = 1;
    return;
  }
  if (APPLY && checked.length) {
    for (const { show, fields, typeCheck } of checked) Object.assign(show, fields, { typeCheck });
    saveShows(data);
  }
  if (unread > (batch.length - deferred) / 2) { console.log('::error::most shows got no answer: check the model keys'); process.exitCode = 1; }
}

if (require.main === module) {
  if (hasHelpFlag(process.argv)) { console.log(USAGE); process.exit(0); }
  main().then(() => process.exit(process.exitCode || 0)).catch((e) => { console.error(e); process.exit(1); });
}
module.exports = { main };
