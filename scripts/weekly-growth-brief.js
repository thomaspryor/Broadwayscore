#!/usr/bin/env node
/**
 * weekly-growth-brief.js (BRO-8688): one explained weekly email that sits beside
 * the traffic and affiliate owner reports (the owner decides if it replaces them). Last full Mon-Sun week vs the mean
 * of the four weeks before it; biggest movements, possible causes, up to 3 charts.
 *
 * Usage:
 *   node scripts/weekly-growth-brief.js --dry-run            # prints body + chart paths, sends nothing (default)
 *   node scripts/weekly-growth-brief.js --send [--to=a@b.c] [--force-resend]
 * Flags: --now=YYYY-MM-DD (pretend today), --out=DIR, --shows=PATH,
 *   --accounts=PATH --social=PATH (sections carried over from the old traffic
 *   email), --competitors=PATH (competitor-watch report.json, BRO-9031).
 *
 * Sources: PostHog sessions (core; no PostHog, no brief), affiliate stats,
 * Search Console (needs GOOGLE_INDEXING_KEY). A source that fails is named in
 * the email, never papered over. --send exits 1 without sending when PostHog
 * failed or both affiliate and Search Console failed. Never a broadcast.
 */
const fs = require('fs');
const path = require('path');
require('./lib/cli-help').exitOnHelp(module);
require('./lib/load-env').loadEnv();

const G = require('./lib/growth-brief');
const { recentCommits } = require('./lib/growth-brief-commits');
const { fetchPostHog } = require('./analyze-traffic-sources');
const { pageName, sourceName, isOwnTooling, isDirect, loadShows } = require('./lib/traffic-report-human');
const { getAffiliateStats } = require('./lib/affiliate-stats');
const T = require('./lib/traffic-report-email');
const { sendOwnerEmail, findEarlierSend, getEmailStatus } = require('./lib/owner-email-send');

const args = Object.fromEntries(process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => { const [k, v] = a.slice(2).split('='); return [k, v ?? true]; }));

// Units never compete on raw size (impressions dwarf visits): money first, then visits, clicks, impressions.
const UNIT_ORDER = (m) => ({ usd: 0, clicks: 2, impressions: 3 }[m.unit] ?? 1);

async function gatherPostHog(win, shows) {
  const range = { startDate: win.baselineStart, endDate: win.end };
  let ph;
  try { ph = await fetchPostHog(range, { only: ['channelType', 'landing', 'referringDomain'] }); }
  catch (e) { return { status: { ok: false, reason: `PostHog error: ${e.message.split('\n')[0].slice(0, 100)}` } }; }
  if (ph.skipped) return { status: { ok: false, reason: ph.skipped } };
  if (ph.errors && ph.errors.channelType) return { status: { ok: false, reason: `PostHog visits query failed: ${ph.errors.channelType.slice(0, 100)}` } };
  const rows = (k) => (ph[k] || []).map((r) => ({ date: r.date, key: r.key, sessions: r.sessions }));
  const channel = G.weeklyByKey(rows('channelType'));
  const totalsByWeek = {};
  for (const byWeek of Object.values(channel)) for (const [w, v] of Object.entries(byWeek)) totalsByWeek[w] = (totalsByWeek[w] || 0) + v;
  const weeklyTotals = win.weeks.map((w) => ({ week: w, value: totalsByWeek[w] || 0 }));
  const cur = totalsByWeek[win.current] || 0;
  const base = win.weeks.slice(0, 4).reduce((t, w) => t + (totalsByWeek[w] || 0), 0) / 4;
  const items = [
    ...G.itemsFromSeries(channel, win, { section: 'channel', label: (k) => `Channel: ${k}` }),
    ...(ph.errors && ph.errors.landing ? [] : G.itemsFromSeries(G.weeklyByKey(rows('landing')), win, { section: 'page', label: (k) => `Page: ${pageName(k, shows)}`, include: (k) => k !== '(none)' })),
    ...(ph.errors && ph.errors.referringDomain ? [] : G.itemsFromSeries(G.weeklyByKey(rows('referringDomain')), win, { section: 'referrer', label: (k) => `Referrer: ${sourceName(k)}`, include: (k) => !isOwnTooling(k) && !isDirect(k) })),
  ];
  if (!cur && !base) return { status: { ok: false, reason: 'PostHog returned no visits for the last five weeks' } };
  const partialErr = Object.entries(ph.errors || {}).map(([k, v]) => `${k}: ${String(v).slice(0, 60)}`);
  return {
    items, weeklyTotals,
    totals: { sessions: cur, sessionsPct: base ? Math.round(((cur - base) / base) * 100) : null },
    status: { ok: true, windowLabel: `${win.start} to ${win.end} (UTC weeks)`, ...(partialErr.length ? { reason: `some PostHog lists failed (${partialErr.join('; ')})` } : {}) },
    partialErr,
  };
}

