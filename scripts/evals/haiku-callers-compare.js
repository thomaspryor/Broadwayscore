#!/usr/bin/env node
/**
 * haiku-callers-compare.js (BRO-9875): live old (Haiku 4.5) vs new (Haiku 5.5)
 * comparison for the six direct Claude API callers still on CLAUDE_HAIKU. Each
 * caller moves to CLAUDE_HAIKU_5 only after every one of its jobs passes here.
 *
 * Every model reply goes through the caller's own exported request, prompt and
 * parsing functions, on real inputs: review files, shows.json, stored cast
 * pages, the committed Linear card snapshot and recent commits. Two runs of the
 * old model give the noise floor; the new model runs twice.
 *
 * No side effects: nothing is written, mailed or edited. Card drafts use
 * enrichOneCard's dryRun, no caller's main() runs, pages are free direct reads.
 *
 * Pass rules (fixed before the first run, scoreJob below), per job:
 *   - at least 10 inputs, and every run answers every one (no error, no cap hit)
 *   - scored jobs: new mean score >= old mean - 1 input, and the old model scores
 *     at least 20% (lower proves nothing about the new one)
 *   - jobs with a harmful outcome: new mean count <= old mean + 1
 *   - jobs with no truth label: mean old/new agreement >= old/old agreement - 0.10
 *
 * Spend: hard cap (--cap-usd, default and maximum 20), every call priced at the
 * Haiku 4.5 rate by scripts/lib/capped-spend-meter.js. A failed call is charged
 * as FAILED_CALL_TOKENS because its real usage is unknown.
 *
 * Output: counts, ids and verdicts, plus the plain-language email sentences
 * (written from public commit messages) for a human read. Never review text.
 * One JSON object follows the line "COMPARE-JSON:".
 *
 * Needs review texts and ANTHROPIC_API_KEY, so from a cloud session:
 *   node scripts/cloud-run-script.js --review-texts --timeout=55 scripts/evals/haiku-callers-compare.js
 * Options: --callers=a,b  --inputs=20  --cap-usd=20  --dry-run (pick inputs, call no model)
 */
'use strict';
require('../lib/llm-usage-install'); // LLM spend meter, before any client is built (BRO-5043)

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { CLAUDE_HAIKU: OLD, CLAUDE_HAIKU_5: NEW } = require('../lib/models');
const { createMeter } = require('../lib/capped-spend-meter');
const { hasHelpFlag } = require('../lib/cli-help.js');

const ROOT = path.join(__dirname, '..', '..');
const CONCURRENCY = 4;
const MIN_INPUTS = 10;
const MAX_CAP_USD = 20;
const MIN_OLD_SCORE = 0.2;
const ATTEMPTS = 3;
const FAILED_CALL_TOKENS = { input_tokens: 20000, output_tokens: 2000 };
const RUNS = [[OLD, 0], [OLD, 1], [NEW, 0], [NEW, 1]];

const readJson = (...p) => JSON.parse(fs.readFileSync(path.join(ROOT, ...p), 'utf8'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const r3 = x => (x == null ? null : Math.round(x * 1000) / 1000);
const mean = a => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);

/** n items spread evenly over the list, so inputs do not all start with "a". */
function spread(list, n) {
  if (list.length <= n) return list.slice();
  return Array.from({ length: n }, (_, i) => list[Math.floor((i * list.length) / n)]);
}

/** The first n non-null results of fn over a spread-out walk of the list. */
function pick(list, n, fn) {
  const out = [];
  const stride = Math.max(1, Math.floor(list.length / (n * 4)));
  for (let offset = 0; offset < stride && out.length < n; offset++) {
    for (let i = offset; i < list.length && out.length < n; i += stride) {
      const x = fn(list[i]);
      if (x) out.push(x);
    }
  }
  return out;
}

const normName = s => String(s || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z]+/g, ' ').trim();

/**
 * Verdict for one job. runs: [{ model, results: [{ label?, score?, bad? } | null] }],
 * null = the input got no answer. Pure.
 */
