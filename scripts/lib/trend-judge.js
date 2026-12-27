'use strict';
/**
 * trend-judge.js (BRO-9736): is a change in the Monday email real, or normal wobble?
 *
 * Two questions for every weekly series (oldest first, last = the week just ended):
 *   now  : the last 4 weeks against the 8 before them
 *   long : the last 8 weeks against the 18 before them (about 6 months in all)
 * A change counts as real when it is at least 3 times the size normal week-to-week movement
 * would produce (never less than chance on the count itself allows) AND big enough to matter
 * (10% of the old level). 3 rather than 2 because about 30 series are checked every week; 4 for
 * a level over the last 4 weeks, where 8 earlier weeks are too few to pin the noise down.
 */
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const sd = (a) => { const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, a.length - 1)); };
/**
 * Normal week-to-week movement. Over the long window it comes from the steps between neighbouring
 * weeks: a plain SD of 18 weeks would count a climb that began inside them as noise and hide it.
 * Levels only: shares drift both ways (Google 35%, 51%, 35%), and there the wider SD is right.
 */
const wobble = (a) => (a.length < 12 ? sd(a) : Math.min(sd(a), Math.sqrt(a.slice(1).reduce((t, x, i) => t + (x - a[i]) ** 2, 0) / (a.length - 1) / 2)));
const sum = (a) => a.reduce((s, x) => s + x, 0);
const NOW = [4, 8]; const LONG = [8, 18];
const CUT = 3; const MIN_REL = 0.1; const MIN_COUNT = 50;

function parts(series, [a, b]) {
  if (series.length < a + b) return null;
  return { r: series.slice(-a), p: series.slice(-a - b, -a) };
}

/** One odd week is not a trend: without the most extreme one, the rest must still have moved. */
function holds(weeks, before, dir, least) {
  const rest = [...weeks].sort((a, b) => (dir === 'up' ? a - b : b - a)).slice(0, -1);
  if (!before) return rest.filter((x) => x > 0).length >= 2; // from nothing: at least 3 weeks with traffic
  return dir === 'up' ? mean(rest) >= before + least : mean(rest) <= before - least;
}

/** A share of a total (0-1), from weekly counts and weekly totals. */
function judgeShare(counts, totals, win) {
  const c = parts(counts, win); const t = parts(totals, win);
  // A week with nothing recorded at all is an outage: leave it out rather than lose the row.
  if (!c || !t || !sum(t.r) || t.p.filter(Boolean).length < Math.ceil(win[1] * 0.6)) return null;
  const now = sum(c.r) / sum(t.r); const before = sum(c.p) / sum(t.p);
  const weekly = c.p.map((x, i) => (t.p[i] ? x / t.p[i] : null)).filter((x) => x != null);
  const p0 = before || sum(c.r) / (sum(t.r) + sum(t.p)); // from zero: chance as if the two periods were the same
  const chance = Math.sqrt(p0 * (1 - p0) * (1 / sum(t.r) + 1 / sum(t.p)));
  const noise = Math.max(sd(weekly) * Math.sqrt(1 / win[0] + 1 / win[1]), 1.5 * chance);
  const rel = Math.abs(now - before) / Math.max(1e-9, Math.min(before, 1 - before));
  const enough = Math.max(sum(c.r), before * sum(t.r)) >= MIN_COUNT;
  const real = enough && noise > 0 && Math.abs(now - before) >= CUT * noise && rel >= MIN_REL;
  const dir = now > before ? 'up' : 'down'; const least = MIN_REL * Math.min(before, 1 - before);
  return { now, before, real: real && holds(c.r.map((x, i) => (t.r[i] ? x / t.r[i] : null)).filter((x) => x != null), before, dir, least) ? dir : null, least };
}

/**
 * A weekly level: a count (visitors, sales), or with {rate:true} any other number. `basis` is the
 * weekly count behind a rate (sales behind commission): a handful of them proves nothing.
 */
