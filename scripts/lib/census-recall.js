'use strict';

/**
 * census-recall.js — the pure decision layer for SERP-census recall
 * measurement (Coverage Verdict S1; tasks #872 + #898).
 *
 * #872 built the harness (scripts/audit-serp-census-recall.js): it runs the
 * scoped census arms and the naive "what the owner actually types" arm side by
 * side over recent openings and reports what each found. It ran ONCE. #898 is
 * the meta-failure that followed: a one-shot measurement cannot see a
 * regression, because a regression is a CHANGE, and one number has nothing to
 * change from. Every arm improvement shipped before it (#371/#444/#720/#767)
 * had the same shape — improve an arm, never measure the whole, so the next
 * silent breakage is invisible by construction.
 *
 * So this module holds the two things a cadence needs and a one-shot run does
 * not:
 *
 *   1. perArmRecall() — attribute recall to the INDIVIDUAL arm that found the
 *      URLs, not just to the run. A run-level number hides the failure mode
 *      that actually happens here: one arm dies (a query builder regresses, a
 *      provider stops honouring a date window) while the others cover for it,
 *      so the headline barely moves and nobody looks. Per-arm, a dead arm
 *      reads as a dead arm.
 *
 *   2. detectRecallRegression() — judge the latest run against the arm's own
 *      recent history, not a hardcoded floor. Recall is denominator-driven:
 *      ground truth is the union of everything all arms found, so a week where
 *      the naive arm digs up six long-tail blogs mechanically DROPS the scoped
 *      arm's recall without anything having broken. Only movement relative to
 *      the same arm's own recent baseline is evidence.
 *
 * ── Why recall is pooled (micro-averaged), not averaged per show ────────────
 * A per-show mean gives a regional show with 2 findable reviews the same vote
 * as a Broadway opening with 14, and the sample is small enough (5-20 shows)
 * that one sparse show swings the headline. Pooling — total URLs found over
 * total ground-truth URLs — weights each show by how much evidence it carries.
 * Per-category breakdowns are reported alongside precisely because the pooled
 * number is Broadway-weighted, and off-west-end/regional shows have 2-4 total
 * reviews (Coverage Verdict plan, S1).
 *
 * ── Why samples are classified before they are counted ──────────────────────
 * Two kinds of show cannot honestly contribute to a recall number:
 *   · a show that opened hours ago — Google indexes major outlets ~3h+ after
 *     publication (memory/feedback_serp_opening_night_timing.md), so its
 *     "missing" reviews are missing from the INDEX, not from the census. It is
 *     `settling`, and counting it manufactures a recall dip every opening
 *     night.
 *   · a show with no openingDate — 377 exist in the corpus. The #872 harness
 *     dropped these silently at selection time, which is the same invisible
 *     coverage hole the whole sprint is about. They are `unknown-date`:
 *     excluded from the headline, but COUNTED and named in the report.
 */

/** Hours after opening during which SERP indexing is still settling. */
const SETTLING_HOURS = 24;