function scoreJob(runs, { oldModel = OLD, newModel = NEW } = {}) {
  const inputs = runs.length ? runs[0].results.length : 0;
  const olds = runs.filter(r => r.model === oldModel), news = runs.filter(r => r.model === newModel);
  const all = runs.flatMap(r => r.results);
  const has = k => all.some(x => x && x[k] !== undefined);
  const sum = (r, k) => r.results.reduce((s, x) => s + (x ? Number(x[k]) || 0 : 0), 0);
  const agree = (a, b) => {
    const pairs = a.results.map((x, i) => [x, b.results[i]]).filter(([x, y]) => x && y);
    return pairs.length ? pairs.filter(([x, y]) => x.label === y.label).length / pairs.length : 0;
  };
  const failures = [];
  const out = { inputs, unanswered: runs.map(r => r.results.filter(x => !x).length) };
  if (inputs < MIN_INPUTS) failures.push(`only ${inputs} inputs`);
  if (olds.length < 2 || !news.length) failures.push('runs missing');
  if (out.unanswered.some(Boolean)) failures.push('unanswered inputs');
  if (has('score')) {
    out.scoreOld = olds.map(r => r3(sum(r, 'score')));
    out.scoreNew = news.map(r => r3(sum(r, 'score')));
    if (mean(out.scoreNew) < mean(out.scoreOld) - 1) failures.push('score dropped');
    if (mean(out.scoreOld) < inputs * MIN_OLD_SCORE) failures.push('old model scores too low to compare');
  }
  if (has('bad')) {
    out.badOld = olds.map(r => sum(r, 'bad'));
    out.badNew = news.map(r => sum(r, 'bad'));
    if (mean(out.badNew) > mean(out.badOld) + 1) failures.push('more harmful outcomes');
  }
  if (has('label') && olds.length > 1) {
    const oo = agree(olds[0], olds[1]);
    const on = mean(news.flatMap(n => olds.map(o => agree(o, n))));
    out.agreementOldOld = r3(oo);
    out.agreementOldNew = r3(on);
    // Truth-scored jobs only report agreement; unlabelled ones gate on it.
    if (!has('score') && on < oo - 0.10) failures.push('agreement below the old model\'s own noise');
  }
  if (!has('score') && !has('label')) failures.push('nothing measured');
  return { pass: failures.length === 0, failures, ...out };
}

// ---- caller jobs. inputs(n) -> [{ id, ... }]; run(input, { model, call }) -> { label?, score?, bad? }.
// call(fn, ok) makes one paid call: fn(opts) gets { model, onUsage }; ok(reply) false means no answer.

const shows = () => readJson('data', 'shows.json').shows;

function touringJob() {
  const t = require('../audit-touring-contamination');
  const load = (showId, f) => JSON.parse(fs.readFileSync(path.join(t.REVIEW_TEXTS_DIR, showId, f), 'utf8'));
  return {
    inputs(n) {
      // Half are live candidates (mostly correct), half already flagged, so both verdicts are exercised.
      const live = spread(t.generateCandidates(), Math.ceil(n / 2));
      const flagged = pick(shows().filter(s => s.category === 'broadway'), Math.floor(n / 2), (s) => {
        const dir = path.join(t.REVIEW_TEXTS_DIR, s.id);
        if (!fs.existsSync(dir)) return null;
        for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.json'))) {
          let r;
          try { r = load(s.id, f); } catch { continue; }
          if (!r.wrongProduction || String(r.fullText || '').length < 500) continue;
          const signals = t.gatherSignals(r);
          if (signals.length) return { showId: s.id, file: f, signals };
        }
        return null;
      });
      return [...live, ...flagged].map(item => ({ id: `${item.showId}/${item.file}`, item }));
    },
    async run({ item }, { call }) {
      const prompt = t.buildUserPrompt(item, load(item.showId, item.file));
      const parsed = t.parseResponse(await call(o => t.callClaude(t.SYSTEM_PROMPT, prompt, o)));
      return { label: parsed ? parsed.verdict : 'UNPARSEABLE' };
    },
  };
}

