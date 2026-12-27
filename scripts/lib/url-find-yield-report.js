'use strict';
/**
 * URL_FIND link-finding yield from the gap-recovery ledger (BRO-8631).
 *
 * The nightly's 14-day paid-SERP yield (3.9% on 2026-11-30) counted every
 * URL_FIND row where SERP ran, including the ~2/3 of rows written while the
 * Wayback / Common Crawl breaker had tripped ('index_down_this_run', fixed in
 * BRO-8542). On those rows the free indexes never got their turn, so the
 * sample is not the steady-state chain SERP runs in. This module measures the
 * yield on a clean denominator:
 *   - rows where a free index (Wayback / Common Crawl) was down or failed are
 *     excluded entirely: an index_down_this_run error, or the index failed /
 *     answered at most half its queries (the url-find-method-health rule; a
 *     typed archive_auth_required block is per publisher and steady-state, so it
 *     only means that index did not run);
 *   - a method counts as ran only when it actually ran: not skipped for budget
 *     ('skipped_paid', the hidden setting that kept paid search off), not
 *     'not_applicable', not absent (an earlier method found the link first);
 *     a SERP 'error' always counts as ran, outages included: 'serp_unavailable'
 *     can follow a query that already spent (url-discovery fallback hitting the
 *     query cap), so leaving it out could only inflate the yield;
 *   - accepted = the pending_push row whose detail.foundBy names the method
 *     (the later 'recovered' row carries no foundBy, so each accept counts once).
 * A SERP 'error' that is not an outage still counts as ran (a paid search whose
 * candidate fetch then failed reads 'error'; leaving it out inflates the yield
 * that earns more spend, BRO-8529 Codex ship-check).
 *
 * Pure and dependency-free (the nightly and the morning digest load it).
 */

const METHODS = Object.freeze(['AGG_LINK', 'OUTLET_SITEMAP', 'WAYBACK_CDX', 'COMMON_CRAWL', 'SERP', 'SLUG_GUESS']);
const PAID = 'SERP';
const FREE_INDEX = Object.freeze(['WAYBACK_CDX', 'COMMON_CRAWL']);
const NOT_RUN = new Set(['skipped_paid', 'not_applicable']);
const SERP_OUTAGE = /^(serp_unavailable|no_serp_key)$/;
const INDEX_DOWN = /index_down_this_run/;
const METHOD_DONE = new Set(['no_candidates', 'not_applicable', 'candidates_refused']);
const { isMostlyAnswered } = require('./url-find-method-health');
/** A free index on this row was down or mostly failed (mirrors urlFindMethodErrorRates). */
function freeIndexDegraded(methods, errs) {
  if (Object.values(errs).some((v) => INDEX_DOWN.test(String(v)))) return true;
  return FREE_INDEX.some((m) => {
    const st = methods[m];
    // A typed archive auth block (status or error text) is per publisher and steady-state, not an outage.
    if (!st || NOT_RUN.has(st) || ((st === 'pending_index' || st === 'prefix_refused') && !errs[m]) /* BRO-8827: waiting on the slow lane, not an outage; failed exact lookups still count */ || st === 'archive_auth_required' || /^archive_auth_required/.test(String(errs[m] || ''))) return false;
    const failed = st === 'error' || (errs[m] && !METHOD_DONE.has(st));
    return !!failed && !isMostlyAnswered(errs[m]);
  });
}
// Bookkeeping rows about an earlier attempt (the landing, a reopen), not a search.
const NOT_AN_ATTEMPT = new Set(['recovered', 'reopened', 'superseded']);

/** Outlet slug from a ledger reviewKey ("show-id/outlet--critic.json"). */
function outletOf(reviewKey) {
  const f = String(reviewKey || '').split('/').pop() || '';
  const i = f.indexOf('--');
  return (i > 0 ? f.slice(0, i) : f.replace(/\.json$/, '')) || 'unknown';
}

/**
 * How one URL_FIND row bears on yield. Pure.
 * @returns {null | {indexDown:boolean, ran:Object<string,boolean>, serp:string, serpRanRaw:boolean, acceptedBy:string|null, foundUnreadable:boolean}}
 *   serpRanRaw: the old BRO-8529 test (SERP status present, not skipped / not applicable)
 *   serp: 'ran' | 'skipped_paid' | 'not_applicable' | 'not_reached'; serpOutage: SERP ran but answered serp_unavailable
 */
