'use strict';
/**
 * BRO-8803: is there enough recheck-level-shadow data to review the L2/L3 rules?
 * The nightly autonomous-acceptance-recheck.js writes `recheck-level-shadow` rows to
 * data/audit/autonomous-recheck-ledger.jsonl. A "night" is a distinct UTC date with at
 * least one valid row. A valid row carries event, runId, cardId, level and verdict.
 */
const REQUIRED = ['event', 'runId', 'cardId', 'level', 'verdict'];
const MIN_NIGHTS = 7;

function parseLines(text) {
  const rows = [];
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* a torn line is not a shadow row */ }
  }
  return rows;
}

function summarizeShadowRows(rows, { minNights = MIN_NIGHTS } = {}) {
  const nights = new Map();
  let invalid = 0;
  for (const r of rows) {
    if (!r || r.event !== 'recheck-level-shadow') continue;
    const missing = REQUIRED.filter((k) => !r[k]);
    const night = typeof r.ts === 'string' ? r.ts.slice(0, 10) : '';
    if (missing.length || !/^\d{4}-\d{2}-\d{2}$/.test(night)) { invalid++; continue; }
    nights.set(night, (nights.get(night) || 0) + 1);
  }
  const list = [...nights.keys()].sort();
  return { nights: list.length, rowsPerNight: Object.fromEntries(list.map((n) => [n, nights.get(n)])), invalid, minNights, ok: list.length >= minNights && invalid === 0 };
}

module.exports = { summarizeShadowRows, parseLines, REQUIRED, MIN_NIGHTS };