const REGRESSION_DEFAULTS = {
  /** Prior runs whose median forms the baseline for each arm. */
  baselineRuns: 4,
  /** Minimum prior runs before any verdict other than 'blind' is possible. */
  minBaselineRuns: 2,
  /** Absolute recall drop vs the recent median that counts as a regression. */
  dropThreshold: 0.15,
  /**
   * Corroboration for a recall drop: the arm must ALSO be finding materially
   * fewer URLs per show. Without this, denominator growth alone reads as a
   * regression — measured on a fixture where the scoped arm found the same 32
   * URLs every week while one good naive week grew ground truth 40 -> 70, the
   * detector reported "scoped down 0.343" with nothing broken. Recall falling
   * while absolute yield holds means the WORLD got bigger, not that the arm got
   * worse.
   */
  yieldDropRatio: 0.25,
  /**
   * Slow-drift rule. A rolling median slides down WITH a gradual decline, so a
   * 0.05/week slide from 0.80 to 0.30 never trips the week-on-week threshold —
   * verified across a 10-week fixture, zero alerts while recall halved. This
   * compares the latest run against the median of the runs BEFORE the recent
   * baseline window, which does not slide with it.
   */
  driftThreshold: 0.25,
  /** Older runs (before the baseline window) whose median anchors the drift rule. */
  driftLookbackRuns: 8,
  /**
   * Runs whose ground truth is thinner than this cannot support a recall
   * comparison — with 6 truth URLs a single long-tail blog moves recall by
   * 0.17, which is the entire threshold. Report it rather than alerting on it.
   */
  minTruthUrls: 10,
  /**
   * Runs that measured fewer shows than this cannot support a recall
   * comparison either (BRO-2296). minTruthUrls alone let a single show through:
   * on 2026-10-05 four of the five sampled shows had opened that day and were
   * excluded as settling, and The Hairy Ape alone (18 truth URLs, a venue name
   * the naive query handles badly) reported "naive regressed". One show's
   * quirks are not an arm's recall.
   */
  minShows: 3,
  /**
   * An arm whose baseline recall is under this is already contributing almost
   * nothing; a further "drop" there is noise, not news.
   */
  minBaselineRecall: 0.1,
  /**
   * Noise-aware week-on-week threshold (BRO-7970). Each run samples only ~5
   * shows, so a family's recall swings run to run: the naive family's sd over
   * 12 judgeable runs is 0.154 (0.17-0.78), the same size as the flat 0.15
   * threshold, so "regressed" fired on a 0.157 dip while on-disk and combined
   * recall were steady. The week-on-week threshold is now
   * max(dropThreshold, noiseSigmas x sd of up to noiseLookbackRuns prior
   * judgeable runs); a quiet arm (scoped, sd 0.07) keeps the flat floor, a
   * noisy one needs a drop beyond its own noise. Slow-drift and dead-arm rules
   * are untouched. Needs minNoiseRuns samples, else the flat floor applies.
   */
  noiseSigmas: 1.5,
  maxNoiseRelaxFraction: 0.75,
  noiseLookbackRuns: 12,
  minNoiseRuns: 6,
  /**
   * Corroboration (BRO-8829). Five cards in 30 days (7000, 7480, 7970, 8752,
   * 8766) were each a single SERP family dipping on a ~5-show sample while
   * combined recall (what the pipeline actually finds) stayed 0.79-0.99, and
   * each was fixed by tuning one threshold. A family-level dip now needs the
   * pooled recall to fall too: it is reported as a dip, not 'regressed', while
   * combinedRecall holds above combinedFloor and within combinedDropThreshold
   * of its own prior median, unless the previous run was down too. A dead
   * family (absent, or collapsed to <= collapseRecall) fires at once; a single
   * query slot fires on its second low run, so a broken slot cannot hide behind
   * the other arms for more than a week.
   */
  combinedFloor: 0.7,
  combinedDropThreshold: 0.15,
  collapseRecall: 0.02,
  /**
   * A query slot at <= collapseRecall for this many runs in a row is dead even
   * when its baseline is too low for the drop rules (which need 0.15 to fall).
   * silentMinBaseline: what it had to find before, to have anything to lose.
   */
  silentRuns: 3,
  silentMinBaseline: 0.05,
};

/**
 * How recall is counted (BRO-8829). 2 = one review per article identity, stored
 * files flagged as another show excluded, hidden results matched to known
 * reviews (census-hidden-match.js). Numbers from different methods are not
 * comparable, so the detector only judges a run against runs of its own method.
 * Bump this, and replay the ledger (replay-census-recall-ledger.js), whenever
 * the counting changes.
 */
const RECALL_METHOD = 2;
const methodOf = (e) => (e && Number(e.method)) || 1;

/**
 * Did the provider hand back links, or hide most of them? (BRO-8829.) A hidden
 * result counts only when it is recognised, so a search arm reads lower while
 * links are hidden (from 2026-11-16: about 0.45 -> 0.2 for the plain search)
 * with nothing wrong in our searches. Search arms are therefore judged only
 * against runs of the same kind; a switch starts a new baseline by itself.
 * Observed shares are ~0 or ~0.6, so the cut point is not delicate.
 */
function linksHidden(e) {
  const h = (e && e.hiddenResults) || {};
  return h.raw > 0 && h.hidden / h.raw >= 0.25;
}

/**
 * Arm family for an arm label. Individual arms are labelled with their slot
 * ('scoped-q0', 'naive-p1') so a single dead query is visible; the family is
 * what the trend line and the digest speak in.
 * @param {string} arm
 * @returns {string}
 */
function armFamily(arm) {
  const s = String(arm || '');
  const dash = s.indexOf('-');
  return dash > 0 ? s.slice(0, dash) : s;
}

/**
 * Classify a show for measurement.
 *
 * @param {object} show shows.json record
 * @param {object} [opts] {now: epoch ms, settlingHours}
 * @returns {{state:'measured'|'settling'|'unknown-date', reason:string}}
 */
function classifySample(show, opts = {}) {
  const now = opts.now === undefined ? Date.now() : opts.now;
  const settlingHours = opts.settlingHours === undefined ? SETTLING_HOURS : opts.settlingHours;
  // A date-only openingDate ('2026-10-04') parses as UTC midnight — ~23h
  // BEFORE a 7pm ET curtain, so a 24h window ended about an hour after the
  // reviews dropped (BRO-2296: The Hairy Ape read "opened 43h ago" when ~21h
  // had passed). Date-only means "some time that day", so the window starts
  // at the end of it.
  const raw = show && show.openingDate ? String(show.openingDate) : '';
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const opening = raw ? Date.parse(raw) + (dateOnly ? 24 * 3600000 : 0) : NaN;
  if (!Number.isFinite(opening)) {
    return {
      state: 'unknown-date',
      reason: 'no parseable openingDate — measured but excluded from the headline recall',
    };
  }
  const hoursSince = (now - opening) / 3600000;
  if (hoursSince < settlingHours) {
    return {
      state: 'settling',
      reason: `opened ${Math.max(0, Math.round(hoursSince))}h ago (<${settlingHours}h) — SERP indexing still settling`,
    };
  }
  return { state: 'measured', reason: `opened ${Math.round(hoursSince / 24)}d ago` };
}

