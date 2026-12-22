// Which numbers in the Monday email earn a colour or a line in "Worth acting on" (BRO-9736).
// Tom's rule (Dec 22): an insight needs a fair comparison, has to be bigger than normal
// week-to-week noise, and should lead to a decision. Anything else is shown grey or left out.
'use strict';

const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const sd = (a) => { const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, a.length - 1)); };

/**
 * Judge this week against the previous complete weeks (oldest first, current excluded).
 * The "normal range" is the mean plus or minus 2 standard deviations of those weeks, and
 * never narrower than plus or minus 2 x sqrt(mean): small counts swing by chance alone.
 * Returns verdict 'up' | 'down' | 'normal' | 'too-few' (too-few: show the count, no %).
 * COUNTS ONLY (visits, sales, sign-ups): the sqrt floor is wrong for rates or scores.
 */
function judgeWeek(current, history, { weeks = 8, minWeeks = 4, minCount = 20 } = {}) {
  const h = (history || []).filter((x) => Number.isFinite(x)).slice(-weeks);
  if (!Number.isFinite(current) || h.length < minWeeks) return { verdict: 'too-few', reason: 'not enough past weeks to know what is normal' };
  const m = mean(h);
  if (m < minCount || current < 0) return { verdict: 'too-few', pct: null, mean: m, reason: `normally fewer than ${minCount} a week, too small to call a change` };
  const spread = Math.max(2 * sd(h), 2 * Math.sqrt(m));
  const pct = m ? Math.round(((current - m) / m) * 100) : null;
  const verdict = current > m + spread ? 'up' : current < m - spread ? 'down' : 'normal';
  return { verdict, pct, mean: m, low: Math.max(0, m - spread), high: m + spread };
}

/**
 * Ratio version for "is it us or the market": our series divided by a demand series, judged
 * against the same ratio in the reference weeks. Both arrays oldest first, same weeks; the
 * last entry is the current week (never part of the reference). `ours` must be counts.
 */
function judgeAgainstDemand(ours, demand, { refWeeks, minCount = 20, minSwing = 0.05 } = {}) {
  const r = ours.map((x, i) => (demand[i] ? x / demand[i] : NaN));
  const last = r.length - 1, cur = r[last], curCount = ours[last];
  const [a, b] = refWeeks ? [Math.max(0, refWeeks[0]), Math.min(last, refWeeks[1])] : [0, last];
  const ref = r.slice(a, b).filter(Number.isFinite);
  if (ref.length < 4 || !Number.isFinite(cur) || !(curCount >= minCount)) return { verdict: 'too-few', pct: null, reason: 'not enough weeks or too few clicks to compare' };
  const m = mean(ref);
  if (!(m > 0)) return { verdict: 'too-few', pct: null, reason: 'no reference level' };
  // Spread never narrower than chance on the count itself, or minSwing of the level.
  const spread = Math.max(2 * sd(ref), (2 / Math.sqrt(curCount)) * m, minSwing * m);
  const pct = Math.round(((cur - m) / m) * 100);
  return { verdict: cur < m - spread ? 'down' : cur > m + spread ? 'up' : 'normal', pct, normalSwing: Math.round((spread / 2 / m) * 100) };
}

/**
 * Show-level DROPS that are normal and never an action: the show closed, is still in
 * previews, or opened in the last `settleWeeks` weeks (opening spike then falloff). Use it
 * only to suppress drops; a rise for such a show is judged normally.
 */
function isExpectedShowDrop(show, weekEnd, { settleWeeks = 8 } = {}) {
  if (!show) return false;
  if (show.closingDate && show.closingDate <= weekEnd) return true;
  if (show.status === 'closed') return true;
  if (show.openingDate) {
    if (show.openingDate > weekEnd) return true; // previews
    const days = (Date.parse(`${weekEnd}T00:00:00Z`) - Date.parse(`${show.openingDate}T00:00:00Z`)) / 864e5;
    if (days >= 0 && days <= settleWeeks * 7) return true;
  }
  return false;
}

/**
 * A candidate line for "Worth acting on" stays only if it names its comparison, its change
 * is beyond normal ('up' or 'down', never 'normal' or 'too-few'), and it says what to do.
 */
function keepInsight(c) {
  const why = [];
  if (!c || !c.comparison) why.push('no fair comparison named');
  if (!c || !['up', 'down'].includes(c.verdict)) why.push('within normal weekly swings');
  if (!c || !c.action) why.push('no decision it leads to');
  return { keep: why.length === 0, why };
}

module.exports = { judgeWeek, judgeAgainstDemand, isExpectedShowDrop, keepInsight };
