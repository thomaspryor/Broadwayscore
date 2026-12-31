'use strict';
/**
 * weekly-brief.js (BRO-9736): the short top of the Monday traffic email, in the layout the
 * owner approved on Dec 22 2026 ("Build it" on the trimmed mockup).
 *
 * His rules for anything called an insight (Dec 21-22):
 *   - it names a fair comparison (this week vs its own last 8 weeks; Google clicks vs
 *     Google demand; a page's clicks vs what our other pages get at the same position),
 *   - it is outside normal weekly swings (scripts/lib/insight-gate.js decides),
 *   - "Worth acting on" lines also say what to do.
 * So colour appears only on a change outside the normal range, a count under 20 a week
 * gets no percentage, and a week with nothing unusual says so. Method goes in the footnote.
 *
 * Pure: takes numbers already gathered (weekly-extras-gather.js, traffic-metrics.json,
 * account-dashboard.json) and returns data; traffic-report-email.js renders it.
 */
const { judgeWeek, judgeAgainstDemand, keepInsight } = require('./insight-gate');

const fmtN = (n) => (n == null ? '—' : Math.round(n).toLocaleString('en-US'));
const fmtK = (n) => (n >= 10000 ? `${(n / 1000).toFixed(0)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : fmtN(n));
const fmtUsd = (n) => `$${Math.round(n).toLocaleString('en-US')}`;
const fmtDay = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const signed = (p) => `${p > 0 ? '+' : p < 0 ? '−' : '±'}${Math.abs(p)}%`;
const DAY = 864e5;
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/** Split [..history, current] (oldest first) and judge the last entry against the 8 before. */
function judgeSeries(series, opts) {
  const s = (series || []).filter((x) => x == null || Number.isFinite(x));
  if (!s.length || s[s.length - 1] == null) return null;
  const cur = s[s.length - 1];
  const hist = s.slice(0, -1).filter(Number.isFinite);
  return { current: cur, history: hist, ...judgeWeek(cur, hist, opts) };
}

/** The change line under a tile value: coloured only when outside the normal range. */
function changeLine(j, what = '8-week average') {
  if (!j) return null;
  if (j.verdict === 'too-few') return { text: 'too few a week for a % change' };
  if (j.pct == null) return null;
  return { text: `${signed(j.pct)} vs ${what}`, tone: j.verdict === 'up' || j.verdict === 'down' ? j.verdict : null };
}
const rangeLine = (j) => (j && j.low != null ? (Math.round(j.low) <= 0 ? `Normal: up to ${fmtK(j.high)}` : `Normal: ${fmtK(j.low)} to ${fmtK(j.high)}`) : null);

/** Weekly totals from account-dashboard.json `daily` rows ({date,newAccounts,signedInUsers}) for Monday weeks ending weekEnd. */
function accountWeeks(daily, weekEnd, n = 9) {
  const rows = new Map((daily || []).map((r) => [r.date, r]));
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const end = addDays(weekEnd, -7 * i);
    const days = [...Array(7)].map((_, k) => rows.get(addDays(end, -k))).filter(Boolean);
    if (days.length < 7) { out.push(null); continue; }
    out.push({ newAccounts: days.reduce((t, r) => t + (r.newAccounts || 0), 0), signedInPerDay: days.reduce((t, r) => t + (r.signedInUsers || 0), 0) / 7 });
  }
  return out;
}

/**
 * Google clicks per unit of Google demand, indexed so the reference weeks average 100.
 * clicks/demand: weekly arrays, oldest first, last = this week. Reference = the 8 weeks before.
 */
function searchShare(clicks, demand, labels) {
  if (!Array.isArray(clicks) || !Array.isArray(demand) || clicks.length !== demand.length || clicks.length < 13) return null;
  const n = clicks.length;
  // Reference = the 8 weeks before this one, the same rule as every other number here. (A fixed
  // older window was tried first: the Sep-Oct growth spurt made its normal band 18 to 182.)
  const refWeeks = [Math.max(0, n - 9), n - 1];
  const j = judgeAgainstDemand(clicks, demand, { refWeeks });
  const ratio = clicks.map((c, i) => (demand[i] ? c / demand[i] : null));
  const ref = ratio.slice(refWeeks[0], refWeeks[1]).filter(Number.isFinite);
  if (!ref.length) return null;
  const m = ref.reduce((a, b) => a + b, 0) / ref.length;
  const index = ratio.map((r) => (r == null ? null : Math.round((r / m) * 100)));
  if (j.normalSwing == null) return null; // too few clicks or reference weeks: no share claim at all
  const swing = j.normalSwing;
  return {
    verdict: j.verdict, pct: j.pct, index, labels,
    current: index[n - 1],
    band: swing == null ? null : [100 - 2 * swing, 100 + 2 * swing],
    refLabel: labels ? `${fmtDay(addDays(labels[refWeeks[0]], -6))} to ${fmtDay(labels[refWeeks[1] - 1])}` : null,
  };
}

const pageLabel = (url, nameOf) => (nameOf ? nameOf(url.replace(/^https?:\/\/[^/]+/, '')) : url.replace(/^https?:\/\/[^/]+/, ''));

/**
 * @param x.week        {start,end} Monday-Sunday
 * @param x.visits      [..9 weekly real visits, oldest first]; x.bots = bot visits removed this week
 * @param x.tickets     {weeks:[sales counts], commission, allTimeMax}
 * @param x.search      {weeks:[clicks], demand:[index] | null, demandError, labels, under:[clickShortfall rows], suspectShare}
 * @param x.accounts    account-dashboard.json
 * @param x.app         {downloads, downloadsError, users, signedIn, newUsers, cameBack, rated, saved, ticketTaps, ratings, error}
 * @param x.pageName    (path) => human page name
 */
function buildBrief(x) {
  const tiles = [];
  const unusual = []; // short-version bullets: things outside their normal range
  const acting = [];  // candidates for "Worth acting on", filtered by keepInsight

  const v = judgeSeries(x.visits);
  if (v) {
    tiles.push({ label: 'Real visits', value: fmtN(v.current), lines: [changeLine(v), rangeLine(v)].filter(Boolean) });
    if (v.verdict === 'up' || v.verdict === 'down') unusual.push(`<b>Visits ${v.verdict}:</b> ${fmtN(v.current)}, normal is ${fmtK(v.low)} to ${fmtK(v.high)}.`);
  }

  const t = x.tickets && !x.tickets.error ? judgeSeries(x.tickets.weeks) : null;
  if (t) {
    const best = x.tickets.allTimeMax != null && t.current > x.tickets.allTimeMax;
    tiles.push({ label: 'Ticket sales', value: fmtN(t.current), lines: [changeLine(t), x.tickets.commission != null ? `${fmtUsd(x.tickets.commission)} commission` : null, best ? `best week since tracking began` : null].filter(Boolean) });
    if (t.verdict === 'up' || t.verdict === 'down') unusual.push(`<b>Ticket sales ${t.verdict}:</b> ${fmtN(t.current)}${best ? `, the best week yet (previous best ${fmtN(x.tickets.allTimeMax)})` : `, normal is ${fmtN(t.low)} to ${fmtN(t.high)}`}.`);
  } else if (x.tickets && x.tickets.error) tiles.push({ label: 'Ticket sales', value: '—', lines: ['Did not load this week'] });

  const s = x.search || {};
  const g = s.weeks ? judgeSeries(s.weeks) : null;
  const share = s.weeks && s.demand ? searchShare(s.weeks, s.demand, s.labels) : null;
  if (g) {
    const shareText = share && share.verdict !== 'too-few' ? `Share of searches: ${share.verdict === 'down' ? 'below usual' : share.verdict === 'up' ? 'above usual' : 'usual'}` : null;
    tiles.push({ label: 'Google clicks', value: fmtN(g.current), lines: [changeLine(g), shareText, s.lastFinal ? `7 days to ${fmtDay(s.lastFinal)}` : null].filter(Boolean) });
    if (g.verdict === 'up' || g.verdict === 'down') unusual.push(`<b>Google clicks ${g.verdict}:</b> ${fmtN(g.current)}, normal is ${fmtK(g.low)} to ${fmtK(g.high)}.`);
  } else if (s.error) tiles.push({ label: 'Google clicks', value: '—', lines: ['Did not load this week'] });
  if (share && (share.verdict === 'up' || share.verdict === 'down')) {
    unusual.push(`<b>Google share ${share.verdict === 'down' ? 'below' : 'above'} usual:</b> ${share.current} vs ${share.band[0]} to ${share.band[1]}. Direction only.`);
  }

  const aw = x.accounts ? accountWeeks(x.accounts.daily, x.week.end) : [];
  const na = aw.length ? judgeSeries(aw.map((w) => (w ? w.newAccounts : null))) : null;
  if (na) {
    tiles.push({ label: 'New accounts', value: fmtN(na.current), lines: [changeLine(na), rangeLine(na)].filter(Boolean) });
    if (na.verdict === 'up' || na.verdict === 'down') unusual.push(`<b>New accounts ${na.verdict}:</b> ${fmtN(na.current)}, normal is ${fmtN(na.low)} to ${fmtN(na.high)}.`);
  }
  const si = aw.length ? judgeSeries(aw.map((w) => (w ? w.signedInPerDay : null)), { minCount: 0 }) : null;

  const app = x.app && !x.app.error ? x.app : null;
  if (app && app.users != null) tiles.push({ label: 'iPhone app users', value: fmtN(app.users), lines: [app.downloads != null ? `${fmtN(app.downloads)} downloads so far` : null, app.users < 20 ? 'too few for a % change' : null].filter(Boolean) });

  // Google pages getting far fewer clicks than our other pages at the same position.
  const clickRows = (s.under || []).filter((r) => r.beyondChance).slice(0, 5).map((r) => ({ page: pageLabel(r.page, x.pageName), position: r.position, clicks: r.clicks, expected: Math.round(r.expected) }));
  if (clickRows.length) {
    acting.push({ text: `<b>Google titles:</b> rewrite the title and description Google shows for ${clickRows.length === 1 ? 'the page' : `the ${clickRows.length} pages`} in the table above.`, comparison: 'our pages at the same position', verdict: 'down', action: 'rewrite titles' });
  }
  const actions = acting.filter((c) => keepInsight(c).keep).map((c) => c.text);
  const bullets = unusual.length ? [...unusual] : ['Nothing outside its normal range this week.'];
  // BRO-10215: the holiday inside last week, so a dip is not read as unexplained. Bullets are HTML; the
  // calendar lines are fixed text from weekly-extras.calendarEvents.
  bullets.push(...(x.calendar || []).filter((l) => l.startsWith('Last week included ')));

  const readers = [];
  if (x.accounts && x.accounts.active) {
    const a = x.accounts.active;
    readers.push({ label: 'Signed in, a day', value: si ? fmtN(si.current) : fmtN(a.dau), lines: [si ? 'last week’s average' : 'yesterday'] });
    readers.push({ label: 'Signed in, a week', value: fmtN(a.wau), lines: [] });
    readers.push({ label: 'Signed in, 30 days', value: fmtN(a.mau), lines: [] });
    if (si && a.mau) readers.push({ label: 'Come back daily', value: `${Math.round((si.current / a.mau) * 100)}%`, lines: ['of the 30-day readers'] });
  }

  const appTiles = [];
  let appLine = null;
  if (x.app) {
    if (x.app.error) appLine = `App numbers did not load this week (${x.app.error}).`;
    else {
      appTiles.push({ label: 'Downloads', value: x.app.downloads != null ? fmtN(x.app.downloads) : '—', lines: [x.app.downloads != null ? 'first-time, so far' : 'not connected yet'] });
      appTiles.push({ label: 'Used it last week', value: fmtN(x.app.users), lines: x.app.signedIn != null ? [`${fmtN(x.app.signedIn)} signed in`] : [] });
      if (x.app.newUsers) appTiles.push({ label: 'Came back', value: `${fmtN(x.app.cameBack)} of ${fmtN(x.app.newUsers)}`, lines: ['new users, another day'] });
      appTiles.push({ label: 'App Store ratings', value: x.app.ratings != null ? fmtN(x.app.ratings) : '—', lines: [] });
      const did = [x.app.rated != null ? `${x.app.rated} rated a show in the app` : null, x.app.saved != null ? `${x.app.saved} saved one` : null, x.app.ticketTaps != null ? `${x.app.ticketTaps} tapped through to tickets` : null].filter(Boolean);
      if (did.length) appLine = `Last week: ${did.join(', ')}.`;
    }
  }

  const footnote = [
    'Normal range = the last 8 weeks’ average plus or minus twice its usual swing (never narrower than chance allows). Colour only when a number is outside it; under 20 a week gets no %.',
    share ? `Google share = our Google clicks divided by Google Trends interest in ${s.terms ? s.terms.join(', ') : 'Broadway searches'}, with 100 = the average of ${share.refLabel}. Trends is a sample, so read it as a direction.` : (s.demandError ? `Google share did not load this week (${s.demandError}).` : null),
    s.suspectShare ? `Searches with 1,000+ page-one showings and no clicks at all (${Math.round(s.suspectShare * 100)}% of showings) look automated and are left out of click comparisons.` : null,
  ].filter(Boolean);

  // Subject: the week and the same unusual list the short version shows, plus pages to check.
  const odd = unusual.map((u) => u.replace(/^<b>([^:<]+):<\/b>.*$/, '$1').toLowerCase());
  if (actions.length) odd.push(`${actions.length === 1 ? '1 page' : `${actions.length} pages`} to check`);
  const wk = x.week ? `${fmtDay(x.week.start)}–${x.week.start.slice(5, 7) === x.week.end.slice(5, 7) ? Number(x.week.end.slice(8)) : fmtDay(x.week.end)}` : '';
  const subject = `Your week, ${wk}: ${odd.length ? odd.join(', ') : 'a normal week'}`;
  return { subject, weekLabel: wk, week: x.week, bullets, tiles, share, clickRows, actions, appTiles, appLine, readers, newAccounts: na, footnote, bots: x.bots || null };
}

/** Chart.js config (QuickChart) for the Google share line with its normal band. */
function shareChartConfig(share) {
  if (!share || !share.band) return null;
  const labels = share.labels.map(fmtDay);
  const n = labels.length;
  return {
    type: 'line',
    data: {
      labels,
      datasets: [
        { label: 'Normal swing', data: Array(n).fill(share.band[1]), borderColor: 'rgba(0,0,0,0)', backgroundColor: 'rgba(156,163,175,0.25)', fill: '+1', pointRadius: 0 },
        { label: '', data: Array(n).fill(share.band[0]), borderColor: 'rgba(0,0,0,0)', backgroundColor: 'rgba(0,0,0,0)', fill: false, pointRadius: 0 },
        { label: 'Our share of Broadway searches', data: share.index, borderColor: '#b8860b', backgroundColor: '#b8860b', fill: false, lineTension: 0, pointRadius: 3, borderWidth: 2 },
      ],
    },
    options: {
      title: { display: true, text: `Google clicks per Broadway search (100 = usual, ${share.refLabel || ''})`, fontColor: '#111827', fontSize: 13 },
      legend: { position: 'bottom', labels: { fontColor: '#111827', boxWidth: 12 } },
      scales: { yAxes: [{ ticks: { beginAtZero: true, fontColor: '#6b7280' }, gridLines: { color: '#f3f4f6' } }], xAxes: [{ ticks: { fontColor: '#6b7280', maxTicksLimit: 9 }, gridLines: { display: false } }] },
    },
  };
}

module.exports = { shareChartConfig, buildBrief, judgeSeries, accountWeeks, searchShare, changeLine };