/** Unique accepted URLs an arm record carries. */
function armUrls(armRec) {
  return new Set(Array.isArray(armRec && armRec.urls) ? armRec.urls : []);
}

/**
 * Pooled per-arm and per-family recall across report rows.
 *
 * Every accepted URL is in ground truth by construction (truth is the union of
 * all arms plus what is already on disk), so an arm's recall is simply the
 * share of truth it recovered — no intersection needed. What DOES need care is
 * de-duplication: the three scoped queries overwhelmingly return the same
 * reviews, so summing their per-query counts would report a "recall" above 1.
 *
 * @param {Array<object>} rows report rows ({counts:{truth}, arms:[{arm, urls, ok}]})
 * @returns {{truthUrls:number, shows:number, arms:object, families:object}}
 */
function perArmRecall(rows) {
  const list = Array.isArray(rows) ? rows : [];
  let truthUrls = 0;
  const arms = new Map();     // label → {found, queries, failed}
  const families = new Map(); // family → {found, arms:Set, failed}

  for (const row of list) {
    const truth = Number(row && row.counts && row.counts.truth) || 0;
    truthUrls += truth;

    const familyUrls = new Map(); // family → Set (deduped within this show)
    for (const rec of (row && row.arms) || []) {
      const label = String(rec.arm || 'unknown');
      const fam = armFamily(label);
      const urls = armUrls(rec);

      if (!arms.has(label)) arms.set(label, { found: 0, queries: 0, failed: 0 });
      const a = arms.get(label);
      a.found += urls.size;
      a.queries += 1;
      if (rec.ok === false) a.failed += 1;

      if (!families.has(fam)) families.set(fam, { found: 0, arms: new Set(), failed: 0 });
      const f = families.get(fam);
      f.arms.add(label);
      if (rec.ok === false) f.failed += 1;

      if (!familyUrls.has(fam)) familyUrls.set(fam, new Set());
      for (const u of urls) familyUrls.get(fam).add(u);
    }
    for (const [fam, urls] of familyUrls) families.get(fam).found += urls.size;
  }

  // Union of the scoped arms and onDisk, per show, then pooled. This is #872's
  // headline — "would we have missed this review?" — which no single family
  // answers alone (naive is a reference arm, not part of the pipeline).
  // Ported from the parallel #901 implementation that landed on main.
  let combinedFound = 0;
  for (const row of list) {
    const u = new Set();
    for (const rec of (row && row.arms) || []) {
      const fam = armFamily(String(rec.arm || ''));
      if (fam !== 'scoped' && fam !== 'onDisk') continue;
      for (const url of armUrls(rec)) u.add(url);
    }
    combinedFound += u.size;
  }

  const recallOf = (found) => (truthUrls === 0 ? null : round3(found / truthUrls));
  const armOut = {};
  for (const [label, a] of [...arms].sort((x, y) => x[0].localeCompare(y[0]))) {
    armOut[label] = { found: a.found, queries: a.queries, failed: a.failed, recall: recallOf(a.found) };
  }
  const famOut = {};
  for (const [fam, f] of [...families].sort((x, y) => x[0].localeCompare(y[0]))) {
    famOut[fam] = { found: f.found, arms: f.arms.size, failed: f.failed, recall: recallOf(f.found) };
  }
  return {
    truthUrls,
    shows: list.length,
    arms: armOut,
    families: famOut,
    combinedRecall: recallOf(combinedFound),
    combinedFound,
  };
}

/**
 * Pooled recall per market category, so a Broadway-shaped headline cannot mask
 * a market where the census is blind (S1: per-category expectations).
 * @param {Array<object>} rows
 * @returns {Object<string, {shows:number, truthUrls:number, families:object}>}
 */
function perCategoryRecall(rows) {
  const byCat = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const cat = (row && row.market) || 'unknown';
    if (!byCat.has(cat)) byCat.set(cat, []);
    byCat.get(cat).push(row);
  }
  const out = {};
  for (const [cat, catRows] of [...byCat].sort((a, b) => a[0].localeCompare(b[0]))) {
    const agg = perArmRecall(catRows);
    out[cat] = { shows: agg.shows, truthUrls: agg.truthUrls, families: agg.families };
  }
  return out;
}

/**
 * One trend-ledger record for a completed run.
 *
 * `measuredRows` are the rows that count; excluded rows are still tallied by
 * state so a run that measured nothing says so instead of reporting a clean
 * recall computed over zero shows.
 *
 * @param {object} report {generatedAt, naivePages, shows:[rows]}
 * @param {object} [opts] {date, unavailableArms, settlingSkipped}
 * @returns {object} trend record
 */
