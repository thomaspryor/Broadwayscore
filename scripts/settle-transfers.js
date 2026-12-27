#!/usr/bin/env node
'use strict';
/**
 * settle-transfers.js (BRO-9550): decides the same-title pairs detect-regional-transfers.js cannot link on its own,
 * which used to wait for a person ("add priorRuns by hand", "needs a human"):
 *   - a London row that may be the transfer or return of an earlier London row (detectLondonTransferPairs)
 *   - a regional tryout with one or more possible Broadway transfers (detectTransferPairs; a title match alone is
 *     not enough, so the detector no longer links any on its own)
 *   - links already in shows.json that only a title match made: rechecked by the same vote, a few per run; a
 *     unanimous "different production" removes the link (and lists the row in distinctFrom).
 * Each is decided by the director rule when both rows name a director, else by a Claude/OpenAI/Gemini vote
 * (scripts/lib/transfer-vote.js). "Same" writes a priorRuns entry with inheritReviews:false (London) or the
 * transferredTo/transferOf pair (regional); "none" writes distinctFrom, so the detector stops offering the pair.
 * Runs in update-show-status.yml in place of the detector's old write step.
 *
 *   node scripts/settle-transfers.js [--apply] [--limit=3] [--recheck-limit=2] [--max-usd=0.3] [--time-budget-min=5]
 *   node scripts/settle-transfers.js --backtest [--max-usd=1]   replay over links already in shows.json; writes the gate file
 *
 * Vote answers are written only when data/audit/transfer-vote-backtest.json holds a complete backtest of this
 * prompt version (backtestAllowsWrites); an --apply run with none runs it first (resumable). Director-rule answers
 * need no backtest. State (splits, decisions, the distinctFrom ids it wrote) is in data/audit/transfer-votes.json.
 * Logs ids and answers only. Kill switch: TRANSFER_VOTE_DISABLED=1.
 */
require('./lib/llm-usage-install'); // LLM spend meter before any client is built (BRO-5043)
const { hasHelpFlag } = require('./lib/cli-help.js');
if (require.main === module && hasHelpFlag(process.argv.slice(2))) {
  console.log('Usage:\n  node scripts/settle-transfers.js [--apply] [--limit=3] [--max-usd=0.3] [--time-budget-min=5]\n  node scripts/settle-transfers.js --backtest [--max-usd=1]');
  process.exit(0);
}
const fs = require('fs');
const path = require('path');
const V = require('./lib/transfer-vote');

const ROOT = path.join(__dirname, '..');
const STATE = path.join(ROOT, 'data', 'audit', 'transfer-votes.json');
const BACKTEST = path.join(ROOT, 'data', 'audit', 'transfer-vote-backtest.json');

const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
const num = (v, d) => { if (v === null || v === undefined || v === '') return d; const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : d; };
const APPLY = process.argv.includes('--apply');
const BACKTEST_MODE = process.argv.includes('--backtest');
const LIMIT = num(arg('limit'), 3);
const RECHECK_LIMIT = num(arg('recheck-limit'), 2);
const MAX_USD = num(arg('max-usd'), BACKTEST_MODE ? 1 : 0.3);
const { parseTimeBudgetMin, createRunBudget } = require('./lib/run-budget');
// One budget for the backtest and the votes together (run-budget.js: stop cleanly before the step timeout).
const budget = createRunBudget(parseTimeBudgetMin(process.argv.slice(2)) || (BACKTEST_MODE ? 30 : 5));
// One item is one model vote (no page fetch): about 30s at worst.
const ITEM_WORST_MS = 30000;
const overBudget = (totalUsd) => !budget.canStartItem(ITEM_WORST_MS) || totalUsd() >= MAX_USD;

const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return d; throw e; } };