async function gatherAffiliate(win) {
  try {
    // One Monday-to-Sunday Pacific week: now = the Monday after the window, 7:30am Pacific.
    const stats = await getAffiliateStats({ days: 7, includeWoW: true, completeDays: true, retry: true, now: new Date(`${G.addDays(win.end, 1)}T15:30:00Z`) });
    const f = stats.funnel || {};
    const hasBaseline = Boolean(stats.context && stats.context.baseline && stats.context.baseline.baselinePerDay);
    const base = hasBaseline ? stats.context.baseline.baselinePerDay.payout * 7 : null;
    // A provider error makes commission a partial sum that reads as a real drop: treat it as missing.
    const bad = (stats.errors || []).filter((e) => /impact|partnerize/.test(String(e.provider || e)));
    if (f.commission == null || base == null || bad.length || (stats.context && stats.context.partial)) {
      return { status: { ok: false, reason: `affiliate data incomplete (${bad.map((e) => `${e.provider}: ${String(e.message || e).slice(0, 40)}`).join('; ') || (base == null ? 'no 4-week baseline' : 'partial data')})` } };
    }
    const w = stats.window || {};
    return {
      items: [{ section: 'affiliate', unit: 'usd', key: 'commission', label: 'Affiliate commission', current: f.commission, baseline: base }],
      clicks: f.ticketClicks,
      status: { ok: true, windowLabel: `${w.startDate} to ${w.endDate} (Pacific days)` },
    };
  } catch (e) { return { status: { ok: false, reason: `affiliate error: ${e.message.split('\n')[0].slice(0, 100)}` } }; }
}