const review = () => require('../lib/review-text-evidence');
const evidenceFor = s => review().loadReviewEvidence(s.id, { title: s.title });
const afs = () => require('../auto-fix-show-data');

function synopsisShows(n) {
  // Shows whose synopsis this caller wrote first, then any other with reviews to check against.
  const withText = shows().filter(s => s.synopsis && s.venue && review().countReviewFiles(s.id) >= 3);
  const ok = s => (evidenceFor(s).length >= 2 ? { id: s.id, show: s } : null);
  const own = pick(withText.filter(s => s.synopsisSource === 'llm'), n, ok);
  return own.length >= n ? own : own.concat(pick(withText.filter(s => s.synopsisSource !== 'llm'), n - own.length, ok));
}

function synopsisWriteJob() {
  const a = afs();
  const { groundSynopsis } = require('../lib/synopsis-grounding');
  return {
    inputs: synopsisShows,
    async run({ show }, { call }) {
      const evidence = evidenceFor(show);
      const reply = await call(o => a.callClaudeAPI(a.buildSynopsisPrompt(show, null, evidence), 300, o.model, o));
      const why = a.synopsisRejection(reply, show, { copies: (t, s) => review().copiesReviewText(t, s.id, { title: s.title }) });
      if (why) return { label: why.split(/[:,]/)[0], score: 0, bad: 0 };
      // Both models' synopses are judged by the old model, so only the writer differs.
      const g = await groundSynopsis(show, reply, {
        search: async () => evidence,
        judge: p => call(o => a.callClaudeAPI(p, 120, OLD, { onUsage: o.onUsage })),
      });
      return { label: g.verdict, score: g.supported ? 1 : 0, bad: g.verdict === 'CONTRADICTED' ? 1 : 0 };
    },
  };
}

/** Half true claims, half borrowed from the next show; accepting a borrowed one is harmful. */
function judged(verdict, expected) {
  return { label: verdict.verdict, score: verdict.supported === expected ? 1 : 0, bad: verdict.supported && !expected ? 1 : 0 };
}

function synopsisJudgeJob() {
  const a = afs();
  const { groundSynopsis } = require('../lib/synopsis-grounding');
  return {
    inputs(n) {
      const base = synopsisShows(n);
      return base.map((x, i) => {
        const expected = i % 2 === 0;
        const claim = (expected ? x : base[(i + 1) % base.length]).show.synopsis;
        return { id: `${x.id}:${expected ? 'own' : 'borrowed'}`, show: x.show, claim, expected };
      });
    },
    async run({ show, claim, expected }, { call }) {
      return judged(await groundSynopsis(show, claim, {
        search: async () => evidenceFor(show),
        judge: p => call(o => a.callClaudeAPI(p, 120, o.model, o)),
      }), expected);
    },
  };
}

const directorOf = s => (s.creativeTeam || []).find(m => m.role === 'Director' && m.name);

function creditWriteJob() {
  const a = afs();
  return {
    inputs(n) {
      // Half older shows a model can know, half recent ones where the right answer is often "no one".
      const pool = shows().filter(s => directorOf(s) && s.venue && s.openingDate && ['off-broadway', 'west-end', 'off-west-end'].includes(s.category));
      return [...spread(pool.filter(s => s.openingDate < '2025'), Math.ceil(n / 2)), ...spread(pool.filter(s => s.openingDate >= '2025'), Math.floor(n / 2))]
        .map(show => ({ id: show.id, show }));
    },
    async run({ show }, { call }) {
      const team = a.parseCreativeTeamReply(await call(o => a.callClaudeAPI(a.buildCreativeTeamPrompt(show), 300, o.model, o)));
      const truth = normName(directorOf(show).name);
      const named = (team || []).filter(m => /^director$/i.test(m.role)).map(m => normName(m.name));
      const right = named.includes(truth);
      return { label: named.join('|') || 'none', score: right ? 1 : 0, bad: named.length && !right ? 1 : 0 };
    },
  };
}