function classifyUrlFindRow(r) {
  if (!r || r.strategy !== 'URL_FIND' || !r.detail || !r.detail.methods || NOT_AN_ATTEMPT.has(r.outcome)) return null;
  const methods = r.detail.methods;
  const errs = r.detail.methodErrors || {};
  const indexDown = freeIndexDegraded(methods, errs);
  const ran = {};
  for (const m of METHODS) { const st = methods[m]; ran[m] = !!st && !NOT_RUN.has(st) && st !== 'archive_auth_required'; }
  const s = methods[PAID];
  let serp;
  if (ran[PAID]) serp = 'ran';
  else if (!s) serp = 'not_reached';
  else serp = s;
  const acceptedBy = r.outcome === 'pending_push' && r.detail.foundBy ? r.detail.foundBy : null;
  return { indexDown, ran, serp, serpOutage: s === 'error' && SERP_OUTAGE.test(String(errs[PAID] || '')), serpRanRaw: !!s && !NOT_RUN.has(s), acceptedBy, foundUnreadable: s === 'found_unreadable' };
}

function emptyCell() { return { rows: 0, indexDown: 0, skippedPaid: 0, serpOutage: 0, serpRanRaw: 0, serpAcceptedRaw: 0, serpRan: 0, serpAccepted: 0, serpFoundUnreadable: 0, freeRan: 0, freeAccepted: 0, anyAccepted: 0 }; }
function addRow(cell, c) {
  cell.rows++;
  const serpAcc = c.acceptedBy === PAID;
  if (c.serpRanRaw) { cell.serpRanRaw++; if (serpAcc) cell.serpAcceptedRaw++; }
  // Exclusion buckets are disjoint: index-down first, then (on clean rows) paid skipped / SERP outage.
  if (c.indexDown) { cell.indexDown++; return; }
  if (c.serp === 'skipped_paid') cell.skippedPaid++;
  if (c.serpOutage) cell.serpOutage++;
  if (c.acceptedBy) cell.anyAccepted++;
  if (c.serp === 'ran') { cell.serpRan++; if (serpAcc) cell.serpAccepted++; if (c.foundUnreadable) cell.serpFoundUnreadable++; }
  if (FREE_INDEX.some((m) => c.ran[m])) { cell.freeRan++; if (FREE_INDEX.includes(c.acceptedBy)) cell.freeAccepted++; }
}
function ratio(a, b) { return b ? a / b : null; }
function finish(cell) {
  return { ...cell, serpYield: ratio(cell.serpAccepted, cell.serpRan), serpYieldRaw: ratio(cell.serpAcceptedRaw, cell.serpRanRaw), freeYield: ratio(cell.freeAccepted, cell.freeRan) };
}

/**
 * Yield report over a window. Pure.
 * @param {Array} rows ledger rows
 * @param {{nowMs?:number, days?:number, sinceMs?:number}} [o] window = [sinceMs ?? now-days, now]
 * @returns {{window:{from:string,to:string}, totals:Object, byMethod:Array, byNight:Array, byOutlet:Array}}
 */
function urlFindYieldReport(rows, { nowMs = Date.now(), days = 14, sinceMs = null } = {}) {
  const from = sinceMs != null ? sinceMs : nowMs - days * 864e5;
  const totals = emptyCell();
  const nights = new Map(); const outlets = new Map();
  const methodRan = Object.fromEntries(METHODS.map((m) => [m, 0]));
  const methodAcc = Object.fromEntries(METHODS.map((m) => [m, 0]));
  for (const r of rows || []) {
    const t = Date.parse((r && r.ts) || '');
    if (!(t >= from) || t > nowMs) continue;
    const c = classifyUrlFindRow(r);
    if (!c) {
      // A bookkeeping row the old formula still counted as a SERP run: raw column only.
      if (legacySerpRan(r)) totals.serpRanRaw++;
      continue;
    }
    addRow(totals, c);
    const night = new Date(t).toISOString().slice(0, 10);
    if (!nights.has(night)) nights.set(night, emptyCell());
    addRow(nights.get(night), c);
    const o = outletOf(r.reviewKey);
    if (!outlets.has(o)) outlets.set(o, emptyCell());
    addRow(outlets.get(o), c);
    if (!c.indexDown) for (const m of METHODS) { if (c.ran[m]) methodRan[m]++; if (c.acceptedBy === m) methodAcc[m]++; }
  }
  return {
    window: { from: new Date(from).toISOString(), to: new Date(nowMs).toISOString() },
    totals: finish(totals),
    byMethod: METHODS.map((m) => ({ method: m, paid: m === PAID, ran: methodRan[m], accepted: methodAcc[m], yield: ratio(methodAcc[m], methodRan[m]) })),
    byNight: [...nights.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([night, cell]) => ({ night, ...finish(cell) })),
    byOutlet: [...outlets.entries()].map(([outlet, cell]) => ({ outlet, ...finish(cell) }))
      .sort((a, b) => b.serpRan - a.serpRan || b.rows - a.rows || a.outlet.localeCompare(b.outlet)),
  };
}

