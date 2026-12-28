/**
 * insight-gate-adapter.js — judgeWeek for the social channels email (BRO-9741).
 *
 * Uses scripts/lib/insight-gate.js (BRO-9736) when it is on main. Until then,
 * the same rule, so the two never disagree: this week is "up" or "down" only
 * outside the mean ± max(2·sd, 2·sqrt(mean)) of the earlier weeks (8 at most,
 * at least 4 needed), and counts under 20 are "too-few" (no %).
 *
 * judgeWeek(current, history oldest-first) → {verdict, pct, mean, low, high}
 */
let shared = null;
try {
  shared = require('./insight-gate');
} catch (e) {
  // Only "not there yet" falls back; a broken shared module must fail loudly.
  if (!(e && e.code === 'MODULE_NOT_FOUND' && String(e.message).startsWith("Cannot find module './insight-gate'"))) throw e;
}

function fallbackJudgeWeek(current, history, { weeks = 8, minWeeks = 4, minCount = 20 } = {}) {
  const h = (history || []).filter(Number.isFinite).slice(-weeks);
  if (h.length < minWeeks) return { verdict: 'too-few', pct: null, mean: null, low: null, high: null };
  const mean = h.reduce((s, x) => s + x, 0) / h.length;
  const sd = Math.sqrt(h.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, h.length - 1)); // sample sd
  const band = Math.max(2 * sd, 2 * Math.sqrt(mean));
  const low = Math.max(0, mean - band);
  const high = mean + band;
  const pct = mean > 0 ? Math.round(((current - mean) / mean) * 100) : null;
  if (Math.max(current, mean) < minCount) return { verdict: 'too-few', pct: null, mean, low, high };
  const verdict = current > high ? 'up' : current < low ? 'down' : 'normal';
  return { verdict, pct, mean, low, high };
}

const judgeWeek = shared && typeof shared.judgeWeek === 'function' ? shared.judgeWeek : fallbackJudgeWeek;

module.exports = { judgeWeek, fallbackJudgeWeek, usingShared: judgeWeek !== fallbackJudgeWeek };
