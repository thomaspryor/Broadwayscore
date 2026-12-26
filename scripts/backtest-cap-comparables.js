#!/usr/bin/env node
/**
 * Leave-one-out backtest of the comparables capitalization (BRO-5849 step 4).
 * Every record with a DISCLOSED capitalization is re-run as if it had none:
 * the estimate is built from the pool without that record, the model runs on
 * it, and the result is scored against the same ground truth as
 * backtest-recoupment-ground-truth.js. This is the only place the guess meets
 * known answers. Advisory: it gates nothing.
 * Both model runs ignore reported outcomes to keep those answers out of the predictions.
 *
 * Usage: node scripts/backtest-cap-comparables.js [--json] [--truth=reported|all] [--type=musical|play] [--opt=<name>...] [--fit [--record]]
 *
 * --type keeps one show type (BRO-5872: the musicals-only leave-one-out run).
 * --opt=<name> runs both sides with that shadow option on (the names
 * backtest-recoupment-ground-truth.js takes), so an option is scored on
 * guessed caps as well as disclosed ones.
 * --fit (BRO-5869) fits the comparables constants leave-one-out against the
 * disclosed figures only (no outcomes), then scores the winner as a shadow
 * against the live constants on the reported-% shows and on recoupment timing
 * at the announcement (both on guessed caps) against the ORIGINAL constants,
 * and applies the adoption rule in scripts/lib/cap-comparables-fit.js. It
 * adopts nothing itself. --record writes the result to
 * tests/fixtures/cap-comparables-fit.json under the scope (--type, else "all").
 */
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const path = require('path');
const os = require('os');
const { makeGrossesLookup } = require('./lib/grosses-lookup');
const { liveModelRun } = require('./lib/model-drift');
const { makeLeaveOneOutCapEstimator, isDisclosedCapitalization, optsWithCapEstimate, disclosedPool, capEstimatorFromPool } = require('./lib/cap-comparables');
const fit = require('./lib/cap-comparables-fit');
const { truthRows, rangeError, category, summarize } = require('./lib/recoupment-ground-truth');

const args = process.argv.slice(2);
const TRUTH = (args.find((a) => a.startsWith('--truth=')) || '--truth=all').slice(8);
const TYPE = (args.find((a) => a.startsWith('--type=')) || '').slice(7) || null;
// --opt=name or --opt=name=false, as backtest-recoupment-ground-truth.js takes them.
const OPTS = Object.fromEntries(args.filter((a) => a.startsWith('--opt=')).map((a) => a.slice(6).split('=')).map(([n, v]) => [n, v !== 'false']));
// A misspelt option would run as a no-op and read as "no change": it must be one scripts/lib reads.
const LIB = path.join(__dirname, 'lib');
const LIB_SRC = fs.readdirSync(LIB).filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(path.join(LIB, f), 'utf8')).join('\n');
const unknown = Object.keys(OPTS).filter((n) => !/^\w+$/.test(n) || !new RegExp(`\\bopts\\.${n}\\b`).test(LIB_SRC));
if (unknown.length) { console.error(`Unknown --opt: ${unknown.join(', ')} (no scripts/lib module reads it)`); process.exit(2); }
const DATA = path.join(__dirname, '..', 'data');
const dataFile = (f) => (fs.existsSync(path.join(DATA, f)) ? path.join(DATA, f) : path.join(os.homedir(), 'broadway-scorecard-data', f));
const load = (f) => JSON.parse(fs.readFileSync(dataFile(f), 'utf8'));
const shows = Object.values(load('shows.json').shows);
const commercial = load('commercial.json').shows;
const L = makeGrossesLookup(load('grosses.json'), load('grosses-history.json'));
const by = {};
for (const s of shows) { if (s.slug) by[s.slug] = s; if (s.id) by[s.id] = s; }

