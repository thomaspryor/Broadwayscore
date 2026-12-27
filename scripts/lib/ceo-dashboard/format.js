'use strict';
// Numbers and small pieces of the dashboard's view (BRO-9749). The page and the emails draw these
// as they come, so a figure is worded once.
const n0 = (x) => Math.round(x).toLocaleString('en-US');
const n1 = (x) => (Math.round(x * 10) / 10).toLocaleString('en-US');
const usd = (x) => `${x < -0.5 ? '−' : ''}$${n0(Math.abs(x))}`;
const usd2 = (x) => `$${x.toFixed(2)}`;
const pc = (x, d = 1) => `${(x * 100).toFixed(d)}%`;
const FORMATS = { int: n0, dec: n1, usd, usd2, pct1: (x) => pc(x), pct0: (x) => pc(x, 0) };
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const times = (n, one, many = `${one}s`) => `${n0(n)} ${n === 1 ? one : many}`;
/** "up 41%", "down 3%", "unchanged". */
const change = (now, before) => { if (!before) return 'new'; const p = Math.round((now / before - 1) * 100); return p ? `${p > 0 ? 'up' : 'down'} ${Math.abs(p)}%` : 'unchanged'; };

/** Tones: good, bad, warn (worth a look), flat. */
const pill = (t, tone = 'flat') => ({ t, tone });
/** Last week against the lowest and highest of the 8 weeks before. `bad`: higher is worse. */
function weekPill(k, bad = false) {
  if (k.wk == null) return pill('Too new to judge');
  if (k.wk === 'normal') return pill('Normal week');
  const up = k.wk === 'above';
  return pill(up ? '▲ Above usual' : '▼ Below usual', up !== bad ? 'good' : 'bad');
}
/** The longer trend, from trend-judge.js. */
function trendPill(v, { bad = false, neutral = false } = {}) {
  if (!v) return pill('Too new to judge');
  if (v.word === 'Normal') return pill('No real change');
  const up = v.dir === 'up';
  return pill(`${up ? '▲' : '▼'} ${v.word}`, neutral ? 'warn' : up !== bad ? 'good' : 'bad');
}
/** A share of a total: says from what to what. */
function sharePill(v) {
  if (v && /6 months/.test(v.word) && v.longNow != null) { const d = v.longNow < 0.1 ? 1 : 0; return pill(`${v.dir === 'up' ? '▲' : '▼'} 6 months: ${pc(v.longBefore, d)} to ${pc(v.longNow, d)}`, 'warn'); }
  return trendPill(v, { neutral: true });
}
/** A funnel step's rate: 3 standard errors is real, 2 is probable. */
function stepPill(s) {
  const z = Math.abs(s.z); const up = s.now > s.before;
  if (z >= 3) return pill(up ? '▲ Really up' : '▼ Really down', up ? 'good' : 'bad');
  if (z >= 2) return pill(up ? '▲ Probably up' : '▼ Probably down', 'warn');
  return pill('Within normal noise');
}

module.exports = { n0, n1, usd, usd2, pc, FORMATS, cap, times, change, pill, weekPill, trendPill, sharePill, stepPill };
