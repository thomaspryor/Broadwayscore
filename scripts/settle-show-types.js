#!/usr/bin/env node
'use strict';
/**
 * settle-show-types.js (BRO-10182): correct shows filed under the wrong label (a musical, a stand-up set or an opera
 * shown as a PLAY), by model vote plus a web check. Rules and reasons: scripts/lib/show-type-settlement.js.
 *
 * Each show is read once: two or more models judge our synopsis, 20 shows to a prompt; where all of them name a
 * different kind, a web search has to name it too. typeCheck then marks the show as read, so a weekly run costs only
 * the new shows. No person is asked. Kill switch: SHOW_TYPE_SETTLER_DISABLED=true.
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
  const { loadShows, saveShows } = require('./lib/shows-write-guard');
  const { buildVoters, castVote } = require('./lib/model-vote');
  const { pool } = require('./lib/dual-model-client');
  const { runOpenAI, costOf } = require('./lib/aeo-visibility');
  const { parseTimeBudgetMin, createRunBudget } = require('./lib/run-budget');

  const data = loadShows();
  const due = (data.shows || data).filter((s) => T.isTypeCandidate(s) && (!only.size || only.has(s.id)))
    .sort((a, b) => String(b.openingDate || '9').localeCompare(String(a.openingDate || '9')));
  const batch = due.slice(0, LIMIT);
  console.log(`Shows whose type was never checked: ${due.length}; this run: ${batch.length}${APPLY ? '' : ' (dry run)'}`);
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
  const groups = [];
  for (let i = 0; i < batch.length; i += BATCH) groups.push(batch.slice(i, i + BATCH));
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

  const moves = checked.filter((c) => c.fields);
  for (const { show, fields, typeCheck } of moves) console.log(`  ${show.id}: ${typeCheck.result} -> ${JSON.stringify(fields)} (${typeCheck.source || 'no address given'})`);
  console.log(`[show-types] read ${checked.length}, moved ${moves.length}, no answer ${unread}, left for the next run ${deferred}; model spend $${(totalUsd() + webUsd).toFixed(2)}`);
  if (checked.length >= MOVE_RATE_MIN && moves.length / checked.length > MAX_MOVE_RATE) {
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