function looRun(params = null, truthMode = TRUTH) {
const capRows = [];
const pctRows = [];
for (const [key, comm] of Object.entries(commercial)) {
  const show = by[key] || by[comm.slug] || by[key.replace(/-\d{4}$/, '')];
  if (!show || !isDisclosedCapitalization(comm)) continue;
  if (TYPE && !String(show.type || '').startsWith(TYPE)) continue;
  // The pool without this record.
  const est = makeLeaveOneOutCapEstimator(shows, commercial, comm, params)(show, comm);
  if (!est) continue;
  const ratio = est.value / comm.capitalization;
  capRows.push({ slug: key, actual: comm.capitalization, est: est.value, ratio, inside: comm.capitalization >= est.low && comm.capitalization <= est.high, n: est.n, type: show.type });
  const bare = { ...comm }; delete bare.capitalization;
  const run = liveModelRun(show, bare, L, { ...OPTS, capComparables: true, capEstimator: () => est, ignoreReportedOutcome: true });
  const real = liveModelRun(show, comm, L, { ...OPTS, ignoreReportedOutcome: true });
  if (!run.result || !real.result) continue;
  for (const { truth, tier } of truthRows(comm, show, truthMode)) {
    if (tier !== 'gate' && truthMode === 'reported') continue;
    const o = real.result.recoupmentPctCentral; const n = run.result.recoupmentPctCentral;
    pctRows.push({ slug: key, kind: truth.kind, ...category(show), oldPct: o, newPct: n, oldErr: rangeError(o, truth), newErr: rangeError(n, truth),
      // The guess calls a not-recouped show recouped, or the reverse.
      flipped: (o >= 100) !== (n >= 100) });
  }
}
return { capRows, pctRows };
}

/** Per-show error on the guessed cap for the reported-% rows (truth=reported), averaged over a show's rows. */
function reportedPctErrors(params) {
  const acc = {};
  for (const r of looRun(params, 'reported').pctRows) {
    if (r.kind !== 'reported-pct') continue;
    (acc[r.slug] = acc[r.slug] || []).push(r.newErr);
  }
  return Object.fromEntries(Object.entries(acc).map(([k, v]) => [k, Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10]));
}

/**
 * Recoupment timing at the announcement, every recouped record with a
 * disclosed cap run on its leave-one-out guess instead: old side the live
 * constants, new side the candidate. Reported truth only.
 */
function timingOnGuess(candidate) {
  const { buildTimingRows, libsFrom } = require('./lib/recoupment-timing-report');
  const { summarize: sum } = require('./lib/recoupment-ground-truth');
  const base = libsFrom(path.join(__dirname, 'lib'));
  const records = fit.heldOutRecords(shows, commercial, { type: TYPE });
  // modelAt hands classifyTier a copy of the show (closingDate cut at the replay date), so key by id.
  const idOf = (show) => show.slug || show.id;
  const orig = new Map(records.map((r) => [idOf(r.show), r.comm]));
  const pool = disclosedPool(shows, commercial);
  const stripped = {};
  for (const [key, comm] of Object.entries(commercial)) {
    const show = by[key] || by[comm.slug] || by[key.replace(/-\d{4}$/, '')];
    if (!show || orig.get(idOf(show)) !== comm) continue;
    const bare = { ...comm }; delete bare.capitalization;
    stripped[key] = bare;
  }
  const withGuess = (params) => {
    const cache = new Map();
    const est = (show) => {
      const id = idOf(show);
      if (!orig.has(id)) return null;
      if (!cache.has(id)) cache.set(id, capEstimatorFromPool(pool.filter((d) => d.comm !== orig.get(id)), params)(show, orig.get(id)));
      return cache.get(id);
    };
    const o = (s, c, opts) => optsWithCapEstimate({ ...(opts || {}), capComparables: true, capEstimator: est }, s, c);
    return {
      classifyTier: (s, c, a, opts) => base.classifyTier(s, c, a, o(s, c, opts)),
      calculateRecoupment: (s, c, a, w, opts) => base.calculateRecoupment(s, c, a, w, o(s, c, opts)),
    };
  };
  const { rows } = buildTimingRows({ shows, commercial: stripped, lookup: L, by, oldLibs: withGuess(fit.ORIGINAL_CAP_PARAMS), newLibs: withGuess(candidate), truth: 'reported' });
  const g = sum(rows)['kind:timing:at-recoup'] || { n: 0, oldMae: null, newMae: null };
  return { n: g.n, liveMae: g.oldMae, candidateMae: g.newMae };
}