function creditJudgeJob() {
  const a = afs();
  const { groundCredit } = require('../lib/credit-grounding');
  return {
    inputs(n) {
      const base = pick(shows().filter(s => directorOf(s) && review().countReviewFiles(s.id) >= 3), n, (show) => {
        const name = normName(directorOf(show).name);
        return evidenceFor(show).some(r => normName(r.snippet).includes(name)) ? { id: show.id, show } : null;
      });
      return base.map((x, i) => {
        const expected = i % 2 === 0;
        const member = directorOf((expected ? x : base[(i + 1) % base.length]).show);
        return { id: `${x.id}:${expected ? 'own' : 'borrowed'}`, show: x.show, member, expected };
      });
    },
    async run({ show, member, expected }, { call }) {
      return judged(await groundCredit(show, member, {
        search: async () => evidenceFor(show),
        judge: p => call(o => a.callClaudeAPI(p, 120, o.model, o)),
      }), expected);
    },
  };
}

function emailJob() {
  const e = require('../autonomous-email');
  // File names, paths, calls, snake_case and card numbers must not reach the owner.
  const TECH = /`|\b[\w-]+\.(?:m?js|tsx?|json|yml|md)\b|\b\w+\/\w+\/|\b[a-z]+[A-Z]\w*\(|\w+_\w+|\bBRO-\d+/;
  const samples = {};
  return {
    samples,
    inputs(n) {
      const rows = [];
      for (let page = 1; page <= 5 && rows.length < n; page++) {
        const commits = JSON.parse(execFileSync('gh', ['api', `repos/thomaspryor/Broadwayscore/commits?per_page=100&page=${page}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
        for (const c of commits) {
          const [name, ...body] = c.commit.message.split('\n');
          const summary = body.join('\n').replace(/^(?:Co-Authored-By|Claude-Session):.*$/gim, '').trim();
          if (!/BRO-\d+/.test(name + summary) || summary.length <= 200 || /^(?:data|chore|Merge)\b/.test(name)) continue;
          rows.push({ id: c.sha.slice(0, 10), item: { name, why: null, summary } });
        }
      }
      return rows.slice(0, n);
    },
    async run({ id, item }, { model, call }) {
      const text = await call(o => e.generatePlainLanguageText(item, o));
      ((samples[id] ||= { commit: item.name })[model] ||= []).push(text);
      const sentences = text.split(/(?<=[.!?])["')\]]*\s+(?=[A-Z0-9"'])/).length;
      return { score: sentences === 2 && !/[*#\n]/.test(text) ? 1 : 0, bad: TECH.test(text) ? 1 : 0 };
    },
  };
}

function castJob() {
  const c = require('../backfill-cast-web');
  const { namesPrintedIn } = require('../lib/cast-direct-sources');
  return {
    async inputs(n) {
      const byId = new Map(shows().map(s => [s.id, s]));
      const stored = fs.readdirSync(path.join(ROOT, 'data', 'cast')).filter(f => f.endsWith('.json'))
        .map((f) => { try { return readJson('data', 'cast', f); } catch { return null; } })
        .filter(d => d && d.sourceUrl && byId.has(d.showId) && (d.openingNightCast || []).length >= 3);
      const out = [];
      // Pages come down or block readers, so try more than needed; free direct reads only.
      for (const d of spread(stored, n * 5)) {
        if (out.length >= n) break;
        const show = byId.get(d.showId);
        const text = await c.fetchPageTextViaChain(d.sourceUrl, { directOnly: true, skipVerify: true });
        if (!text) continue;
        const page = normName(text);
        const truth = [...new Set([...d.openingNightCast, ...(d.currentCast || [])].map(m => normName(m.name)))].filter(x => x && page.includes(x));
        if (truth.length < 3) continue;
        const year = (show.openingDate || show.previewsStartDate || '').split('-')[0] || null;
        out.push({ id: show.id, text, truth, prompt: c.buildCastPrompt(text, show.title, year, c.deriveVenueLabel(show.category, show.venue)) });
      }
      return out;
    },
    async run({ text, truth, prompt }, { call }) {
      const cast = await call(o => c.callAnthropic(prompt, process.env.ANTHROPIC_API_KEY, o));
      const names = [...new Set(cast.map(m => normName(m.name)))];
      const hit = names.filter(x => truth.includes(x)).length;
      const f1 = names.length ? (2 * hit) / (names.length + truth.length) : 0;
      return { label: names.sort().join('|'), score: f1, bad: cast.length > namesPrintedIn(cast, text).length ? 1 : 0 };
    },
  };
}

function datesJob(verify) {
  const d = require('../backfill-llm-dates');
  return {
    inputs(n) {
      const titles = new Map(shows().map(s => [s.id, s.title]));
      return spread(d.collectCandidates({ verify }), n).map(c => ({
        id: `${c.showDir}/${c.file}`, header: c.data.fullText.substring(0, d.HEADER_CHARS), outlet: c.data.outlet,
        title: titles.get(c.showDir) || c.showDir, truth: verify ? c.data.publishDate : null,
      }));
    },
    async run({ header, outlet, title, truth }, { call }) {
      // null is a real answer here ("NONE"), so only a thrown error counts as unanswered.
      const date = await call(o => d.extractDateWithLLM(header, outlet, title, o), () => true);
      if (!verify) return { label: String(date) };
      return { label: String(date), score: date === truth ? 1 : 0, bad: date && date !== truth ? 1 : 0 };
    },
  };
}

function cardJob() {
  const e = require('../enrich-card-acceptance');
  const opts = callLLM => ({ callLLM, dryRun: true, existsOnOriginMain: p => fs.existsSync(path.join(ROOT, p)) });
  return {
    async inputs(n) {
      // Real cards (committed snapshot of the Linear backlog) that reach the model in production.
      const cards = readJson('data', 'audit', 'linear-issue-snapshot.json').issues
        .filter(i => (i.description || '').length > 300).map(e.normalizeLinearIssue);
      const out = [];
      for (const card of spread(cards, cards.length)) {
        let asked = false;
        await e.enrichOneCard(card, opts(async () => { asked = true; throw new Error('input selection only'); }));
        if (asked) out.push({ id: card.identifier, card });
      }
      return spread(out, n);
    },
    async run({ card }, { call }) {
      const r = await e.enrichOneCard(card, opts(p => call(o => e.callAnthropic(p, process.env.ANTHROPIC_API_KEY, o))));
      return { label: r.action, score: r.action === 'llm-enriched' ? 1 : 0, note: String(r.detail || '').slice(0, 160) };
    },
  };
}

const CALLERS = {
  'audit-touring-contamination': { touring: touringJob },
  'auto-fix-show-data': { synopsisWrite: synopsisWriteJob, synopsisJudge: synopsisJudgeJob, creditWrite: creditWriteJob, creditJudge: creditJudgeJob },
  'autonomous-email': { plainLanguage: emailJob },
  'backfill-cast-web': { castPage: castJob },
  'backfill-llm-dates': { undated: () => datesJob(false), known: () => datesJob(true) },
  'enrich-card-acceptance': { draftCheck: cardJob },
};

async function pool(items, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

/** One input under one model. Returns null when any of its calls got no answer. */
async function runInput(job, input, model, meter, errors, wait = sleep) {
  let failed = false;
  const note = (m) => { errors[m] = (errors[m] || 0) + 1; };
  const call = async (fn, ok = reply => reply != null && reply !== '') => {
    let last = 'no answer';
    for (let i = 0; i < ATTEMPTS; i++) {
      if (!meter.canSpend()) { last = 'spend cap reached'; break; }
      let charged = false;
      const onUsage = (u, m) => { charged = true; meter.record(u, m); };
      try {
        const reply = await fn({ model, onUsage });
        if (ok(reply)) return reply;
      } catch (e) { last = String(e.message).slice(0, 160); }
      if (!charged) meter.record(FAILED_CALL_TOKENS, model);
      if (i < ATTEMPTS - 1) await wait(5000 * (i + 1));
    }
    failed = true; // some callers swallow the throw, so the flag decides
    note(last);
    throw new Error(last);
  };
  try {
    const result = await job.run(input, { model, call });
    return failed ? null : result;
  } catch (e) {
    if (!failed) note(`scoring: ${String(e.message).slice(0, 160)}`);
    return null;
  }
}

async function main() {
  const argv = process.argv.slice(2);
  if (hasHelpFlag(argv)) {
    console.log('Usage: node scripts/evals/haiku-callers-compare.js [--callers=a,b] [--inputs=20] [--cap-usd=20] [--dry-run]');
    return;
  }
  const arg = (name, dflt) => (argv.find(x => x.startsWith(`--${name}=`)) || `--${name}=${dflt}`).slice(name.length + 3);
  const dryRun = argv.includes('--dry-run');
  const capUsd = Number(arg('cap-usd', MAX_CAP_USD));
  const perJob = Number(arg('inputs', 20));
  const names = arg('callers', Object.keys(CALLERS).join(',')).split(',');
  const unknown = names.filter(n => !CALLERS[n]);
  if (unknown.length) throw new Error(`unknown callers: ${unknown.join(', ')}`);
  if (!(capUsd > 0 && capUsd <= MAX_CAP_USD)) throw new Error(`--cap-usd must be in (0, ${MAX_CAP_USD}]`);
  if (!(Number.isInteger(perJob) && perJob >= MIN_INPUTS && perJob <= 50)) throw new Error(`--inputs must be ${MIN_INPUTS} to 50`);
  if (!dryRun && !process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY not set');

  const meter = createMeter(capUsd, { capModel: OLD, concurrency: CONCURRENCY });
  const report = { card: 'BRO-9875', at: new Date().toISOString(), oldModel: OLD, newModel: NEW, capUsd, callers: {} };
  for (const name of names) {
    const jobs = {};
    for (const [jobName, make] of Object.entries(CALLERS[name])) {
      const job = make();
      const inputs = await job.inputs(perJob);
      if (dryRun) {
        jobs[jobName] = { inputs: inputs.length, ids: inputs.map(x => x.id) };
        console.log(`${name}/${jobName}: ${inputs.length} inputs`);
        continue;
      }
      const errors = {};
      const runs = [];
      for (const [model, rep] of RUNS) runs.push({ model, rep, results: await pool(inputs, x => runInput(job, x, model, meter, errors)) });
      jobs[jobName] = {
        ...scoreJob(runs), errors,
        perInput: inputs.map((x, i) => ({ id: x.id, runs: runs.map(r => r.results[i]) })),
        ...(job.samples ? { samples: job.samples } : {}),
      };
      console.log(`${name}/${jobName}: ${jobs[jobName].pass ? 'PASS' : `FAIL (${jobs[jobName].failures.join('; ')})`}`);
    }
    report.callers[name] = { ...(dryRun ? {} : { pass: Object.values(jobs).every(j => j.pass) }), jobs };
    if (!dryRun) console.log(`${name}: ${report.callers[name].pass ? 'MOVE to CLAUDE_HAIKU_5' : 'STAY on CLAUDE_HAIKU'}`);
  }
  report.spend = { ...meter.totals, capPricedUsd: r3(meter.totals.capPricedUsd), listUsd: r3(meter.totals.listUsd) };
  console.log('COMPARE-JSON:');
  console.log(JSON.stringify(report));
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => process.exit(process.exitCode || 0));
}
module.exports = { CALLERS, RUNS, scoreJob, runInput, spread, pick };
