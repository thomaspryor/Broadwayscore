#!/usr/bin/env node
'use strict';
/**
 * settle-coverage-holes.js (BRO-9070): settles the coverage-holes rows that used to be routed to a person with
 * "read each text" (owner 2026-12-13: the pipeline is fully automated; models settle disputes). Rules and verdicts:
 * scripts/lib/coverage-hole-settlement.js. Runs in enrich-reviews.yml every 6h, before the review-texts push.
 *
 *   node scripts/settle-coverage-holes.js [--apply] [--show=ID] [--days=120] [--limit=40] [--max-usd=2] [--json=PATH]
 *
 * Dry run by default (votes are still cast, so a dry run costs the same model calls; nothing is written). Prints file
 * names, actions and vote counts only, never review text (public CI logs). Exit 0 even when some rows failed: the
 * failure counter on each file is what escalates (audit-coverage-holes.js --alert files a worker card after 3).
 */
require('./lib/llm-usage-install'); // LLM spend meter before any client is built (BRO-5043)
const { hasHelpFlag } = require('./lib/cli-help.js');
if (hasHelpFlag(process.argv.slice(2))) {
  console.log('Usage:\n  node scripts/settle-coverage-holes.js [--apply] [--show=ID] [--days=120] [--limit=40] [--max-usd=2] [--json=PATH]\n  Settles coverage-holes B (model vote), G (teaser excluded) and unqueued F (anchored re-score) rows. Dry run unless --apply.');
  process.exit(0);
}
const fs = require('fs');
const path = require('path');
const S = require('./lib/coverage-hole-settlement');

const ROOT = path.join(__dirname, '..');
const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
const APPLY = process.argv.includes('--apply');
const LIMIT = Number(arg('limit') || 40);
const MAX_USD = Number(arg('max-usd') || 2);
const CLAUDE_PRICE = { in: 3e-6, out: 15e-6 }; // Sonnet-class list price, for the spend cap only

/** The voters this run can use, each `(prompt) => Promise<string>`. A missing key drops that voter. */
function buildVoters(spend) {
  const voters = [];
  const dual = (process.env.OPENAI_API_KEY || process.env.GEMINI_API_KEY) ? require('./lib/dual-model-client') : null;
  if (dual) dual.spend.maxUsd = MAX_USD;
  if (process.env.ANTHROPIC_API_KEY) {
    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const model = require('./lib/models').ADJUDICATE_SONNET;
    voters.push({ model: 'claude', ask: async (prompt) => {
      if (spend.claude + (dual ? dual.spend.usd : 0) >= MAX_USD) throw new Error('spend cap reached');
      const r = await client.messages.create({ model, max_tokens: 300, temperature: 0, messages: [{ role: 'user', content: prompt }] });
      const u = r.usage || {};
      spend.claude += (u.input_tokens || 0) * CLAUDE_PRICE.in + (u.output_tokens || 0) * CLAUDE_PRICE.out;
      return (r.content || []).map((c) => c.text || '').join('');
    } });
  }
  if (process.env.OPENAI_API_KEY) voters.push({ model: 'openai', ask: (p) => dual.askOpenAI(p) });
  if (process.env.GEMINI_API_KEY) voters.push({ model: 'gemini', ask: (p) => dual.askGemini(p) });
  return { voters, totalUsd: () => spend.claude + (dual ? dual.spend.usd : 0) };
}

async function castVote(voters, prompt) {
  return Promise.all(voters.map(async (v) => {
    try { return { model: v.model, verdict: S.parseVerdict(await v.ask(prompt)) }; } catch (err) { return { model: v.model, verdict: null, error: String(err.message || err).slice(0, 120) }; }
  }));
}

/**
 * The rows this run settles: rows with fewer failed attempts first (so a few rows the models keep failing on cannot
 * starve the rest of the queue under --limit), then recent shows first.
 */
function pickRows(out) {
  const { unsettledRows } = require('./audit-coverage-holes');
  const shows = [...new Set([...out.B, ...out.F, ...out.G].map((r) => r.show))];
  const recent = new Set(out.recentShows);
  shows.sort((a, b) => Number(recent.has(b)) - Number(recent.has(a)));
  const rows = shows.flatMap((s) => unsettledRows(out, s));
  return rows.map((r, i) => [r, i]).sort((a, b) => ((a[0].settlerFailures || 0) - (b[0].settlerFailures || 0)) || (a[1] - b[1])).map(([r]) => r);
}

/** The intended edits that did not survive the write (the write guard can revert protected fields). */
function editsThatDidNotStick(filePath, edits) {
  let after;
  try { after = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return ['(unreadable after write)']; }
  return Object.entries(edits || {}).filter(([k, v]) => (after[k] ?? null) !== v).map(([k]) => k);
}