function summarizeRun(report, opts = {}) {
  const rows = Array.isArray(report && report.shows) ? report.shows : [];
  const measured = rows.filter(r => (r.sampleState || 'measured') === 'measured');
  const excluded = {};
  for (const r of rows) {
    const s = r.sampleState || 'measured';
    if (s === 'measured') continue;
    excluded[s] = (excluded[s] || 0) + 1;
  }
  // Settling shows are now skipped at selection (BRO-2296), so they never
  // reach `rows`; the caller passes the count so the tally stays visible.
  if (opts.settlingSkipped > 0) excluded.settling = (excluded.settling || 0) + opts.settlingSkipped;
  const agg = perArmRecall(measured);
  const generatedAt = (report && report.generatedAt) || null;
  return {
    date: opts.date || (generatedAt ? String(generatedAt).slice(0, 10) : null),
    generatedAt,
    method: RECALL_METHOD,
    naivePages: (report && report.naivePages) !== undefined ? report.naivePages : null,
    shows: agg.shows,
    // Measured shows that contributed any ground truth. A show nothing could
    // find (0 truth URLs) adds no evidence, so minShows counts these.
    informativeShows: measured.filter(r => ((r.counts && r.counts.truth) || 0) > 0).length,
    excluded,
    truthUrls: agg.truthUrls,
    onDiskUrls: measured.reduce((n, r) => n + ((r.counts && r.counts.onDisk) || 0), 0),
    newFromNaive: measured.reduce((n, r) => n + ((r.newFromNaive || []).length), 0),
    offShowOnDisk: measured.reduce((n, r) => n + ((r.counts && r.counts.offShowOnDisk) || 0), 0),
    // How much of the provider's answer had no link, and how much of that was still recognised.
    hiddenResults: hiddenTally(measured),
    families: mapValues(agg.families, v => v.recall),
    arms: mapValues(agg.arms, v => v.recall),
    // Absolute yield per measured show, the denominator-free companion to
    // recall. detectRecallRegression() requires BOTH to fall before it alerts,
    // so a week where ground truth simply grew cannot masquerade as a
    // regression.
    combinedRecall: agg.combinedRecall,
    familyYield: mapValues(agg.families, v => (agg.shows ? round3(v.found / agg.shows) : null)),
    armYield: mapValues(agg.arms, v => (agg.shows ? round3(v.found / agg.shows) : null)),
    armsFailed: mapValues(agg.arms, v => v.failed),
    armQueries: mapValues(agg.arms, v => v.queries),
    // Measured shows whose record could support each optional query slot.
    slotSupport: {
      'scoped-q1': measured.filter(r => r.supports && (r.supports.hasVenue || r.supports.hasPeople)).length,
      'scoped-q2': measured.filter(r => r.supports && r.supports.hasVenue && r.supports.hasPeople).length,
    },
    // Arms whose input was unavailable this run (e.g. review-texts not checked
    // out, so `onDisk` is 0 for infrastructure reasons). These are skipped by
    // the detector rather than read as a collapse.
    unavailableArms: Array.isArray(opts.unavailableArms) ? opts.unavailableArms : [],
    byCategory: mapValues(perCategoryRecall(measured), v => ({
      shows: v.shows,
      truthUrls: v.truthUrls,
      families: mapValues(v.families, f => f.recall),
    })),
    sampleIds: measured.map(r => r.showId),
  };
}

/** {raw, hidden, matched, unknown} over every SERP arm of the given rows. */
function hiddenTally(rows) {
  const t = { raw: 0, hidden: 0, matched: 0, unknown: 0 };
  for (const rec of rows.flatMap(r => r.arms || [])) {
    if (rec.arm === 'onDisk') continue;
    t.raw += Number(rec.raw) || 0;
    t.hidden += Array.isArray(rec.hidden) ? rec.hidden.length : 0;
    t.matched += Number(rec.hiddenMatched) || 0;
    t.unknown += Number(rec.hiddenUnknown) || 0;
  }
  return t;
}

/**
 * Judge the latest run against the arms' own recent history.
 *
 * Verdicts, and why each exists rather than collapsing into "ok":
 *   blind              — too little history to compare. Saying "ok" here is
 *                        exactly how a detector reports health it has not
 *                        measured (the #647 lesson, arm-yield.js).
 *   insufficient-sample— the run's ground truth is too thin for a ratio to
 *                        mean anything.
 *   regressed          — an arm's recall fell >= dropThreshold below its own
 *                        median, or an arm that used to report vanished.
 *   ok                 — compared, nothing moved.
 *
 * @param {Array<object>} entries chronological trend records (latest last)
 * @param {object} [opts] overrides for REGRESSION_DEFAULTS
 * @returns {{verdict:string, reason:string, regressions:Array<object>, latest:object|null, comparedArms:number}}
 */