/** Every open question the detector reports, as {kind, subjectId, candidateIds}. */
function openQuestions(shows) {
  const { detectTransferPairs, detectLondonTransferPairs } = require('./lib/transfer-detection');
  const out = [];
  for (const p of detectTransferPairs(shows)) {
    if (p.claimedBy || !(p.candidateIds || []).length) continue; // the most recent tryout of the title is asked first
    out.push({ kind: 'regional', subjectId: p.regionalId, candidateIds: p.candidateIds });
  }
  for (const p of detectLondonTransferPairs(shows)) {
    if ((p.candidateIds || []).length) out.push({ kind: 'london', subjectId: p.laterId, candidateIds: p.candidateIds });
  }
  return out;
}

const recheckKey = (r, b) => `recheck:${r.id}>${b.id}`;
/**
 * Existing regional links no director confirms and no recheck has settled: [{regional, broadway, key, settled}].
 * settled is {answer:'none', via} when no vote is needed: the rows name different directors, or an earlier recheck
 * said "different" and the link is still there (its unlink was lost, e.g. the private data push failed after the
 * state file was committed). Otherwise the pair waits for a vote: asked once; a split is asked again after 30 days,
 * a second split keeps the link as it is.
 */
function recheckQuestions(shows, state, now = Date.now()) {
  const { isBroadwayCategory } = require('./lib/venue-classification');
  const byId = new Map(shows.map((s) => [s.id, s]));
  const out = [];
  for (const r of shows) {
    if (r.category !== 'regional' || !r.transferredTo) continue;
    const b = byId.get(r.transferredTo);
    if (!b || !isBroadwayCategory(b) || b.transferOf !== r.id) continue;
    const rule = V.directorRule(r, b);
    if (rule === 'same') continue;
    const key = recheckKey(r, b);
    const st = state[key];
    if (rule === 'different') { out.push({ regional: r, broadway: b, key, settled: { answer: 'none', via: 'director rule' } }); continue; }
    if (st && st.outcome === 'decided') {
      if (st.answer === 'none') out.push({ regional: r, broadway: b, key, settled: { answer: 'none', via: st.via || 'model vote' } });
      continue;
    }
    if (st && !V.shouldVote(st, now)) continue;
    out.push({ regional: r, broadway: b, key, settled: null });
  }
  return out;
}

/**
 * The director rule over one question: {pick, rest}. pick is a candidate id (exactly one candidate shares a director),
 * 'none' (every candidate names other directors) or null; rest is the candidates the rule could not rule out.
 */
function byDirector(subject, candidates) {
  const rules = candidates.map((c) => ({ c, r: V.directorRule(subject, c) }));
  const same = rules.filter((x) => x.r === 'same');
  if (same.length === 1) return { pick: same[0].c.id, rest: [] };
  const rest = rules.filter((x) => x.r !== 'different').map((x) => x.c);
  if (!rest.length) return { pick: 'none', rest: [] };
  return { pick: null, rest };
}

async function voteOn(voters, kind, subject, candidates, { hideDirector = false } = {}) {
  const { castVote } = require('./lib/model-vote');
  const prompt = V.buildPrompt({
    kind,
    subject: V.factsOf(subject, { hideDirector }),
    candidates: candidates.map((c) => V.factsOf(c)),
  });
  const ids = candidates.map((c) => c.id);
  const votes = await castVote(voters, prompt, (t) => V.parseAnswer(t, ids));
  const result = V.settle(votes);
  if (result.outcome === 'decided' && result.verdict === 'unsure') return { votes, result: { outcome: 'split' } }; // all say "cannot tell"
  return { votes, result };
}
const answers = (votes) => votes.map((v) => `${v.model}:${v.verdict || 'none-read'}`).join(' ');

/**
 * Backtest cases from the links already in shows.json (never one this settler wrote):
 *   same: London rows linked by an id priorRuns entry that carries reviews; regional transferredTo links whose rows
 *   share a director.
 *   different: pairs a row lists in distinctFrom; same-title London or regional-to-Broadway pairs whose directors are
 *   disjoint. A London link marked inheritReviews:false is no label either way: it is used for real transfers whose
 *   reviews stay apart (Into the Woods, Bridge to Noel Coward) as well as for separate productions.
 * Links the director rule wrote count; links a model vote wrote never do.
 * The subject's director is hidden, so the vote cannot answer by the director rule (in production it only runs when
 * that rule could not decide).
 */
