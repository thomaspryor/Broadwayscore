/**
 * Monthly reconciliation of the LLM usage ledger against vendor receipts
 * (BRO-7521). Pure except readPrivateMeters. The ledger estimates metered usage. Receipt gaps can
 * reflect missing calls, different billing periods or prepaid credit.
 *
 *   receipts: { "2026-10": { openai: {usd: 580, source: "invoice"}, ... } }
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { summarize } = require('./llm-usage-summary');
const GAP_THRESHOLD = 0.2;
const VALID_MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/;

/** Same activity, pay-per-use estimates and unpriced counts as the daily digest. */
function ledgerTotalsForMonth(rows, month) {
  // The observation-only CLI must also complete on a mistyped month.
  if (typeof month !== 'string' || !VALID_MONTH.test(month)) return {};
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

/** Providers that had a receipt in some earlier month but have none for this one, whether or not the ledger saw any spend: a dead meter must not hide it. Pure. */
function receiptsOverdue(receipts, month) {
  const now = (receipts && receipts[month]) || {};
  const before = Object.entries(receipts || {}).filter(([m]) => /^\d{4}-\d\d$/.test(m) && m < month).flatMap(([, r]) => Object.keys(r || {}));
  return [...new Set(before)].filter((p) => !p.startsWith('_') && !(now[p] && Number.isFinite(now[p].usd))).sort();
}

/** Show Takes usage rows kept in the first private data checkout found. A run can cross into the next month, so read the folder before too. */
function readPrivateMeters(dataDirs, month) {
  if (!VALID_MONTH.test(month)) return [];
  const root = dataDirs.map((d) => path.join(d, 'analytics', 'show-takes')).find((d) => fs.existsSync(d));
  if (!root) return [];
  const out = [];
  for (const m of [previousMonth(new Date(`${month}-15T00:00:00Z`)), month]) {
    const dir = path.join(root, m);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'))) {
      for (const l of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) if (l.trim()) try { out.push(JSON.parse(l)); } catch { /* a cut-off last line */ }
    }
  }
  return out;
}

/** Previous complete UTC month relative to `now`, "YYYY-MM". */
function previousMonth(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
}

module.exports = { ledgerTotalsForMonth, reconcile, previousMonth, receiptsOverdue, readPrivateMeters, GAP_THRESHOLD };