function detectRecallRegression(entries, opts = {}) {
  const cfg = { ...REGRESSION_DEFAULTS, ...opts };
  const list = (Array.isArray(entries) ? entries : []).filter(e => e && typeof e === 'object');
  const latest = list.length ? list[list.length - 1] : null;
  // A run too thin to be judged is also too thin to judge others by
  // (BRO-2296): the 1-show 2026-10-05 row would otherwise sit in the next
  // four baselines. Rows without a `shows` count predate the field and stay.
  const history = list.slice(0, -1).filter(e => methodOf(e) === methodOf(latest) && isJudgeableEntry(e, cfg));
  const prior = history.slice(-cfg.baselineRuns);

  if (!latest) {
    return { verdict: 'blind', reason: 'no trend entries recorded yet', regressions: [], latest: null, comparedArms: 0 };
  }
  if (prior.length < cfg.minBaselineRuns) {
    return {
      verdict: 'blind',
      reason: `only ${prior.length} prior run(s) on record (need ${cfg.minBaselineRuns}) — no baseline to judge against yet`,
      regressions: [], latest, comparedArms: 0,
    };
  }
  if ((latest.truthUrls || 0) < cfg.minTruthUrls) {
    return {
      verdict: 'insufficient-sample',
      reason: `latest run found only ${latest.truthUrls || 0} ground-truth URL(s) (need ${cfg.minTruthUrls}) — too thin for a recall comparison`,
      regressions: [], latest, comparedArms: 0,
    };
  }
  const latestShows = informativeShowsOf(latest);
  if (latestShows !== null && latestShows < cfg.minShows) {
    const excluded = Object.entries(latest.excluded || {}).map(([k, n]) => `${n} ${k}`).join(', ');
    return {
      verdict: 'insufficient-sample',
      reason: `latest run measured only ${latestShows} show(s) with any findable reviews (need ${cfg.minShows})${excluded ? `; excluded: ${excluded}` : ''} — one show's quirks are not an arm's recall`,
      regressions: [], latest, comparedArms: 0,
    };
  }

  // Judge BOTH levels. Families are what the digest speaks in; individual arms
  // are where the failure this cadence exists to catch actually shows — one
  // query slot dying while its siblings cover for it moves the family by less
  // than the threshold and would otherwise report a clean pass.
  const unavailable = new Set(latest.unavailableArms || []);
  const regressions = [];
  const silent = [];
  let comparedArms = 0;
  const skipped = [];

  for (const level of ['families', 'arms']) {
    const yieldKey = level === 'families' ? 'familyYield' : 'armYield';
    const latestLevel = latest[level] || {};
    const names = new Set(prior.flatMap(e => Object.keys(e[level] || {})));

    for (const arm of [...names].sort()) {
      if (unavailable.has(arm)) {
        skipped.push(`${arm} (input unavailable this run)`);
        continue;
      }
      // The arm's own last measured runs: a run that could not measure this arm
      // (value null) must not push its real baseline out of the window.
      const measuredEver = history.filter(e => Number.isFinite((e[level] || {})[arm]) && !(e.unavailableArms || []).includes(arm));
      const measuredBy = armFamily(arm) === 'onDisk' ? measuredEver : measuredEver.filter(e => linksHidden(e) === linksHidden(latest));
      const armPrior = measuredBy.slice(-cfg.baselineRuns);
      const samples = armPrior.map(e => e[level][arm]);
      if (samples.length < cfg.minBaselineRuns) {
        if (measuredEver.length >= cfg.minBaselineRuns) skipped.push(`${arm} (provider ${linksHidden(latest) ? 'now hides most links' : 'returns links again'}: new baseline, ${samples.length} of ${cfg.minBaselineRuns} runs)`);
        continue;
      }
      const current = latestLevel[arm];
      const unbroken = measuredEver.slice(1 - cfg.silentRuns).every(e => measuredBy.includes(e)); // no other-kind run in between
      if (level === 'arms' && unbroken && silentFor(measuredBy, arm, latest, cfg)) {
        silent.push({
          level, arm, baseline: round3(silentBaseline(measuredBy, arm, cfg)), current: round3(current),
          drop: round3(silentBaseline(measuredBy, arm, cfg) - current), rule: 'silent-slot',
          reason: `found almost nothing for ${cfg.silentRuns} runs in a row (median recall ${round3(silentBaseline(measuredBy, arm, cfg))} before that)`,
        });
        continue;
      }
      const baseline = median(samples);
      if (baseline < cfg.minBaselineRecall) continue;

      if (level === 'arms' && !(arm in latestLevel) && /^scoped-q[1-9]/.test(arm)) {
        // Asked only for a show with a distinctive venue or a known creative name
        // (q2 needs both). Not a dead slot, unless enough sampled shows had them.
        const able = latest.slotSupport ? latest.slotSupport[arm] || 0 : 0;
        if (able >= cfg.minShows) {
          silent.push({
            level, arm, baseline: round3(baseline), current: null, drop: round3(baseline), rule: 'not-asked',
            reason: `never asked this run although ${able} sampled show(s) have the venue or names it uses`,
          });
          continue;
        }
        skipped.push(`${arm} (no sampled show supports this query)`);
        continue;
      }
      if (current === null) {
        // Recorded as null: this run could not measure the arm (see replay-census-recall-ledger.js).
        skipped.push(`${arm} (not measured this run)`);
        continue;
      }
      if (typeof current !== 'number' || !Number.isFinite(current)) {
        // An arm that used to report and no longer appears is the dead-arm
        // shape — silence read as health is the failure this whole cadence
        // exists to stop, so it is a regression, not a skip.
        regressions.push({
          level, arm, baseline: round3(baseline), current: null, drop: round3(baseline),
          reason: `reported in ${samples.length} prior run(s) (median recall ${round3(baseline)}) but is absent from the latest run`,
        });
        continue;
      }
      if (level === 'families') comparedArms += 1;

      // Corroboration: absolute per-show yield must have fallen too, else the
      // recall drop is denominator growth (a good week elsewhere), not decay.
      const yieldSamples = armPrior
        .map(e => (e[yieldKey] || {})[arm])
        .filter(v => typeof v === 'number' && Number.isFinite(v));
      const baseYield = yieldSamples.length ? median(yieldSamples) : null;
      const curYield = (latest[yieldKey] || {})[arm];
      const yieldKnown = baseYield !== null && baseYield > 0 && typeof curYield === 'number';
      // Sample-mix guard (BRO-4185): yield is URLs per show, so a week that
      // samples thin shows (4 small off-Broadway shows, ~4.5 truth URLs each
      // vs a 23.8 median on 2026-09-21) drops EVERY arm's yield with nothing
      // broken, and the corroboration above then passes by construction.
      // Only the part of the yield drop beyond the drop in ground-truth
      // density counts.
      const density = e => (e && e.shows > 0 && e.truthUrls > 0 ? e.truthUrls / e.shows : null);
      const baseDensitySamples = armPrior.map(density).filter(v => v !== null);
      const baseDensity = baseDensitySamples.length ? median(baseDensitySamples) : null;
      const curDensity = density(latest);
      const densityDrop = baseDensity && curDensity !== null ? Math.max(0, (baseDensity - curDensity) / baseDensity) : 0;
      const yieldFell = !yieldKnown || (baseYield - curYield) / baseYield - densityDrop >= cfg.yieldDropRatio;
      const yieldNote = yieldKnown ? `${round3(curYield)} vs ${round3(baseYield)} URLs/show` : 'yield unknown';

      const drop = baseline - current;
      // Runs where this arm's input was unavailable recorded a fake 0; they are not noise.
      const noiseSamples = measuredBy.slice(-cfg.noiseLookbackRuns)
        .filter(e => !(e.unavailableArms || []).includes(arm))
        .map(e => (e[level] || {})[arm])
        .filter(v => typeof v === 'number' && Number.isFinite(v));
      const noiseSd = noiseSamples.length >= cfg.minNoiseRuns ? sampleSd(noiseSamples) : 0;
      // Noise may relax the bar but never past a 75% collapse of the baseline:
      // a low-recall arm falling to ~0 must always fire (flat floor still applies).
      const dropThreshold = Math.min(
        Math.max(cfg.dropThreshold, cfg.noiseSigmas * noiseSd),
        Math.max(cfg.dropThreshold, cfg.maxNoiseRelaxFraction * baseline),
      );
      if (drop >= dropThreshold && yieldFell) {
        regressions.push({
          level, arm, baseline: round3(baseline), current: round3(current), drop: round3(drop),
          rule: 'week-on-week',
          reason: `recall ${round3(current)} vs ${round3(baseline)} median over ${samples.length} prior run(s) — down ${round3(drop)} (threshold ${round3(dropThreshold)}), yield ${yieldNote}`,
        });
        continue;
      }

      // Slow drift: compare against runs OLDER than the sliding baseline window.
      const older = measuredBy.slice(0, Math.max(0, measuredBy.length - cfg.baselineRuns)).slice(-cfg.driftLookbackRuns);
      const olderSamples = older
        .map(e => (e[level] || {})[arm])
        .filter(v => typeof v === 'number' && Number.isFinite(v));
      if (olderSamples.length >= cfg.minBaselineRuns) {
        const anchor = median(olderSamples);
        // BRO-8766: confirm against the previous run. One 5-show sample is
        // noisy (naive sd 0.154); 2026-12-01 read 0.098 (all-UK sample, thin
        // provider pages) after 0.286 and fired slow-drift on a single point
        // while on-disk/combined recall were 0.93/0.96. Drift must hold on the
        // mean of the latest two runs; a real decay persists and fires next week.
        const prevRun = measuredBy[measuredBy.length - 1];
        const prevVal = prevRun && !(prevRun.unavailableArms || []).includes(arm) ? (prevRun[level] || {})[arm] : undefined;
        const driftCurrent = typeof prevVal === 'number' && Number.isFinite(prevVal) ? (current + prevVal) / 2 : current;
        const driftDrop = anchor - driftCurrent;
        if (anchor >= cfg.minBaselineRecall && driftDrop >= cfg.driftThreshold) {
          regressions.push({
            level, arm, baseline: round3(anchor), current: round3(driftCurrent), drop: round3(driftDrop),
            rule: 'slow-drift',
            reason: `recall ${round3(driftCurrent)} (mean of latest two runs) vs ${round3(anchor)} median over ${olderSamples.length} older run(s) — down ${round3(driftDrop)} across the whole window (drift threshold ${cfg.driftThreshold}); each week's step stayed under the week-on-week threshold`,
          });
        }
      }
    }
  }

  // Corroboration: split off dips the pooled recall does not confirm.
  const dips = [];
  if (regressions.length && typeof latest.combinedRecall === 'number') {
    const combinedPrior = prior.map(e => e.combinedRecall).filter(v => typeof v === 'number' && Number.isFinite(v));
    const combinedBase = combinedPrior.length >= cfg.minBaselineRuns ? median(combinedPrior) : null;
    const combinedHolds = latest.combinedRecall >= cfg.combinedFloor
      && (combinedBase === null || combinedBase - latest.combinedRecall < cfg.combinedDropThreshold);
    if (combinedHolds) {
      for (const r of regressions.splice(0)) {
        const raw = (latest[r.level] || {})[r.arm];
        // One query slot sees ~20 reviews over 5 shows and reads 0 by chance: resampling
        // 25 shows re-measured on 2026-12-25 with nothing broken, single-slot dips made
        // 11% of runs warn. So only a whole family collapsing fires at once; a slot has
        // to stay down for a second run, like any other dip.
        const dead = r.current === null || typeof raw !== 'number' || (r.level === 'families' && raw <= cfg.collapseRecall);
        // Persistence: an arm already below its baseline on the previous run too is
        // a trend, not one noisy 5-show sample, so it warns even if pooled recall holds.
        // Either of the previous two runs: a fault that hits one market comes and goes
        // with the sample, so asking for two in a row would never report it.
        const persisted = history.slice(-2).filter(e => armFamily(r.arm) === 'onDisk' || linksHidden(e) === linksHidden(latest)).some((e) => {
          const v = (e.unavailableArms || []).includes(r.arm) ? undefined : (e[r.level] || {})[r.arm];
          return typeof v === 'number' && r.baseline - v >= cfg.dropThreshold;
        });
        (dead || persisted ? regressions : dips).push(r);
      }
    }
  }

  regressions.push(...silent); // three runs are their own confirmation

  if (regressions.length) {
    return {
      verdict: 'regressed',
      reason: regressions.map(r => `${r.arm}: ${r.reason}`).join('; ')
        + (latest.hiddenResults && latest.hiddenResults.hidden
          ? `; provider returned ${latest.hiddenResults.hidden} of ${latest.hiddenResults.raw} results without their address, ${latest.hiddenResults.matched} recognised and ${latest.hiddenResults.unknown} reading as reviews we do not hold: check whether that share or the breadcrumb format changed first`
          : ''),
      regressions, dips, latest, comparedArms, skipped,
    };
  }
  if (comparedArms === 0) {
    return {
      verdict: 'blind',
      reason: `no search method has ${cfg.minBaselineRuns} comparable prior runs — nothing to judge${skipped.length ? ` (skipped: ${skipped.join(', ')})` : ''}`,
      regressions: [], latest, comparedArms: 0, skipped,
    };
  }
  return {
    verdict: 'ok',
    reason: `${comparedArms} search method(s) within their noise-adjusted threshold (floor ${cfg.dropThreshold}) of their ${prior.length}-run median${dips.length ? ` (uncorroborated dip, combined recall ${latest.combinedRecall} steady: ${dips.map(d => d.arm).join(', ')})` : ''}${skipped.length ? ` (skipped: ${skipped.join(', ')})` : ''}`,
    regressions: [], dips, latest, comparedArms, skipped,
  };
}