function backtestCases(shows, state) {
  const { isLondonMarket, isBroadwayCategory } = require('./lib/venue-classification');
  const { sameTitle } = require('./lib/transfer-detection');
  const byId = new Map(shows.map((s) => [s.id, s]));
  const voteDistinct = new Set(Object.values(state || {}).filter((s) => s && s.via === 'model vote').flatMap((s) => (Array.isArray(s.distinct) ? s.distinct : [])));
  const kindOf = (a) => (a.category === 'regional' ? 'regional' : 'london');
  const cases = [];
  const seen = new Set();
  const add = (kind, subject, cand, truth, from) => {
    const key = `${subject.id}|${cand.id}`;
    if (seen.has(key) || seen.has(`${cand.id}|${subject.id}`)) return;
    seen.add(key);
    cases.push({ key, kind, subjectId: subject.id, candidateId: cand.id, truth, from });
  };
  for (const s of shows) {
    if (isLondonMarket(s.category)) {
      for (const r of s.priorRuns || []) {
        const e = r && r.id && byId.get(r.id);
        // The settler's own director-rule links are inheritReviews:false too and do count.
        const byRule = V.writtenByVote(r) && !V.votedByModel(r);
        if (!e || !isLondonMarket(e.category) || (r.inheritReviews === false && !byRule) || V.votedByModel(r)) continue;
        add('london', s, e, e.id, 'prior run');
      }
    }
    // A regional link counts only when the director rule confirms it: most were made on the title alone.
    if (s.category === 'regional' && s.transferredTo && byId.get(s.transferredTo) && V.directorRule(s, byId.get(s.transferredTo)) === 'same') add('regional', s, byId.get(s.transferredTo), s.transferredTo, 'transfer');
    for (const d of s.distinctFrom || []) {
      const id = typeof d === 'string' ? d : d && d.id;
      const o = id && byId.get(id);
      if (!o || voteDistinct.has(`${s.id}>${id}`)) continue;
      // The subject is the later (London) or the regional row; skip pairs the prompt cannot express.
      if (s.category === 'regional' && isBroadwayCategory(o)) add('regional', s, o, 'none', 'distinctFrom');
      else if (isLondonMarket(s.category) && isLondonMarket(o.category)) {
        // A row with no date cannot be ordered (Date.parse(0) reads as 2000): skip it.
        const a = Date.parse(s.openingDate || s.previewsStartDate || ''); const b = Date.parse(o.openingDate || o.previewsStartDate || '');
        if (Number.isNaN(a) || Number.isNaN(b)) continue;
        const [later, earlier] = a >= b ? [s, o] : [o, s];
        add('london', later, earlier, 'none', 'distinctFrom');
      }
    }
  }
  // Same title, disjoint directors: different productions by the director rule.
  const london = shows.filter((s) => isLondonMarket(s.category) && s.title);
  const regional = shows.filter((s) => s.category === 'regional' && s.title);
  const broadway = shows.filter((s) => isBroadwayCategory(s) && s.title);
  const startOf = (s) => Date.parse(s.openingDate || s.previewsStartDate || '') || null;
  const pairsOf = (subjects, pool, earlierPool) => {
    for (const s of subjects) {
      for (const o of pool) {
        if (o === s || !sameTitle(s.title, o.title) || V.directorRule(s, o) !== 'different') continue;
        const a = startOf(s); const b = startOf(o);
        if (!a || !b) continue;
        if (earlierPool ? b >= a : b <= a) continue; // London: the candidate is earlier; regional: Broadway is later
        add(kindOf(s), s, o, 'none', 'directors differ');
      }
    }
  };
  pairsOf(london, london, true);
  pairsOf(regional, broadway, false);
  return cases;
}

