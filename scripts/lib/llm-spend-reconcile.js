/**
 * Monthly reconciliation of the LLM usage ledger against vendor receipts
 * (BRO-7521). Pure. The ledger estimates metered usage. Receipt gaps can
 * reflect missing calls, different billing periods or prepaid credit.
 *
 *   receipts: { "2026-10": { openai: {usd: 580, source: "invoice"}, ... } }
 */
'use strict';

const { summarize } = require('./llm-usage-summary');
const GAP_THRESHOLD = 0.2;

/** Same activity, pay-per-use estimates and unpriced counts as the daily digest. */
function ledgerTotalsForMonth(rows, month) {
  // The observation-only CLI must also complete on a mistyped month.
  if (typeof month !== 'string' || !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month)) return {};
  const start = new Date(`${month}-01T00:00:00Z`);
  const fromMs = start.getTime();
  const toMs = start.setUTCMonth(start.getUTCMonth() + 1);
  const { providers } = summarize(rows || [], { fromMs, toMs });
  return Object.fromEntries(Object.entries(providers).map(([provider, { usd, calls, unpricedCalls }]) =>
    [provider, { usd, calls, unpricedCalls }]));
}

/**
 * -> { month, lines, flagged, missingReceipts }. A provider is flagged when
 * |receipt - ledger| / receipt exceeds threshold.
 */
function reconcile({ rows, receipts, month, threshold = GAP_THRESHOLD }) {
  const ledger = ledgerTotalsForMonth(rows, month);
  const rec = (receipts && receipts[month]) || {};
  const lines = [];
  const flagged = [];
  const missingReceipts = [];
  const providers = new Set([...Object.keys(ledger), ...Object.keys(rec).filter((k) => !k.startsWith('_'))]);
  for (const p of [...providers].sort()) {
    const l = ledger[p] ? ledger[p].usd : 0;
    const r = rec[p] && Number.isFinite(rec[p].usd) ? rec[p].usd : null;
    const unpriced = ledger[p] && ledger[p].unpricedCalls ? `, ${ledger[p].unpricedCalls} unpriced calls` : '';
    if (r === null) {
      missingReceipts.push(p);
      lines.push(`${month} ${p}: ledger $${l.toFixed(2)}${unpriced}, no receipt recorded`);
      continue;
    }
    const gap = r > 0 ? (r - l) / r : (l > 0 ? 1 : 0);
    const pct = Math.round(gap * 100);
    const bad = Math.abs(gap) > threshold;
    if (bad) flagged.push(p);
    lines.push(`${month} ${p}: ledger $${l.toFixed(2)} vs receipt $${r.toFixed(2)} (${pct >= 0 ? `${pct}% unexplained` : `${-pct}% over-reported`}${unpriced})${bad ? ` GAP over ${Math.round(threshold * 100)}%` : ' ok'}`);
  }
  return { month, lines, flagged, missingReceipts };
}

/** Previous complete UTC month relative to `now`, "YYYY-MM". */
function previousMonth(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
}

module.exports = { ledgerTotalsForMonth, reconcile, previousMonth, GAP_THRESHOLD };
