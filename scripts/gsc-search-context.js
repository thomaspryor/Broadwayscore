#!/usr/bin/env node
/**
 * gsc-search-context.js — Search Console in context (BRO-9736). Prints, as text:
 *   - the last date Search Console has data for (final and fresh), so a short week is visible
 *   - weekly clicks, impressions, click rate and average position (Monday weeks, ~16 months),
 *     each recent week next to the same week last year
 *   - the last 7 final days vs the 28 before: biggest query and page movers, branded vs
 *     not, device split
 * Needs GOOGLE_INDEXING_KEY (CI secret): run from a cloud session with
 *   node scripts/cloud-run-script.js scripts/gsc-search-context.js [--weeks=12]
 * Read only.
 */
'use strict';
require('./lib/cli-help').exitOnHelp(module);
const { getAccessToken, loadServiceAccount, SCOPE_WEBMASTERS, SITE_URL_GSC } = require('./submit-google-indexing');
const { addDays, weekly, sameWeekLastYear, movers, brandSplit } = require('./lib/gsc-context');

const URL = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(SITE_URL_GSC)}/searchAnalytics/query`;
const pct = (a, b) => (b ? `${a >= b ? '+' : ''}${Math.round(((a - b) / b) * 100)}%` : 'n/a');

async function main() {
  const weeksArg = Number((process.argv.find((a) => a.startsWith('--weeks=')) || '').split('=')[1]) || 12;
  const token = await getAccessToken(loadServiceAccount(), SCOPE_WEBMASTERS);
  const q = async (body) => {
    const res = await fetch(URL, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(90000) });
    if (!res.ok) throw new Error(`Search Console ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()).rows || [];
  };
  const today = new Date().toISOString().slice(0, 10);
  const start = addDays(today, -460);
  const daily = (await q({ startDate: start, endDate: today, dimensions: ['date'], rowLimit: 1000 })).map((r) => ({ date: r.keys[0], clicks: r.clicks, impressions: r.impressions, position: r.position }));
  const fresh = (await q({ startDate: addDays(today, -10), endDate: today, dimensions: ['date'], dataState: 'all', rowLimit: 50 })).map((r) => ({ date: r.keys[0], clicks: r.clicks, impressions: r.impressions }));
  const lastFinal = daily.length ? daily[daily.length - 1].date : null;
  if (!lastFinal) throw new Error('Search Console returned no daily rows (is the service account still a user on the property?)');
  console.log(`Last final day: ${lastFinal}. Fresh (not final) days: ${fresh.filter((r) => r.date > lastFinal).map((r) => `${r.date} ${r.clicks} clicks/${r.impressions} impr`).join(', ') || 'none'}`);

  console.log('\nDaily, last 21 final days (date clicks impressions ctr position):');
  for (const r of daily.slice(-21)) console.log(`  ${r.date}  ${r.clicks}  ${r.impressions}  ${r.impressions ? ((r.clicks / r.impressions) * 100).toFixed(2) : '0.00'}%  ${r.position.toFixed(1)}`);

  const weeks = weekly(daily).filter((w) => w.days === 7);
  console.log(`\nWeekly (Mon weeks, complete only), last ${weeksArg}, vs same week last year:`);
  for (const w of weeks.slice(-weeksArg)) {
    const ly = sameWeekLastYear(weeks, w.week);
    console.log(`  ${w.week}  clicks ${w.clicks} (LY ${ly ? ly.clicks : '-'} ${ly ? pct(w.clicks, ly.clicks) : ''})  impr ${w.impressions} (LY ${ly ? ly.impressions : '-'} ${ly ? pct(w.impressions, ly.impressions) : ''})  ctr ${(w.ctr * 100).toFixed(2)}% (LY ${ly ? (ly.ctr * 100).toFixed(2) + '%' : '-'})  pos ${w.position.toFixed(1)} (LY ${ly ? ly.position.toFixed(1) : '-'})`);
  }
  console.log('\nAll complete weeks, clicks only:');
  console.log('  ' + weeks.map((w) => `${w.week}:${w.clicks}`).join(' '));

  // Last 7 final days vs the 28 before.
  const cEnd = lastFinal, cStart = addDays(cEnd, -6), bEnd = addDays(cStart, -1), bStart = addDays(bEnd, -27);
  console.log(`\nWindow ${cStart}..${cEnd} vs ${bStart}..${bEnd} (weekly average)`);
  for (const dim of ['query', 'page']) {
    const [cur, base] = [await q({ startDate: cStart, endDate: cEnd, dimensions: [dim], rowLimit: 5000 }), await q({ startDate: bStart, endDate: bEnd, dimensions: [dim], rowLimit: 5000 })];
    const m = movers(cur, base, { top: 15 });
    const fmt = (x) => `  ${x.key.replace(/^https:\/\/(www\.)?broadwayscorecard\.com/, '')}  ${x.clicks} vs ${x.baseClicks} (${x.diff >= 0 ? '+' : ''}${x.diff})  impr ${x.impressions} vs ${x.baseImpressions}  pos ${x.position || '-'} vs ${x.basePosition || '-'}`;
    console.log(`\n${dim}: biggest losers`); m.losers.forEach((x) => console.log(fmt(x)));
    console.log(`${dim}: biggest gainers`); m.gainers.forEach((x) => console.log(fmt(x)));
    if (dim === 'query') {
      const [sc, sb] = [brandSplit(cur), brandSplit(base)];
      const tot = (s) => s.brand.clicks + s.other.clicks;
      console.log(`query rows: ${cur.length} now / ${base.length} base. Branded clicks ${sc.brand.clicks} vs ${(sb.brand.clicks / 4).toFixed(0)}; other ${sc.other.clicks} vs ${(sb.other.clicks / 4).toFixed(0)} (anonymised queries are not in these rows: ${tot(sc)} of the window's clicks are named)`);
    }
  }
  for (const dim of ['device', 'country']) {
    const [cur, base] = [await q({ startDate: cStart, endDate: cEnd, dimensions: [dim], rowLimit: 10 }), await q({ startDate: bStart, endDate: bEnd, dimensions: [dim], rowLimit: 10 })];
    const b = new Map(base.map((r) => [r.keys[0], r]));
    console.log(`\n${dim}:`); cur.forEach((r) => { const y = b.get(r.keys[0]); console.log(`  ${r.keys[0]}  clicks ${r.clicks} vs ${y ? (y.clicks / 4).toFixed(0) : '-'}  impr ${r.impressions} vs ${y ? (y.impressions / 4).toFixed(0) : '-'}  pos ${r.position.toFixed(1)} vs ${y ? y.position.toFixed(1) : '-'}`); });
  }
  // Search appearance (rich results etc.) can move click rates without any ranking change.
  try {
    const [cur, base] = [await q({ startDate: cStart, endDate: cEnd, dimensions: ['searchAppearance'] }), await q({ startDate: bStart, endDate: bEnd, dimensions: ['searchAppearance'] })];
    const b = new Map(base.map((r) => [r.keys[0], r]));
    console.log('\nsearch appearance:'); cur.forEach((r) => { const y = b.get(r.keys[0]); console.log(`  ${r.keys[0]}  clicks ${r.clicks} vs ${y ? (y.clicks / 4).toFixed(0) : '-'}  impr ${r.impressions} vs ${y ? (y.impressions / 4).toFixed(0) : '-'}`); });
  } catch (e) { console.log(`search appearance: ${e.message}`); }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
