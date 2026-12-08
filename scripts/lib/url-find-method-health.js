/**
 * url-find-method-health.js: pure URL_FIND method-outage detector (BRO-8000).
 * No requires on purpose: the morning digest / nightly row load this file and
 * must not pull scraper.js or playwright (tests/unit/morning-digest-action.test.mjs).
 */
'use strict';
const FC = require('./url-find-failure-class'); // BRO-8810: pure, no requires of its own

// Statuses a finished method may carry (mirror of gap-url-find METHOD_DONE).
const METHOD_DONE = new Set(['no_candidates', 'not_applicable', 'candidates_refused']);
/**
 * BRO-8000 class guard: per URL_FIND method, the share of runs in the last day
 * whose status was an error or a blocked route. A method that fails most of
 * its runs is an outage, not "nothing found". Pure. Returns
 * [{method, runs, errored, rate, lastError}] for methods over `threshold`
 * (default >50%) with at least `minRuns` runs.
 */
const METHOD_FAIL_STATUS = new Set(['error', 'archive_auth_required', 'index_ip_blocked']);
// BRO-8542: "<METHOD> partial: k/n queries failed" with k <= n/2 means most of
// the index answered (the method ran, often found links): counted as `partial`,
// not as an errored run, so a slow archive night does not read as an outage.
// Only "mostly answered" (at most half the queries failed) is partial; 5/6 failed is a failed run.
const PARTIAL_RE = /\bpartial: (\d+)\/(\d+) queries failed/;
function isMostlyAnswered(err) { const m = PARTIAL_RE.exec(String(err || '')); return !!m && Number(m[1]) * 2 <= Number(m[2]); }
// BRO-8542 (second half): a review skipped because the method's breaker is OPEN
// (error 'index_down_this_run') never asked the index anything. The breaker
// already counted the real failures that opened it (and each cooled-down probe),
// so these skips are `breakerSkipped`, outside runs/errored/rate: otherwise one
// slow night writes hundreds of skip rows and the alert reads 85% "failed"
// after the breaker did its job (2026-12-03 nightly: 166/195).
// A true outage still alerts: the failure that opens the breaker and every failed probe are written as
// '[index_down_this_run] <METHOD> <message>' (gap-url-find.js indexDownLabel), which this anchored match leaves counted as errored.
const isBreakerSkip = (err) => String(err || '') === 'index_down_this_run'; // = gap-url-find INDEX_SKIP_LABEL (this file has no requires)
// BRO-8841: a 24h window lets a fixed route keep alerting all day on failures from before the fix
// (COMMON_CRAWL 1835/2304 on 2026-12-06: 1556 of them from one pre-fix afternoon, ~90% answering since).
// A method alerts only when its latest RECENT_RUNS runs fail too. A 'blocking us' style label needs most
// failed runs to carry that class; a minority class never names the problem.
const RECENT_RUNS = 50;
const TIME_BUDGET_RE = /\bmethod_time_budget\b/;
function urlFindMethodErrorRates(rows, { nowMs = Date.now(), hours = 24, threshold = 0.5, minRuns = 5, recentRuns = RECENT_RUNS } = {}) {
  const since = nowMs - hours * 3600000;
  const by = {};
  const ordered = (rows || []).filter((r) => r && r.strategy === 'URL_FIND').sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')));
  for (const r of ordered) {
    if (!r || r.strategy !== 'URL_FIND') continue;
    const t = Date.parse(r.ts || '');
    if (!Number.isFinite(t) || t < since) continue;
    const ms = (r.detail && r.detail.methods) || {};
    const errs = (r.detail && r.detail.methodErrors) || {};
    for (const [m, st] of Object.entries(ms)) {
      // BRO-8827: 'pending_index' = Wayback prefix work waiting on the slow lane: neither a run nor a failure,
      // unless its exact lookups failed too (methodErrors set): then it is a real (partial) failure.
      if (st === 'skipped_paid' || st === 'not_run' || ((st === 'pending_index' || st === 'prefix_refused') && !errs[m])) continue; // BRO-8949: a host refusing prefix scans is not a failing method
      const b = by[m] || (by[m] = { method: m, runs: 0, errored: 0, partial: 0, blocked: 0, breakerSkipped: 0, lastError: null, classes: {} });
      const failed = METHOD_FAIL_STATUS.has(st) || (errs[m] && !METHOD_DONE.has(st));
      if (failed && isBreakerSkip(errs[m])) { b.breakerSkipped++; continue; }
      b.runs++;
      (b.seq || (b.seq = [])).push(null);
      if (failed && st !== 'archive_auth_required' && st !== 'index_ip_blocked' && isMostlyAnswered(errs[m])) { b.partial++; continue; }
      if (failed) { b.errored++; b.seq[b.seq.length - 1] = { cls: FC.failureClassFromError(errs[m] || st), tb: TIME_BUDGET_RE.test(String(errs[m] || '')) }; if (TIME_BUDGET_RE.test(String(errs[m] || ''))) b.timeBudget = (b.timeBudget || 0) + 1; if (st === 'archive_auth_required' || st === 'index_ip_blocked' || /^(archive_auth_required|index_ip_blocked)/.test(String(errs[m] || ''))) b.blocked = (b.blocked || 0) + 1; b.lastError = errs[m] || st;
        const fc = FC.failureClassFromError(errs[m] || st); if (fc) b.classes[fc] = (b.classes[fc] || 0) + 1; }
    }
  }
  // BRO-8810: the dominant failure class names the problem. 'down' only when no class was seen (unconfirmed) or the
  // second IP failed too; owner text says "blocking us" / "needs login" otherwise.
  const dominant = (c) => Object.entries(c).sort((a, b) => b[1] - a[1])[0];
  // BRO-8841: labelled from the recent failures only, so a fixed old burst cannot name tonight's problem.
  const label = (fails) => {
    const classes = {};
    let tb = 0;
    for (const f of fails) { if (f.cls) classes[f.cls] = (classes[f.cls] || 0) + 1; if (f.tb) tb++; }
    const d = dominant(classes);
    if (d && d[1] * 2 > fails.length) return { failureClass: d[0], failureLabel: FC.labelFor(d[0]) };
    if (tb * 2 > fails.length) return { failureClass: 'time_budget', failureLabel: 'running out of time' };
    return { failureClass: null, failureLabel: null };
  };
  return Object.values(by).map((b) => {
    const { seq = [], ...rest } = b;
    const tail = seq.slice(-recentRuns);
    const fails = tail.filter(Boolean);
    const recentErrored = fails.length;
    return { ...rest, ...label(fails), rate: b.runs ? b.errored / b.runs : 0, recentRuns: tail.length, recentErrored, recentRate: tail.length ? recentErrored / tail.length : 0 };
  })
    // BRO-8841: with enough runs the last RECENT_RUNS decide: mostly answering = fixed (no alert from older
    // failures); mostly failing = an outage even after a busy good day (the 24h rate would hide it).
    .filter((b) => b.recentRuns < minRuns || b.recentRate > threshold || (b.blocked >= minRuns && b.recentErrored >= minRuns))
    // The 403 is per publisher, so a typed block can sit under 50% across all hosts: any 5+ typed blocks a day alert too.
    // A short dead-index run writes few real rows (opener + a probe per cool-down) but many skips: skips alongside
    // all-failed real lookups prove the outage, so they stand in for the missing runs (reviewer finding, BRO-8542).
    .filter((b) => (b.runs >= minRuns || (b.runs > 0 && b.errored === b.runs && b.breakerSkipped >= minRuns)) && (b.rate > threshold || b.blocked >= minRuns || (b.recentRuns >= minRuns && b.recentRate > threshold))).sort((a, b) => b.rate - a.rate);
}


module.exports = { RECENT_RUNS, urlFindMethodErrorRates, isBreakerSkip, METHOD_FAIL_STATUS, isMostlyAnswered };
