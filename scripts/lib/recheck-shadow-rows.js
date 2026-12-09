'use strict';
/**
 * BRO-8803: is there enough recheck-level-shadow data to review the L2/L3 rules?
 * The nightly autonomous-acceptance-recheck.js writes `recheck-level-shadow` rows to
 * data/audit/autonomous-recheck-ledger.jsonl. A "night" is a distinct UTC date with at
 * least one valid row, dated by the run's start (runId). Invalid rows are counted and reported but never block:
 * the ledger is append-only, so one bad row must not fail the gate forever. A valid row carries event, runId, cardId, level and verdict.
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
    // The run's start date (from its runId) names the night: a long run that crosses UTC midnight
    // writes rows on two calendar dates but is still one night.
    const m = /^recheck-(\d{4}-\d{2}-\d{2})T/.exec(String(r.runId || ''));
    const night = m ? m[1] : (typeof r.ts === 'string' ? r.ts.slice(0, 10) : '');
    if (missing.length || !/^\d{4}-\d{2}-\d{2}$/.test(night)) { invalid++; continue; }
    nights.set(night, (nights.get(night) || 0) + 1);
  }
  const list = [...nights.keys()].sort();
  return { nights: list.length, rowsPerNight: Object.fromEntries(list.map((n) => [n, nights.get(n)])), invalid, minNights, ok: list.length >= minNights };
}

module.exports = { summarizeShadowRows, parseLines, REQUIRED, MIN_NIGHTS };