/** Median recall of the arm over the baseline runs before its silent streak. */
function silentBaseline(measuredBy, arm, cfg) {
  const before = measuredBy.slice(0, measuredBy.length - (cfg.silentRuns - 1)).slice(-cfg.baselineRuns).map(e => e.arms[arm]);
  return before.length >= cfg.minBaselineRuns ? median(before) : 0;
}

/**
 * Has this query slot found (almost) nothing for cfg.silentRuns runs, latest
 * included? A run that asked it for fewer than minShows shows proves nothing
 * (the people query runs only for shows with known creative names).
 */
function silentFor(measuredBy, arm, latest, cfg) {
  const streak = [...measuredBy.slice(-(cfg.silentRuns - 1)), latest];
  return streak.length === cfg.silentRuns
    && streak.every(e => Number.isFinite((e.arms || {})[arm]) && e.arms[arm] <= cfg.collapseRecall
      && ((e.armQueries || {})[arm] ?? cfg.minShows) >= cfg.minShows)
    && silentBaseline(measuredBy, arm, cfg) >= cfg.silentMinBaseline;
}

/** Shows that carried ground truth; falls back to `shows` for older entries, null if neither. */
function informativeShowsOf(e) {
  if (e && typeof e.informativeShows === 'number') return e.informativeShows;
  if (e && typeof e.shows === 'number') return e.shows;
  return null;
}

