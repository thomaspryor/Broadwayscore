'use strict';
/**
 * Daily per-show commercial field coverage (BRO-9017). Pure: entries in, rows out.
 * For each Broadway show that is running or opened in the last 2 years: which fields are filled, whether each
 * filled figure carries a citation, and how old the record is. A field that is missing or unsourced on a record
 * last touched more than 30 days ago is a gap.
 */
const { isCommercialScope } = require('./commercial-scope');
const { isRangeOnlyCost } = require('./cost-range');

const DAY = 86400000;
const GAP_DAYS = 30;
const WINDOW_DAYS = 730;

const has = (v) => v !== undefined && v !== null && v !== '';
const text = (v) => typeof v === 'string' && v.trim() !== '';

function inWindow(show, now) {
  if (show.status === 'open' || show.status === 'previews') return true;
  const d = Date.parse(show.openingDate || show.previewsStartDate || '');
  return Number.isFinite(d) && now - d <= WINDOW_DAYS * DAY && d <= now + 120 * DAY;
}

function fieldState(entry, show) {
  const est = entry.isEstimate || {};
  const closed = show.status === 'closed';
  const f = {
    capitalization: { filled: has(entry.capitalization), sourced: text(entry.capitalizationSource) && est.capitalization !== true },
    weeklyRunningCost: { filled: has(entry.weeklyRunningCost) || isRangeOnlyCost(entry), sourced: text(entry.weeklyRunningCostSource) && est.weeklyRunningCost !== true },
    designation: { filled: text(entry.designation) && entry.designation !== 'TBD', sourced: true },
  };
  if (closed) f.recoupment = { filled: entry.recouped === true || entry.recouped === false, sourced: entry.recouped === true ? text(entry.recoupedSource) : true };
  return f;
}

function buildCoverage(shows, commercial, now = Date.now()) {
  const rows = [];
  for (const show of shows) {
    if (!isCommercialScope(show) || !inWindow(show, now)) continue;
    const entry = commercial[show.id] || commercial[show.slug] || null;
    const t = entry ? Date.parse(entry.lastUpdated || entry.lastResearchedAt || '') : NaN;
    const ageDays = Number.isFinite(t) ? Math.floor((now - t) / DAY) : null;
    const fields = entry ? fieldState(entry, show) : {};
    const gaps = entry ? Object.entries(fields).filter(([, v]) => !v.filled || !v.sourced).map(([k, v]) => `${k}:${v.filled ? 'unsourced' : 'missing'}`) : ['no-record'];
    rows.push({ id: show.id, status: show.status, ageDays, gaps, stale: gaps.length > 0 && (ageDays === null || ageDays > GAP_DAYS) });
  }
  return rows;
}

function summarize(rows) {
  const stale = rows.filter((r) => r.stale);
  return { shows: rows.length, withGaps: rows.filter((r) => r.gaps.length).length, staleGaps: stale.length, stale: stale.map((r) => ({ id: r.id, gaps: r.gaps, ageDays: r.ageDays })) };
}

module.exports = { buildCoverage, summarize, GAP_DAYS, WINDOW_DAYS };