/** Replays the vote over backtestCases. Resumable within one prompt version and voter set. */
async function backtest(voters, shows, state, totalUsd, prior) {
  const models = voters.map((v) => v.model);
  const resume = prior && prior.partial && prior.promptVersion === V.promptVersion() && JSON.stringify(prior.voters) === JSON.stringify(models);
  const out = resume
    ? { ...prior, partial: false, rows: [...(prior.rows || [])], done: [...(prior.done || [])] }
    : { promptVersion: V.promptVersion(), voters: models, at: new Date().toISOString(), cases: 0, agree: 0, harmful: 0, missed: 0, wrongPick: 0, split: 0, negatives: 0, rows: [], done: [] };
  if (resume) console.log(`resuming the backtest (${out.done.length} case(s) already done)`);
  const done = new Set(out.done);
  const byId = new Map(shows.map((s) => [s.id, s]));
  const usdBefore = totalUsd();
  for (const c of backtestCases(shows, state)) {
    if (done.has(c.key)) continue;
    if (overBudget(totalUsd)) { console.log('budget reached; the backtest continues from here next run'); out.partial = true; break; }
    let r;
    try { r = await voteOn(voters, c.kind, byId.get(c.subjectId), [byId.get(c.candidateId)], { hideDirector: true }); } catch (e) { console.log(`  ${c.key}: vote failed (${e.message}); next run`); out.partial = true; break; }
    const { votes, result } = r;
    // A case that cannot reach quorum counts as undecided (split) rather than holding the backtest partial for good:
    // one provider answering prose every time would otherwise keep the gate shut and re-pay for the case every run.
    out.cases++;
    let verdict;
    if (result.outcome !== 'decided') verdict = 'split';
    else if (result.verdict === c.truth) verdict = 'agree';
    else if (c.truth === 'none') verdict = 'harmful'; // linked two productions
    else verdict = result.verdict === 'none' ? 'missed' : 'wrongPick';
    out[verdict]++;
    if (c.truth === 'none' && verdict !== 'split') out.negatives = (out.negatives || 0) + 1;
    done.add(c.key); out.done.push(c.key);
    out.rows.push({ key: c.key, from: c.from, truth: c.truth, vote: result.verdict || result.outcome, outcome: verdict, answers: answers(votes) });
    console.log(`  ${c.key} (${c.from}): truth ${c.truth}; vote ${result.verdict || result.outcome} -> ${verdict}`);
  }
  out.harmful += out.wrongPick; out.wrongPick = 0; // a pick of the wrong row links two productions too
  out.usd = Number(((resume ? prior.usd || 0 : 0) + totalUsd() - usdBefore).toFixed(4));
  fs.writeFileSync(BACKTEST, JSON.stringify(out, null, 2) + '\n');
  console.log(`backtest${out.partial ? ' (partial)' : ''}: ${out.cases} cases, ${out.agree} agree, ${out.harmful} harmful, ${out.missed} missed, ${out.split} split, ${out.negatives} different-production cases decided, $${out.usd}`);
  return out;
}