/**
 * The nightly's paid-SERP yield (BRO-8529 shape) on the corrected denominator,
 * with the old raw numbers alongside so the row shows the difference. Pure.
 */
function serpYieldCorrected(rows, { nowMs = Date.now(), days = 14 } = {}) {
  const t = urlFindYieldReport(rows, { nowMs, days }).totals;
  return {
    ran: t.serpRan, accepted: t.serpAccepted, yield: t.serpYield, foundUnreadable: t.serpFoundUnreadable, days,
    rawRan: t.serpRanRaw, rawAccepted: t.serpAcceptedRaw, rawYield: t.serpYieldRaw,
    excludedIndexDown: t.indexDown, skippedPaid: t.skippedPaid, serpOutage: t.serpOutage,
  };
}

/** The old (BRO-8529) formula's view of a row, bookkeeping rows included: SERP status present, not skipped. */
function legacySerpRan(r) {
  const s = r && r.strategy === 'URL_FIND' && r.detail && r.detail.methods && r.detail.methods.SERP;
  return !!s && !NOT_RUN.has(s);
}

const pct = (y) => (y == null ? '—' : `${(100 * y).toFixed(1)}%`);
/** Markdown tables for the card / owner. Pure. */
function formatYieldReport(rep, { title = 'URL_FIND yield', topOutlets = 15 } = {}) {
  const t = rep.totals;
  const out = [];
  out.push(`### ${title} (${rep.window.from.slice(0, 16)}Z → ${rep.window.to.slice(0, 16)}Z)`);
  out.push('');
  out.push(`URL_FIND rows ${t.rows}: ${t.indexDown} written while a free index was down or mostly failing (excluded); of the ${t.rows - t.indexDown} clean rows, paid search skipped on ${t.skippedPaid}, SERP ran on ${t.serpRan} (${t.serpOutage} of them answered serp_unavailable, counted as ran).`);
  out.push(`Paid SERP corrected: ${t.serpAccepted}/${t.serpRan} = ${pct(t.serpYield)} (old denominator: ${t.serpAcceptedRaw}/${t.serpRanRaw} = ${pct(t.serpYieldRaw)}); SERP found a walled link it could not read: ${t.serpFoundUnreadable}.`);
  out.push(`Free index (Wayback/Common Crawl) on clean rows: ${t.freeAccepted}/${t.freeRan} = ${pct(t.freeYield)}.`);
  out.push('');
  out.push('| Method | Paid | Ran (clean rows) | Accepted | Yield |');
  out.push('|---|---|---:|---:|---:|');
  for (const m of rep.byMethod) out.push(`| ${m.method} | ${m.paid ? 'yes' : ''} | ${m.ran} | ${m.accepted} | ${pct(m.yield)} |`);
  out.push('');
  out.push('| Night (UTC) | Rows | Index down | Paid skipped | SERP ran (clean) | SERP accepted | SERP yield | Old yield | Free ran | Free accepted | Free yield |');
  out.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const n of rep.byNight) out.push(`| ${n.night} | ${n.rows} | ${n.indexDown} | ${n.skippedPaid} | ${n.serpRan} | ${n.serpAccepted} | ${pct(n.serpYield)} | ${pct(n.serpYieldRaw)} | ${n.freeRan} | ${n.freeAccepted} | ${pct(n.freeYield)} |`);
  out.push('');
  out.push(`| Outlet (top ${topOutlets} by SERP runs) | Rows | Index down | SERP ran (clean) | SERP accepted | SERP yield | Walled | Free ran | Free accepted |`);
  out.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const o of rep.byOutlet.slice(0, topOutlets)) out.push(`| ${o.outlet} | ${o.rows} | ${o.indexDown} | ${o.serpRan} | ${o.serpAccepted} | ${pct(o.serpYield)} | ${o.serpFoundUnreadable} | ${o.freeRan} | ${o.freeAccepted} |`);
  return out.join('\n');
}

module.exports = { urlFindYieldReport, serpYieldCorrected, classifyUrlFindRow, freeIndexDegraded, formatYieldReport, outletOf, METHODS, FREE_INDEX };