async function gatherGsc(win, today) {
  if (!process.env.GOOGLE_INDEXING_KEY) return { status: { ok: false, reason: 'Search Console key not available in this run' } };
  try {
    const sub = require('./submit-google-indexing');
    const token = await sub.getAccessToken(sub.loadServiceAccount(), sub.SCOPE_WEBMASTERS);
    // Search Console trails by ~3 days: use the 7 days ending 3 days before today vs the 28 days before that.
    const end = G.addDays(today, -3);
    const start = G.addDays(end, -6);
    const baseEnd = G.addDays(start, -1);
    const baseStart = G.addDays(baseEnd, -27);
    const url = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(sub.SITE_URL_GSC)}/searchAnalytics/query`;
    const q = async (startDate, endDate) => {
      const res = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ startDate, endDate, dimensions: ['page'], rowLimit: 5000 }), signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error(`GSC ${res.status}`);
      return (await res.json()).rows || [];
    };
    const [cur, base] = [await q(start, end), await q(baseStart, baseEnd)];
    // Site-wide totals (no dimension) for the demand-vs-ranking diagnosis; failure here must not sink the page items.
    const qt = async (startDate, endDate) => {
      const res = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ startDate, endDate }), signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error(`GSC ${res.status}`);
      return ((await res.json()).rows || [])[0] || null;
    };
    let totals = null;
    try {
      const [tc, tb] = [await qt(start, end), await qt(baseStart, baseEnd)];
      if (tc && tb) totals = { window: `${start} to ${end}`, current: { clicks: tc.clicks, impressions: tc.impressions, position: tc.position }, baseline: { clicks: tb.clicks / 4, impressions: tb.impressions / 4, position: tb.position } };
    } catch { totals = null; }
    const totalsNote = totals ? '' : '; site-wide search totals were unavailable, so the search diagnosis is left out';
    if (!cur.length && !base.length) return { status: { ok: false, reason: 'Search Console returned no rows' } };
    const pathOf = (u) => { try { return new URL(u).pathname; } catch { return u; } };
    const items = G.gscItems(cur, base, { pathOf }).map((m) => ({ ...m, label: m.label.replace(/, (\/\S*)$/, (_, p) => `, ${pageName(p, gatherGsc.shows || new Map())}`) }));
    return { items, totals, status: { ok: true, windowLabel: `${start} to ${end}, trailing 3 days (search data lags)${totalsNote}` } };
  } catch (e) { return { status: { ok: false, reason: `Search Console error: ${e.message.split('\n')[0].slice(0, 100)}` } }; }
}

async function main() {
  const send = Boolean(args.send);
  const now = args.now && args.now !== true ? new Date(`${args.now}T12:00:00Z`) : new Date();
  const win = G.lastFullWeek(now);
  const out = typeof args.out === 'string' ? args.out : 'growth-brief';
  fs.mkdirSync(out, { recursive: true });
  const showsPath = typeof args.shows === 'string' ? args.shows : [path.join(__dirname, '..', 'data', 'shows.json'), '/tmp/core-data-checkout/data/shows.json', '/tmp/core-data-checkout/shows.json'].find((p) => fs.existsSync(p));
  const shows = loadShows(showsPath);
  gatherGsc.shows = shows;
  console.log(`Week ${win.start}..${win.end}, baseline ${win.baselineStart}..${win.baselineEnd}, shows=${shows.size}`);

  const [ph, aff, gsc] = [await gatherPostHog(win, shows), await gatherAffiliate(win), await gatherGsc(win, now.toISOString().slice(0, 10))];
  const sources = { posthog: ph.status, affiliate: aff.status, gsc: gsc.status };
  const commits = await recentCommits(win);
  const ranked = [
    ...G.rankMovements(ph.items || [], { minVolume: 30, topN: 5 }),
    ...G.rankMovements((gsc.items || []).filter((m) => m.unit === 'clicks'), { minVolume: 15, topN: 3 }),
    ...G.rankMovements((gsc.items || []).filter((m) => m.unit === 'impressions'), { minVolume: 200, topN: 1 }),
    ...G.rankMovements(aff.items || [], { minVolume: 5, topN: 1 }),
  ].sort((a, b) => UNIT_ORDER(a) - UNIT_ORDER(b) || Math.abs(b.delta) - Math.abs(a.delta)).slice(0, 8)
    .map((m) => ({ ...m, causes: G.attachCauses(m, win, { shows, commits }) }));

  const cal = G.calendarContext(win);
  const explain = [
    ...cal,
    G.concentration((ph.items || []).filter((m) => m.section === 'page')),
    G.searchDiagnosis(gsc.totals),
  ].filter(Boolean);
  const brief = G.buildBrief({ win, movements: ranked, sources, totals: ph.totals || {}, explain, holiday: cal.some((l) => l.startsWith('Last week')) ? true : (cal.length ? 'baseline' : false) });
  // BRO-8715: the old traffic and affiliate emails keep arriving; the owner decides if and when this one replaces them.
  const markdown = `${brief.markdown}\n\n_The weekly traffic and affiliate emails still arrive separately. Site problems from the SEO health check still arrive as separate alerts._\n`;

  // Charts (max 3). QuickChart down -> the email says so rather than dropping them silently.
  const configs = G.chartConfigs({ win, weeklyTotals: ph.weeklyTotals, movements: ranked, secondary: null });
  const images = []; const attachments = []; const chartFiles = []; let chartsMissing = false;
  for (const [key, cfg] of Object.entries(configs)) {
    const [cid, alt] = G.CHART_META[key];
    const png = await T.renderChartPng(cfg, { height: key === 'movers' ? 300 : 260 });
    if (!png) { chartsMissing = true; continue; }
    const file = path.join(out, `${cid}.png`);
    fs.writeFileSync(file, png); chartFiles.push(file);
    images.push({ cid, alt }); attachments.push({ filename: `${cid}.png`, content: png.toString('base64'), content_id: cid });
  }
  const accounts = T.loadAccountsSection(typeof args.accounts === 'string' ? args.accounts : null, 'https://broadwayscorecard.com/admin/accounts');
  const social = T.loadSocialSection(typeof args.social === 'string' ? args.social : null);
  const competitors = require('./lib/competitor-watch-section').loadCompetitorSection(typeof args.competitors === 'string' ? args.competitors : null);
  let html = T.buildHtml(markdown + (chartsMissing ? '\n_Charts were unavailable this week._\n' : ''), { images, accounts, social, competitors, dashboardUrl: 'https://broadwayscorecard.com/admin/traffic' });
  html = require('./lib/email-type-floor.js').enforceTypeFloor(html);
  fs.writeFileSync(path.join(out, 'growth-brief.md'), markdown);
  fs.writeFileSync(path.join(out, 'growth-brief.html'), html);

  console.log(`\nSubject: ${brief.subject}\n\n${markdown}`);
  console.log(`Prose words: ${brief.words} (cap ${G.MAX_PROSE_WORDS}); movements shown: ${brief.shown}; commits considered: ${commits.length}`);
  console.log(`Chart files: ${chartFiles.length ? chartFiles.join(', ') : '(none)'}`);
  console.log(`Sources: ${Object.entries(sources).map(([k, s]) => `${k}=${s.ok ? 'ok' : `MISSING (${s.reason})`}`).join(' | ')}`);

  if (!send) { console.log('DRY RUN: nothing sent.'); return; }
  if (!brief.canSend) { console.error('NOT SENT: core data missing (needs PostHog plus affiliate or Search Console).'); process.exit(1); }
  const to = typeof args.to === 'string' ? args.to : process.env.OWNER_EMAIL;
  if (!args['force-resend']) {
    const earlier = await findEarlierSend({ subjectNeedle: `Weekly growth brief, ${win.start} to ${win.end}`, to });
    if (earlier) { console.log(`ALREADY SENT for this week (Resend id ${earlier.id}, ${earlier.last_event}); not sending again. Use --force-resend to override.`); return; }
  }
  const payloadHash = args['force-resend'] ? Date.now().toString(36) : '';
  const r = await sendOwnerEmail({ subject: brief.subject, html, attachments, to, keyPrefix: 'growth-brief', weekKey: win.start, payloadHash });
  console.log(`SENT: Resend id ${r.id}`);
  console.log(`Resend status: last_event=${await getEmailStatus(r.id)}`);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { gatherPostHog, gatherAffiliate };