async function main() {
  const state = readJson(STATE, {});
  const saveState = () => { if (APPLY) fs.writeFileSync(STATE, JSON.stringify(state, null, 2) + '\n'); };
  const health = (gateOk, why, extra = {}) => { state._health = { at: new Date().toISOString(), gateOk, ...(why ? { why } : {}), ...extra }; saveState(); };
  if (process.env.TRANSFER_VOTE_DISABLED === '1') { console.log('TRANSFER_VOTE_DISABLED=1: nothing to do'); health(false, 'switched off'); return; }

  const { loadShows, saveShows } = require('./lib/shows-write-guard');
  const data = loadShows();
  const shows = data.shows;
  const byId = new Map(shows.map((s) => [s.id, s]));
  const { buildVoters } = require('./lib/model-vote');
  const { voters, totalUsd } = buildVoters({ maxUsd: MAX_USD });
  const canVote = voters.length >= 2;
  if (BACKTEST_MODE) {
    if (!canVote) { console.log(`only ${voters.length} model key(s) set; a vote needs two`); return; }
    return backtest(voters, shows, state, totalUsd, readJson(BACKTEST, null));
  }

  const questions = openQuestions(shows);
  console.log(`${questions.length} open transfer question(s)`);
  // A pair waiting out a split is still settled by the director rule once credits arrive (it costs nothing).
  const todo = questions.filter((q) => {
    const e = state[V.stateKey(q.kind, q.subjectId, q.candidateIds)];
    if (V.shouldVote(e)) return true;
    if (!e || !String(e.outcome || '').startsWith('split')) return false;
    const subject = byId.get(q.subjectId);
    const candidates = q.candidateIds.map((id) => byId.get(id)).filter(Boolean);
    return Boolean(subject && candidates.length === q.candidateIds.length && byDirector(subject, candidates).pick);
  });

  // Director rule first: free, and allowed to write without a backtest.
  const today = new Date();
  let changed = 0;
  const needVote = [];
  const decide = (q, pick, via) => {
    const subject = byId.get(q.subjectId);
    const candidates = q.candidateIds.map((id) => byId.get(id)).filter(Boolean);
    let what;
    if (q.kind === 'london') what = { changed: V.applyLondon(subject, pick, candidates, { via, today }) };
    else what = V.applyRegional(subject, pick, candidates, shows);
    const key = V.stateKey(q.kind, q.subjectId, q.candidateIds);
    // A pick the link rules refuse (BRO-6725: transferOf stays single-valued) is 'held' and asked again in 30 days,
    // never every run.
    const entry = { at: today.toISOString(), outcome: what.changed || pick === 'none' ? 'decided' : 'held', answer: pick, via };
    if (what.changed && pick === 'none') entry.distinct = candidates.map((c) => `${subject.id}>${c.id}`);
    state[key] = entry;
    // A regional link written here is already settled: the recheck must not ask about it again.
    if (what.changed && q.kind === 'regional' && pick !== 'none') state[recheckKey(subject, { id: pick })] = { at: entry.at, outcome: 'decided', answer: 'same', via };
    if (what.changed) changed++;
    console.log(`  ${q.kind} ${q.subjectId}: ${via} -> ${pick}${what.changed ? ` (${what.changed})` : ` (not written: ${what.why || 'already there'})`}`);
  };
  for (const q of todo) {
    const subject = byId.get(q.subjectId);
    const candidates = q.candidateIds.map((id) => byId.get(id)).filter(Boolean);
    if (!subject || candidates.length !== q.candidateIds.length) continue;
    const d = byDirector(subject, candidates);
    if (d.pick) { if (APPLY) decide(q, d.pick, 'director rule'); else console.log(`  ${q.kind} ${q.subjectId}: director rule -> ${d.pick} (dry run)`); continue; }
    needVote.push({ q, candidates: d.rest });
  }

  let gate = { ok: false, why: 'no model keys' };
  if (canVote) {
    let recorded = readJson(BACKTEST, null);
    // A backtest stands only for the same voters: unanimity among two is weaker than among three.
    const sameSet = (list) => JSON.stringify([...(list || [])].sort()) === JSON.stringify(voters.map((v) => v.model).sort());
    const stale = !recorded || recorded.partial || recorded.promptVersion !== V.promptVersion() || !sameSet(recorded.voters);
    const voteWork = needVote.length + recheckQuestions(shows, state).filter((x) => !x.settled).length;
    if (APPLY && voteWork && stale && process.env.TRANSFER_VOTE_AUTO_BACKTEST !== '0') {
      console.log('no backtest for this prompt version and these models; running it first');
      recorded = await backtest(voters, shows, state, totalUsd, recorded);
    }
    gate = recorded && sameSet(recorded.voters) ? V.backtestAllowsWrites(recorded) : { ok: false, why: recorded ? 'the backtest was taken with other voters' : 'no backtest yet' };
  }
  if (APPLY && !gate.ok && needVote.length) console.log(`vote writes held: ${gate.why}; ${needVote.length} question(s) wait`);
  // A shut gate means nothing can be written, so an --apply run spends nothing voting; a hand run without --apply
  // still votes, as a dry run.
  const voting = canVote && (!APPLY || gate.ok);
  for (const { q, candidates } of voting ? needVote.slice(0, LIMIT) : []) {
    if (overBudget(totalUsd)) { console.log('budget reached; the rest wait for the next run'); break; }
    const subject = byId.get(q.subjectId);
    let r;
    try { r = await voteOn(voters, q.kind, subject, candidates); } catch (e) { console.log(`  ${q.subjectId}: vote failed (${e.message}); next run`); continue; }
    const { votes, result } = r;
    console.log(`  ${q.kind} ${q.subjectId} vs ${candidates.map((c) => c.id).join(',')}: ${answers(votes)} -> ${result.outcome}${result.verdict ? ` ${result.verdict}` : ''}`);
    if (!APPLY) continue;
    const key = V.stateKey(q.kind, q.subjectId, q.candidateIds);
    if (result.outcome === 'no-quorum') { state[key] = { at: new Date().toISOString(), outcome: 'no-quorum' }; continue; }
    if (result.outcome === 'split') {
      const prev = state[key];
      state[key] = { at: new Date().toISOString(), outcome: prev && prev.outcome === 'split' ? 'split-final' : 'split' };
      continue;
    }
    // 'none' over the candidates the director rule left also covers those it ruled out (they differ by director).
    decide(q, result.verdict, 'model vote');
  }

  // Recheck links a title match made before this settler existed. Only with the gate open, a few per run.
  // Settled ones (different directors, or a lost unlink) need no vote and apply even with the gate shut.
  for (const { regional, broadway, key, settled } of recheckQuestions(shows, state).filter((x) => x.settled)) {
    if (!APPLY) { console.log(`  recheck ${regional.id} -> ${broadway.id}: ${settled.via} -> different (dry run)`); continue; }
    const what = V.unlinkRegional(regional, broadway);
    state[key] = { at: new Date().toISOString(), outcome: 'decided', answer: 'none', via: settled.via, distinct: [`${regional.id}>${broadway.id}`] };
    if (what) { changed++; console.log(`  recheck ${regional.id}: ${settled.via}: ${what}`); }
  }
  const rechecks = voting ? recheckQuestions(shows, state).filter((x) => !x.settled) : [];
  for (const { regional, broadway, key } of rechecks.slice(0, RECHECK_LIMIT)) {
    if (overBudget(totalUsd)) break;
    let r;
    try { r = await voteOn(voters, 'regional', regional, [broadway]); } catch (e) { console.log(`  recheck ${regional.id}: vote failed (${e.message}); next run`); continue; }
    const { votes, result } = r;
    console.log(`  recheck ${regional.id} -> ${broadway.id}: ${answers(votes)} -> ${result.outcome}${result.verdict ? ` ${result.verdict}` : ''}`);
    if (!APPLY) continue;
    if (result.outcome === 'no-quorum') { state[key] = { at: new Date().toISOString(), outcome: 'no-quorum' }; continue; }
    if (result.outcome === 'split') {
      const prev = state[key];
      state[key] = { at: new Date().toISOString(), outcome: prev && prev.outcome === 'split' ? 'split-final' : 'split' };
      continue;
    }
    if (result.verdict === broadway.id) { state[key] = { at: new Date().toISOString(), outcome: 'decided', answer: 'same', via: 'model vote' }; continue; }
    const what = V.unlinkRegional(regional, broadway);
    state[key] = { at: new Date().toISOString(), outcome: 'decided', answer: 'none', via: 'model vote', distinct: [`${regional.id}>${broadway.id}`] };
    if (what) { changed++; console.log(`  recheck ${regional.id}: ${what}`); }
  }

  if (APPLY && changed) {
    if (data._meta) data._meta.lastUpdated = new Date().toISOString();
    saveShows(data, { reason: 'settle-transfers' });
    console.log(`wrote shows.json (${changed} change(s))`);
  }
  const splitFinal = questions.filter((q) => (state[V.stateKey(q.kind, q.subjectId, q.candidateIds)] || {}).outcome === 'split-final').length;
  health(gate.ok, gate.ok ? '' : gate.why, { open: questions.length, splitFinal, rechecksLeft: recheckQuestions(shows, state).filter((x) => !x.settled).length });
  console.log(`spend $${totalUsd().toFixed(4)}`);
}

module.exports = { openQuestions, recheckQuestions, byDirector, backtestCases };

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => process.exit(process.exitCode || 0));
}