if (args.includes('--fit')) {
  const records = fit.heldOutRecords(shows, commercial, { type: TYPE });
  const { live, best } = fit.fitParams(shows, commercial, records);
  const baselinePct = reportedPctErrors(fit.ORIGINAL_CAP_PARAMS);
  const candidatePct = fit.sameParams(best.params, fit.ORIGINAL_CAP_PARAMS) ? baselinePct : reportedPctErrors(best.params);
  const timing = timingOnGuess(best.params);
  const decision = fit.adoptionDecision({ baseline: { reportedPct: baselinePct, timingMae: timing.liveMae }, candidate: { reportedPct: candidatePct, timingMae: timing.candidateMae } });
  const mae = (m) => { const v = Object.values(m); return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null; };
  const out = {
    card: 'BRO-5869', type: TYPE, records: records.length,
    live: { params: live.params, capMedianAbsLogError: Math.round(live.medianAbsLogError * 1000) / 1000, n: live.n, reportedPctMae: mae(baselinePct), timingAtRecoupMae: timing.liveMae },
    candidate: { params: best.params, capMedianAbsLogError: Math.round(best.medianAbsLogError * 1000) / 1000, n: best.n, reportedPctMae: mae(candidatePct), timingAtRecoupMae: timing.candidateMae },
    timingRows: timing.n,
    reportedPct: Object.fromEntries(Object.keys(baselinePct).filter((k) => k in candidatePct).sort().map((k) => [k, { live: baselinePct[k], candidate: candidatePct[k] }])),
    decision,
  };
  if (args.includes('--record')) {
    // The fixture is in the public repo: aggregates and per-row errors only, no show names (commercial.json is private).
    const anon = { ...out, recordedOn: new Date().toISOString().slice(0, 10), reportedPct: Object.values(out.reportedPct) };
    const file = path.join(__dirname, '..', 'tests', 'fixtures', 'cap-comparables-fit.json');
    const prev = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    fs.writeFileSync(file, `${JSON.stringify({ ...prev, [TYPE || 'all']: anon }, null, 2)}\n`);
  }
  if (args.includes('--json')) { console.log(JSON.stringify(out, null, 2)); return require('./lib/exit-flushed.js').exitFlushed(0); }
  const p = (x) => `windows ${x.windows.join('/')}, min ${x.minSample}, q ${x.quantile}, growth ${x.growth}, splitRevival ${x.splitRevival}`;
  console.log(`Leave-one-out constant fit over ${records.length} disclosed caps${TYPE ? ` (${TYPE}s)` : ''}`);
  console.log(`  original:  ${p(out.live.params)}  median |ln| ${out.live.capMedianAbsLogError} (n ${out.live.n})`);
  console.log(`  candidate: ${p(out.candidate.params)}  median |ln| ${out.candidate.capMedianAbsLogError} (n ${out.candidate.n})`);
  console.log(`Reported-% shows on the guessed cap (${Object.keys(baselinePct).length}): MAE original ${out.live.reportedPctMae}, candidate ${out.candidate.reportedPctMae}`);
  for (const [k, v] of Object.entries(out.reportedPct)) console.log(`  ${k.padEnd(36)} ${String(v.live).padStart(7)} -> ${v.candidate}`);
  console.log(`Timing at the announcement on the guessed cap (${timing.n} rows): MAE original ${timing.liveMae}, candidate ${timing.candidateMae}`);
  console.log(`Adoption rule (>= 6 of 8 reported-% shows improved and a lower timing MAE): ${decision.adopt ? 'MET' : 'NOT MET'}: ${decision.reason}`);
  return require('./lib/exit-flushed.js').exitFlushed(0);
}

const { capRows, pctRows } = looRun();
const median = (v) => { const s = [...v].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
const capSummary = {
  n: capRows.length,
  medianAbsLogError: median(capRows.map((r) => Math.abs(Math.log(r.ratio)))),
  within25pct: capRows.filter((r) => r.ratio >= 0.75 && r.ratio <= 1.25).length,
  within2x: capRows.filter((r) => r.ratio >= 0.5 && r.ratio <= 2).length,
  insideP10P90: capRows.filter((r) => r.inside).length,
};
const pctSummary = summarize(pctRows);
const flips = pctRows.filter((r) => r.flipped).length;
if (args.includes('--json')) { console.log(JSON.stringify({ capSummary, pctSummary, flips }, null, 2)); return require('./lib/exit-flushed.js').exitFlushed(0); }
console.log(`Leave-one-out cap estimate vs disclosed capitalization: ${capSummary.n} shows${TYPE ? ` (${TYPE}s only)` : ''}${Object.keys(OPTS).length ? `, opts ${Object.keys(OPTS).join(', ')}` : ''}`);
console.log(`  median |ln(est/actual)| ${capSummary.medianAbsLogError?.toFixed(2)} (0.29 = off by a third); within 25%: ${capSummary.within25pct}; within 2x: ${capSummary.within2x}; actual inside the estimate's P10-P90: ${capSummary.insideP10P90}`);
console.log('Model on the guess vs model on the disclosed cap, scored against ground truth (old = disclosed cap, new = comparables):');
console.log('group                n   old MAE  new MAE  old inside  new inside');
for (const [g, s] of Object.entries(pctSummary)) console.log(`${g.padEnd(20)} ${String(s.n).padStart(3)} ${String(s.oldMae).padStart(8)} ${String(s.newMae).padStart(8)} ${String(s.oldInside).padStart(11)} ${String(s.newInside).padStart(11)}`);
console.log(`Recouped/not-recouped flips caused by the guess: ${flips} of ${pctRows.length}`);
