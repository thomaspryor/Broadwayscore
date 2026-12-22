#!/usr/bin/env node
/**
 * gsc-search-context.js — Search Console in context (BRO-9736). Prints, as text:
 *   - the last date Search Console has data for (final and fresh), so a short week is visible
 *   - weekly clicks, impressions, click rate and average position (Monday weeks, ~16 months),
 *     each recent week next to the same week last year
 *   - the last 7 final days vs the 28 before: biggest query and page movers, branded vs
 *     not, device split
 *   - our own click rate by Google position and page kind (last 28 days, non-brand), and
 *     which pages get fewer clicks than that norm by more than chance
 * Needs GOOGLE_INDEXING_KEY (CI secret): run from a cloud session with
 *   node scripts/cloud-run-script.js scripts/gsc-search-context.js [--weeks=12]
 *   --pages=/a,/b  only: the searches and result types behind those pages (last 28 days)
 * Read only.
 */
'use strict';
require('./lib/cli-help').exitOnHelp(module);
const { getAccessToken, loadServiceAccount, SCOPE_WEBMASTERS, SITE_URL_GSC } = require('./submit-google-indexing');
const { addDays, weekly, sameWeekLastYear, movers, brandSplit, ctrByPosition, clickShortfall, isZeroClickSuspect } = require('./lib/gsc-context');

const URL = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(SITE_URL_GSC)}/searchAnalytics/query`;
const pct = (a, b) => (b ? `${a >= b ? '+' : ''}${Math.round(((a - b) / b) * 100)}%` : 'n/a');

async function main() {
  const pagesArg = (process.argv.find((a) => a.startsWith('--pages=')) || '').slice(8).split(',').filter(Boolean);
  const weeksArg = Number((process.argv.find((a) => a.startsWith('--weeks=')) || '').split('=')[1]) || 12;
  const token = await getAccessToken(loadServiceAccount(), SCOPE_WEBMASTERS);
  const q = async (body) => {
    const res = await fetch(URL, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(90000) });
    if (!res.ok) throw new Error(`Search Console ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()).rows || [];
  };
  const today = new Date().toISOString().slice(0, 10);
  if (pagesArg.length) {
    // --pages=/a,/b: which searches each page shows for, and in what kind of result, last 28 days.
    const end = addDays(today, -3), start = addDays(end, -27);
    for (const path of pagesArg) {
      const filters = [{ dimensionFilterGroups: [{ filters: [{ dimension: 'page', operator: 'equals', expression: `https://broadwayscorecard.com${path}` }] }] }][0];
      const rows = await q({ startDate: start, endDate: end, dimensions: ['query'], rowLimit: 25, ...filters });
      const app = await q({ startDate: start, endDate: end, dimensions: ['searchAppearance'], ...filters }).catch(() => []);
      const dev = await q({ startDate: start, endDate: end, dimensions: ['device'], ...filters });
      console.log(`\n${path} ${start}..${end}`);
      console.log('  by device: ' + dev.map((r) => `${r.keys[0]} ${r.clicks}/${r.impressions} pos ${r.position.toFixed(1)}`).join('; '));
      console.log('  result types: ' + (app.map((r) => `${r.keys[0]} ${r.clicks}/${r.impressions}`).join('; ') || 'plain only'));
      rows.forEach((r) => console.log(`  "${r.keys[0]}"  clicks ${r.clicks}  impr ${r.impressions}  pos ${r.position.toFixed(1)}`));
    }
    return;
  }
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
    const [cur, base] = [await q({ startDate: cStart, endDate: cEnd, dimensions: [dim], rowLimit: 25000 }), await q({ startDate: bStart, endDate: bEnd, dimensions: [dim], rowLimit: 25000 })];
    if (cur.length === 25000 || base.length === 25000) console.log(`  (${dim} rows hit the 25,000 cap: the long tail is cut)`);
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

  // Click rate in context: normal rate by position for our own pages, and pages under it.
  const ctrStart = addDays(lastFinal, -27);
  // Search Console returns at most 25,000 rows a call, most-clicked first: page through them, or
  // the zero-click tail (the very rows that show under-clicking) would silently drop out.
  const qp = [];
  for (let startRow = 0; startRow < 250000; startRow += 25000) {
    const part = await q({ startDate: ctrStart, endDate: lastFinal, dimensions: ['query', 'page'], rowLimit: 25000, startRow });
    qp.push(...part);
    if (part.length < 25000) break;
  }
  const curve = ctrByPosition(qp);
  const order = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11-15', '16-20', '21+'];
  console.log(`\nClick rate by Google position, ${ctrStart}..${lastFinal}, non-brand (${qp.length} query+page rows; anonymised queries not included):`);
  for (const kind of ['all', 'list', 'show', 'other']) {
    if (!curve[kind]) continue;
    console.log(`  ${kind.padEnd(5)} ` + order.filter((b) => curve[kind][b]).map((b) => `${b}:${(curve[kind][b].ctr * 100).toFixed(1)}%/${curve[kind][b].impressions}`).join('  '));
  }
  const suspect = qp.filter(isZeroClickSuspect).sort((a, b) => b.impressions - a.impressions);
  const allImpr = qp.reduce((t, r) => t + r.impressions, 0), susImpr = suspect.reduce((t, r) => t + r.impressions, 0);
  console.log(`\nZero-click searches set aside (1,000+ showings on page one, no clicks): ${suspect.length}, ${susImpr} of ${allImpr} showings (${allImpr ? Math.round((susImpr / allImpr) * 100) : 0}%)`);
  suspect.slice(0, 10).forEach((r) => console.log(`  "${r.keys[0]}" -> ${r.keys[1].replace(/^https:\/\/(www\.)?broadwayscorecard\.com/, '')}  impr ${r.impressions}  pos ${r.position.toFixed(1)}`));
  const sf = clickShortfall(qp, curve);
  const strip = (u) => u.replace(/^https:\/\/(www\.)?broadwayscorecard\.com/, '');
  console.log('\nPages under the norm for their positions by more than chance:');
  if (!sf.under.length) console.log('  none');
  sf.under.forEach((x) => console.log(`  ${strip(x.page)} (${x.kind})  clicks ${x.clicks} vs ${x.expected} expected  impr ${x.impressions}  pos ${x.position}`));
  console.log('Top pages by impressions, clicks vs expected:');
  [...sf.all].sort((a, b) => b.impressions - a.impressions).slice(0, 20).forEach((x) => console.log(`  ${strip(x.page)} (${x.kind})  clicks ${x.clicks} vs ${x.expected}  ratio ${x.ratio}  impr ${x.impressions}  pos ${x.position}${x.beyondChance ? '  UNDER' : ''}`));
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