/**
 * Could this trend entry be judged — and so may it judge others? One rule for
 * the detector's latest-run check, its baselines, and the same-date
 * replacement in appendTrendEntry()/merge-census-recall-trend.js (BRO-2296):
 * a 1-show run must neither raise an alarm nor sit in the next four medians,
 * nor displace a sound measurement of the same day. Fields an older entry
 * lacks are not held against it.
 */
function isJudgeableEntry(e, opts = {}) {
  const cfg = { ...REGRESSION_DEFAULTS, ...opts };
  if (!e || typeof e !== 'object') return false;
  const shows = informativeShowsOf(e);
  if (shows !== null && shows < cfg.minShows) return false;
  if (typeof e.truthUrls === 'number' && e.truthUrls < cfg.minTruthUrls) return false;
  return true;
}

/** Does `candidate` outrank `incumbent` for the same date? Newer method first, then judgeable, then ground truth. */
function outranksSameDayEntry(candidate, incumbent) {
  // Newer counting method first (BRO-8829): the detector ignores older-method rows.
  if (methodOf(candidate) !== methodOf(incumbent)) return methodOf(candidate) > methodOf(incumbent);
  const a = isJudgeableEntry(candidate);
  const b = isJudgeableEntry(incumbent);
  if (a !== b) return a;
  return ((candidate && candidate.truthUrls) || 0) > ((incumbent && incumbent.truthUrls) || 0);
}