async function main() {
  const { sweep } = require('./audit-coverage-holes');
  const guards = require('./lib/review-guards');
  const { isScoreable } = require('./lib/is-scoreable');
  const { markRescoreNeeded } = require('./lib/rescore-flagging');
  const { safeWriteReview } = require('./lib/review-write-guard');
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
  const showsById = new Map((Array.isArray(raw) ? raw : raw.shows || []).map((s) => [s.id, s]));

  const out = sweep({ days: Number(arg('days') || 120), only: arg('show') });
  const rows = pickRows(out);
  const spend = { claude: 0 };
  const { voters, totalUsd } = buildVoters(spend);
  console.log(`[settle] ${rows.length} unsettled row(s) (B ${rows.filter((r) => r.cls === 'B').length}, F ${rows.filter((r) => r.cls === 'F').length}, G ${rows.filter((r) => r.cls === 'G').length}); voters: ${voters.map((v) => v.model).join(', ') || 'none'}; ${APPLY ? 'APPLY' : 'dry run'}`);

  const results = [];
  let writeProblems = 0;
  for (const row of rows.slice(0, LIMIT)) {
    const filePath = path.join(ROOT, 'data', 'review-texts', row.file);
    let d;
    try { d = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (err) { results.push({ file: row.file, cls: row.cls, action: 'unreadable' }); continue; }
    const show = showsById.get(row.show);
    // A teaser is only dropped while the critic's full review is itself on the site; otherwise the critic would vanish.
    if (row.cls === 'G') {
      let twin = null;
      const twinPath = path.join(ROOT, 'data', 'review-texts', row.show, String(row.twin || ''));
      try { twin = JSON.parse(fs.readFileSync(twinPath, 'utf8')); } catch { /* handled below */ }
      if (!twin || guards.explainExclusion(twin, show, twinPath)) {
        results.push({ file: row.file, cls: row.cls, action: 'skipped (full review not counted)' });
        console.log(`[settle] G ${row.file}: skipped (full review not counted)`);
        continue;
      }
    }
    let plan = S.planRow(row, d, { scoreable: row.cls === 'F' ? isScoreable(d, show, filePath) : true });
    let votes = null;
    if (plan.needsVote) {
      if (totalUsd() >= MAX_USD) { results.push({ file: row.file, cls: row.cls, action: 'deferred (spend cap)' }); continue; }
      // Under two voters no vote can reach quorum: count the failure without paying for a call.
      votes = voters.length >= 2 ? await castVote(voters, S.buildDisputePrompt(show, d)) : [];
      plan = S.planRow(row, d, { tally: S.tallyVotes(votes) });
    }
    const next = S.applyPlan(JSON.parse(JSON.stringify(d)), plan);
    if (plan.rescore) markRescoreNeeded(next, plan.rescore, undefined, { requeue: true });
    let action = plan.action;
    // A restore lifts the rejection only; another rule (duplicateOf, wrong show...) may still keep the file off.
    if (action === 'restore-review') {
      const still = guards.explainExclusion(next, show, filePath);
      if (still) action = `restore-review (still excluded by ${still})`;
    }
    const changed = JSON.stringify(next) !== JSON.stringify(d);
    if (APPLY && changed) {
      const w = safeWriteReview(filePath, next);
      if (!w || w.wrote === false) { action += ` [write refused: ${(w && w.skipped) || 'unknown'}]`; writeProblems++; }
      else {
        const lost = editsThatDidNotStick(filePath, plan.edits);
        if (lost.length) { action += ` [write reverted: ${lost.join(', ')}]`; writeProblems++; }
      }
    }
    const tally = votes ? votes.map((v) => `${v.model}=${v.verdict || 'err'}`).join(' ') : '';
    results.push({ file: row.file, cls: row.cls, action, votes: tally || undefined });
    console.log(`[settle] ${row.cls} ${row.file}: ${action}${tally ? ` (${tally})` : ''}`);
  }
  if (rows.length > LIMIT) console.log(`[settle] ${rows.length - LIMIT} row(s) left for the next run (--limit=${LIMIT})`);
  console.log(`[settle] model spend ~$${totalUsd().toFixed(3)}`);
  if (arg('json')) fs.writeFileSync(arg('json'), JSON.stringify({ apply: APPLY, results, usd: totalUsd() }, null, 2));
  // A refused or reverted write would repeat (and re-bill) every run without ever reaching the failure counter, so it
  // turns the step red; enrich-reviews.yml's crash check reports it after the pushes.
  if (writeProblems) { console.error(`[settle] ${writeProblems} write(s) refused or reverted; see the lines above`); process.exitCode = 1; }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = results.map((r) => `- ${r.cls} ${r.file}: ${r.action}${r.votes ? ` (${r.votes})` : ''}`);
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Review disputes settled by model vote (BRO-9070)\n${lines.join('\n') || 'Nothing to settle.'}\n`); } catch { /* cosmetic */ }
  }
}

module.exports = { castVote, pickRows, editsThatDidNotStick };

if (require.main === module) {
  main().catch((err) => { console.error(`[settle] ${err.stack || err.message}`); process.exitCode = 1; });
}