function judgeLevel(series, win, { rate = false, basis = null } = {}) {
  const s = parts(series, win);
  if (!s) return null;
  // In a series that normally has 50+ a week, one zero (or a rate with nothing under it) is an outage,
  // not a low week. Two or more recent zeros are news, so they stay in and the row reads as falling.
  const mid = [...s.r, ...s.p].filter(Number.isFinite).sort((a, b) => a - b); const usual = mid[Math.floor(mid.length / 2)] || 0;
  const seen = (a) => a.filter((x) => (rate ? Number.isFinite(x) : x > 0 || usual < 50));
  if (rate || s.r.filter((x) => !(x > 0)).length < 2) s.r = seen(s.r);
  s.p = seen(s.p);
  if (s.r.length < win[0] - 1 || s.p.length < Math.ceil(win[1] * 0.6)) return null;
  const now = mean(s.r); const before = mean(s.p);
  const floor = rate ? 0 : Math.sqrt(Math.max(before, 1));
  const noise = Math.max(wobble(s.p), floor) * Math.sqrt(1 / win[0] + 1 / win[1]);
  const enough = basis ? Math.max(sum(basis.slice(-win[0])), mean(basis.slice(-win[0] - win[1], -win[0])) * win[0]) >= MIN_COUNT : rate || Math.max(sum(s.r), before * win[0]) >= MIN_COUNT;
  const real = enough && (noise > 0 || (before === 0 && now > 0)) && Math.abs(now - before) >= (win[1] <= 8 ? 4 : CUT) * noise && (before === 0 || Math.abs(now / before - 1) >= MIN_REL);
  const dir = now > before ? 'up' : 'down'; const least = MIN_REL * before;
  return { now, before, real: real && holds(s.r, before, dir, least) ? dir : null, least };
}

/** Both questions at once, with the words the email uses. */
function verdict(judge) {
  const now = judge(NOW); let long = judge(LONG);
  if (!now) return null;
  // The row prints the last 4 weeks as "now": a spike that has already gone is not "up over 6 months".
  if (long && long.real && (long.real === 'up' ? now.now < long.before + long.least : now.now > long.before - long.least)) long = { ...long, real: null };
  const word = now.real === 'up' ? 'Rising now' : now.real === 'down' ? 'Falling now'
    : long && long.real === 'up' ? 'Up over 6 months' : long && long.real === 'down' ? 'Down over 6 months' : 'Normal';
  return { now: now.now, before: now.before, recent: now.real, long: long ? long.real : null, longBefore: long ? long.before : null, longNow: long ? long.now : null, dir: now.real || (long && long.real) || null, word };
}
const shareVerdict = (counts, totals) => verdict((w) => judgeShare(counts, totals, w));
const levelVerdict = (series, opts) => verdict((w) => judgeLevel(series, w, opts));

/**
 * Why a visits share moved `dir`, from {now, before, people, topGain, topNow, topDrop, topBefore,
 * pages:[[path, now, before]]} (topGain/topDrop: the biggest change in any ONE person's visits),
 * where every `before` is scaled to the same 28 days. Never guesses: returns the
 * measured driver, and 'total' when the count did not move with the share (the other rows did).
 */
function driver(d, dir) {
  if (!d) return null;
  const gain = d.now - d.before;
  if ((dir === 'up' && gain <= 0) || (dir === 'down' && gain >= 0)) return { kind: 'total' };
  if (gain < 0 && d.topDrop >= -0.4 * gain && d.topDrop >= 0.2 * d.before) return { kind: 'one-person', past: true, visits: d.topBefore, of: d.before, still: Math.max(0, Math.round(d.topBefore - d.topDrop)) };
  if (gain > 0 && d.topGain >= 0.4 * gain && d.topGain >= 0.2 * d.now) return { kind: 'one-person', visits: d.topNow, of: d.now };
  const movers = (d.pages || []).map(([p, n, b]) => [p, n - b]).filter((x) => (gain > 0 ? x[1] > 0 : x[1] < 0)).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
  const lead = []; let got = 0;
  for (const m of movers) { if (lead.length === 3 || Math.abs(m[1]) < 0.1 * Math.abs(gain)) break; lead.push(m[0]); got += m[1]; }
  if (lead.length && Math.abs(got) >= 0.3 * Math.abs(gain)) return { kind: 'pages', pages: lead };
  return { kind: 'spread' };
}

module.exports = { judgeShare, judgeLevel, shareVerdict, levelVerdict, driver, NOW, LONG };