/**
 * Did the whole run hit a dead scraping chain rather than a real recall drop?
 *
 * A missing key, an exhausted ScrapingBee cap or a dead Bright Data zone makes
 * every SERP arm return nothing — numerically identical to every arm having
 * regressed to zero. Recording that would put a fabricated collapse into the
 * median every future run is judged against, so the caller must record nothing
 * when this is true. The test is RAW results, not accepted URLs: a run can
 * legitimately accept zero (all results filtered as ticketing/wrong-production)
 * while the providers are perfectly healthy.
 *
 * `onDisk` is excluded — it is a filesystem read, not a provider call, and
 * counting it would mask an outage on any show that already has reviews.
 *
 * @param {Array<object>} rows report rows
 * @returns {{outage:boolean, serpRuns:number, productiveRuns:number}}
 */
function detectProviderOutage(rows, opts = {}) {
  // Not "zero productive runs" but "almost none". A ScrapingBee cap hit partway
  // through, or one dead provider in the chain, leaves a handful of successful
  // queries among many empty ones — enough to clear a zero-test while the run's
  // recall is mostly fiction. A run has to answer for a meaningful share of its
  // queries before its numbers are allowed into the baseline.
  const minProductiveFraction = opts.minProductiveFraction === undefined ? 0.34 : opts.minProductiveFraction;
  const serpRuns = (Array.isArray(rows) ? rows : [])
    .flatMap(r => ((r && r.arms) || []).filter(a => a && a.arm !== 'onDisk'));
  const productiveRuns = serpRuns.filter(a => (Number(a.raw) || 0) > 0).length;
  const fraction = serpRuns.length ? productiveRuns / serpRuns.length : 1;
  return {
    outage: serpRuns.length > 0 && fraction < minProductiveFraction,
    serpRuns: serpRuns.length,
    productiveRuns,
    productiveFraction: round3(fraction),
  };
}

/** Parse a JSONL trend file's contents into records, skipping unparseable lines. */
function parseTrendJsonl(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const rec = JSON.parse(t);
      if (rec && typeof rec === 'object') out.push(rec);
    } catch { /* a torn line must not blind the whole detector */ }
  }
  return out;
}

function sampleSd(nums) {
  if (nums.length < 2) return 0;
  const m = nums.reduce((a, b) => a + b, 0) / nums.length;
  return Math.sqrt(nums.reduce((a, b) => a + (b - m) ** 2, 0) / (nums.length - 1));
}

function median(nums) {
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function round3(n) {
  return typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 1000) / 1000 : n;
}

function mapValues(obj, fn) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) out[k] = fn(v);
  return out;
}

module.exports = {
  RECALL_METHOD,
  REGRESSION_DEFAULTS,
  SETTLING_HOURS,
  armFamily,
  classifySample,
  detectProviderOutage,
  detectRecallRegression,
  informativeShowsOf,
  isJudgeableEntry,
  outranksSameDayEntry,
  parseTrendJsonl,
  perArmRecall,
  perCategoryRecall,
  summarizeRun,
};
