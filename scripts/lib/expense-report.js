'use strict';
/**
 * expense-report.js (BRO-9749): the numbers behind the owner's two cost emails.
 *
 *   buildWeeklyCheck  — Monday check: is spending normal, anything off, what renews this week.
 *   buildMonthlyReport — first business day: profit and loss for the month just ended.
 *
 * Pure: takes already-loaded ledgers (the same files the /admin/finances dashboard reads)
 * and returns plain objects. Rendering lives in expense-report-email.js; loading and sending
 * in scripts/send-expense-report.js.
 *
 * Money rule: business share only (amountBusiness, else amountUsd); rows marked excluded never
 * count. Receipts are dated when a card was charged, so prepaid top-ups (Claude API) land in
 * the month they were bought, not used; the emails say so.
 */

const DAY = 86400000;
const { SCRAPINGBEE_NEW_USAGE_CREDITS, SCRAPINGDOG_PLAN } = require('./weekly-scraper-cost-email'); // below it: retry noise
const SCRAPINGBEE_FREE_TIER_CREDITS = 1000;
const { providerReading } = require('./provider-reading');
const round2 = (n) => Math.round(n * 100) / 100;
const ymd = (d) => new Date(d).toISOString().slice(0, 10);
const addDays = (s, n) => ymd(Date.parse(`${s}T00:00:00Z`) + n * DAY);
const monthOf = (s) => String(s).slice(0, 7);
const dayOf = (s) => Number(String(s).slice(8, 10));
const daysInMonth = (m) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).getUTCDate();
function shiftMonth(m, n) {
  const d = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
const amount = (r) => Number(r.amountBusiness != null ? r.amountBusiness : r.amountUsd) || 0;
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const sum = (xs) => round2(xs.reduce((a, b) => a + b, 0));

/** The groups the owner reads, built from the ledger's category field. */
const GROUPS = {
  llm: 'AI models',
  hosting: 'Hosting and apps',
  scraping: 'Review gathering (scraping)',
  'data-subscription': 'News and data subscriptions',
  email: 'Email',
  analytics: 'Analytics',
  other: 'Other tools',
};
const groupOf = (r) => GROUPS[r.category] || GROUPS.other;

/**
 * Senders whose unbooked receipts are probably business costs. The review queue also holds
 * the owner's personal mail (bills, travel, health), which must never reach an email, so only
 * these named services are ever shown, and only by service name.
 */
const BUSINESS_HINTS = [
  { re: /buffer\.com/i, name: 'Buffer' },
  { re: /developer\.apple|apple developer/i, name: 'Apple Developer' },
  { re: /namecheap|cloudflare|godaddy|porkbun/i, name: 'Domains' },
  { re: /linear\.app/i, name: 'Linear' },
  { re: /notion\.so/i, name: 'Notion' },
  { re: /sentry\.io/i, name: 'Sentry' },
  { re: /posthog/i, name: 'PostHog' },
  { re: /figma\.com/i, name: 'Figma' },
  { re: /openrouter/i, name: 'OpenRouter' },
  { re: /chatgpt|openai/i, name: 'OpenAI' },
  { re: /theatermania|playbill|broadwayworld/i, name: 'Theater trade subscription' },
];

function usable(expenses) {
  return (expenses || []).filter((r) => r && !r.excluded && r.date && r.kind !== 'ignore');
}

/**
 * Anthropic overage (owner, Dec 22): the Claude usage top-ups beyond the plan. The owner wants
 * costs WITHOUT it, so every cost figure leaves it out and it is reported on its own line.
 * The Claude Max plan itself (vendorKey anthropic-max) stays in costs.
 */
const { isAnthropicOverage } = require('./finance-stats'); // one definition, shared with the dashboard


function inRange(rows, from, to) { // inclusive YYYY-MM-DD
  return rows.filter((r) => r.date >= from && r.date <= to);
}

const HIGH_SIDE = 1.25;
/** Mean and spread of a list, the same "normal range" rule the traffic email uses. */
function judge(value, history) {
  const xs = history.filter((x) => Number.isFinite(x));
  // Four real points at least: all-zero history (a ledger gap) would call any spend "up".
  if (xs.length < 4 || xs.filter((x) => x > 0).length < 4) return { verdict: 'too-few', mean: xs.length ? sum(xs) / xs.length : null };
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (xs.length - 1));
  const band = Math.max(2 * sd, 2 * Math.sqrt(Math.max(mean, 0)));
  const verdict = value > mean + band ? 'up' : value < mean - band ? 'down' : 'normal';
  // BRO-10178: card charges land in lumps, so the band is wide and a week half again above usual read "Normal week".
  // Inside the band but a quarter over the mean is its own answer: higher than usual, not unusual.
  const highSide = verdict === 'normal' && mean > 0 && value > mean * HIGH_SIDE;
  return { verdict, highSide, mean: round2(mean), low: round2(Math.max(0, mean - band)), high: round2(mean + band) };
}

/** A refund of (most of) a plan's latest charge within 10 days means the plan was cancelled. */
function refundOf(rows, last) {
  return rows.find((r) => r.kind === 'refund' && r.vendorKey === last.vendorKey && r.date >= last.date
    && r.date <= addDays(last.date, 10) && Math.abs(amount(r)) >= 0.9 * Math.abs(amount(last))) || null;
}

/** Recurring subscriptions: vendors charged in at least 2 of the last 3 full months. */
function recurringVendors(rows, asOf) {
  const thisMonth = monthOf(asOf);
  const months = [1, 2, 3].map((n) => shiftMonth(thisMonth, -n));
  const byVendor = new Map();
  for (const r of rows) {
    if (r.kind !== 'subscription' || !months.includes(monthOf(r.date))) continue;
    if (!byVendor.has(r.vendorKey)) byVendor.set(r.vendorKey, []);
    byVendor.get(r.vendorKey).push(r);
  }
  const out = [];
  for (const [vendorKey, rs] of byVendor) {
    const monthsHit = new Set(rs.map((r) => monthOf(r.date)));
    // Must also have billed last month: a plan that already stopped is not "due" or "missing".
    if (monthsHit.size < 2 || !monthsHit.has(months[0])) continue;
    const latest = [...rs].sort((a, b) => (a.date < b.date ? -1 : 1)).pop();
    if (refundOf(rows, latest)) continue; // cancelled and refunded

    out.push({
      vendorKey,
      vendor: rs[rs.length - 1].vendor,
      usualDay: Math.round(median(rs.map((r) => dayOf(r.date)))),
      usualAmount: round2(median(rs.map(amount))),
      lastDate: rs.map((r) => r.date).sort().pop(),
    });
  }
  return out.sort((a, b) => a.usualDay - b.usualDay);
}

/**
 * Scraping section of the Monday check (owner, Dec 22: "a significant section on scraping costs
 * and usage, so we can check if anything is getting out of hand"). Daily provider readings
 * (data/audit/provider-spend-daily.jsonl) summed per week; each metric judged against the 8 weeks
 * before; plan allowances projected to their renewal date; plan fees from the receipt ledger.
 */
function buildScrapingSection({ providerDaily = [], rows = [], weekStart, weekEnd }) {
  const byDay = new Map(providerDaily.map((r) => [r.day, r]));
  const weekSum = (from, pick) => {
    let t = 0; let days = 0;
    for (let i = 0; i < 7; i++) {
      const d = byDay.get(addDays(from, i));
      if (!d) continue;
      const v = pick(d.providers || {}, d);
      if (Number.isFinite(v)) { t += v; days++; }
    }
    // A week with missing days reads low and hides a spike: count it only when nearly complete.
    return days >= 6 ? round2(t) : null;
  };
  const usd = (n) => (n == null ? 'n/a' : money(n));
  const count = (n) => (n == null ? 'n/a' : Math.round(n).toLocaleString('en-US'));
  const defs = [
    { key: 'brightdata', label: 'Bright Data cost', pick: (p) => p.brightdata && p.brightdata.cost, fmt: usd },
    { key: 'brightdataReqs', label: 'Bright Data requests', pick: (p) => p.brightdata && ((p.brightdata.serpReqs || 0) + (p.brightdata.unlockerReqs || 0)), fmt: count },
    { key: 'browserbase', label: 'Browserbase cost', pick: (p) => p.browserbase && p.browserbase.cost, fmt: usd },
    { key: 'browserbaseMin', label: 'Browserbase minutes', pick: (p) => p.browserbase && p.browserbase.minutes, fmt: count },
    { key: 'scrapingdog', label: 'Scrapingdog credits', pick: (p) => p.scrapingdog && p.scrapingdog.dayCredits, fmt: count },
    { key: 'scoring', label: 'Review scoring (AI) cost', pick: (p, d) => d.llmScoring && d.llmScoring.cost, fmt: usd },
  ];
  const weeks = []; // oldest first, 9 weeks ending with this one
  for (let i = 8; i >= 0; i--) weeks.push(addDays(weekStart, -7 * i));
  const metrics = defs.map((m) => {
    const series = weeks.map((w) => weekSum(w, m.pick));
    const value = series[series.length - 1];
    // No reading this week (logger down or days missing) is "no data", never "normal".
    const j = value == null ? { verdict: 'no-data', mean: judge(0, series.slice(0, -1).filter((x) => x != null)).mean } : judge(value, series.slice(0, -1).filter((x) => x != null));
    return { ...m, value, series, judge: j };
  }).filter((m) => m.value != null || m.series.some((x) => x != null));

  // Plan allowances: credits used this cycle vs the cap, projected to the renewal date at the last 7 days' pace.
  const latest = [...providerDaily].sort((a, b) => (a.day < b.day ? -1 : 1)).filter((r) => r.day <= weekEnd).pop();
  const plans = [];
  for (const [key, name] of [['scrapingdog', 'Scrapingdog'], ['scrapingbee', 'ScrapingBee']]) {
    const p = latest && latest.providers && latest.providers[key];
    if (!p || !p.cap) continue;
    if (key === 'scrapingbee' && p.renewalDate && p.renewalDate < weekStart) continue; // cancelled plan has ended
    // An ended plan drops to the free tier, whose renewal date keeps rolling forward: nothing there can be billed.
    if (key === 'scrapingbee' && p.cap <= SCRAPINGBEE_FREE_TIER_CREDITS) continue;
    // Plans use whatever days exist (a partial week must not hide a leak or zero the pace).
    let last7 = 0; let seen = 0;
    for (let i = 0; i < 7; i++) { const d = byDay.get(addDays(weekStart, i)); const v = d && d.providers && d.providers[key] && d.providers[key].dayCredits; if (Number.isFinite(v)) { last7 += v; seen++; } }
    const pace = seen ? last7 / seen : 0;
    const reading = providerReading(p, latest.day);
    const daysLeft = p.renewalDate ? Math.max(0, Math.round((Date.parse(`${p.renewalDate}T00:00:00Z`) - Date.parse(`${reading.day}T00:00:00Z`)) / DAY)) : null;
    const projected = daysLeft == null ? null : Math.round(p.cycleUsed + pace * daysLeft);
    const usedPct = Math.round(p.cycleUsed / p.cap * 100);
    const projPct = projected == null ? null : Math.round(projected / p.cap * 100);
    const cancelled = key === 'scrapingbee'; // cancelled Dec 2026 (memory: scrapingbee-off); any use is a leak
    let flag = null;
    if (cancelled && last7 >= SCRAPINGBEE_NEW_USAGE_CREDITS) flag = `ScrapingBee is cancelled but used ${count(last7)} credits this week.`;
    else if (!cancelled && projPct != null && projPct > 100) flag = `${name} is on pace to use ${projPct}% of its plan by ${shortDate(p.renewalDate)}, which would run out before renewal.`;
    plans.push({ name, used: p.cycleUsed, cap: p.cap, usedPct, projPct, renewalDate: p.renewalDate, weekCredits: last7, dayPace: pace, cancelled, flag, readingLabel: reading.label });
  }

  // Plan fees (receipts) for scraping vendors: this month so far vs the 3 months before.
  const m = monthOf(weekEnd);
  const isScrape = (r) => r.category === 'scraping';
  const feesMtd = sum(rows.filter((r) => isScrape(r) && monthOf(r.date) === m && r.date <= weekEnd).map(amount));
  const feesAvg = round2([1, 2, 3].map((k) => sum(rows.filter((r) => isScrape(r) && monthOf(r.date) === shiftMonth(m, -k)).map(amount))).reduce((a, b) => a + b, 0) / 3);
  const usageCostSeries = weeks.map((w, i) => ({ week: w, brightdata: metrics.find((x) => x.key === 'brightdata')?.series[i] || 0, browserbase: metrics.find((x) => x.key === 'browserbase')?.series[i] || 0, scoring: metrics.find((x) => x.key === 'scoring')?.series[i] || 0 }));
  return { metrics, plans, feesMtd, feesAvg, weeks: usageCostSeries, newestDay: latest ? latest.day : null };
}

/**
 * Monday check. asOf = the Monday it is sent; the week is the 7 days before it.
 * @returns {object} report
 */
function buildWeeklyCheck({ expenses, providerDaily = [], reviewQueue = [], asOf }) {
  const all = usable(expenses);
  const rows = all.filter((r) => !isAnthropicOverage(r));
  const overageRows = all.filter(isAnthropicOverage);
  const weekEnd = addDays(asOf, -1);
  const weekStart = addDays(asOf, -7);
  const week = inRange(rows, weekStart, weekEnd);
  const weekTotal = sum(week.map(amount));

  // Normal range: the 8 weeks before this one.
  const history = [];
  for (let i = 1; i <= 8; i++) history.push(sum(inRange(rows, addDays(weekStart, -7 * i), addDays(weekEnd, -7 * i)).map(amount)));
  const weekJudge = judge(weekTotal, history);

  // Month so far vs the same days last month (by the last day of the week).
  const m = monthOf(weekEnd);
  const d = dayOf(weekEnd);
  const pm = shiftMonth(m, -1);
  const mtd = sum(inRange(rows, `${m}-01`, weekEnd).map(amount));
  const prevMtd = sum(inRange(rows, `${pm}-01`, `${pm}-${String(Math.min(d, daysInMonth(pm))).padStart(2, '0')}`).map(amount));
  const prevMonthTotal = sum(rows.filter((r) => monthOf(r.date) === pm).map(amount));
  // Fairer baseline than one month (Claude credit is bought in lumps): the same days, averaged over 3 months.
  const sameDays = (mm) => sum(inRange(rows, `${mm}-01`, `${mm}-${String(Math.min(d, daysInMonth(mm))).padStart(2, '0')}`).map(amount));
  const avgMtd = round2([1, 2, 3].map((k) => sameDays(shiftMonth(m, -k))).reduce((a, b) => a + b, 0) / 3);

  const flags = [];

  // 1. A charge well above that vendor's usual charge.
  const isBig = (r, usual) => amount(r) > usual * 1.5 && amount(r) - usual >= 25;
  const flaggedMonths = new Set();
  for (const r of week) {
    if (r.kind === 'refund') continue;
    const prior = rows.filter((x) => x.vendorKey === r.vendorKey && x.kind === r.kind && x.date < weekStart && x.date >= addDays(weekStart, -180));
    if (prior.length < 3) continue;
    const usual = median(prior.map(amount));
    if (r.kind === 'subscription') {
      if (isBig(r, usual)) flags.push({ kind: 'big-charge', vendor: r.vendor, text: `${r.vendor} charged ${money(amount(r))} on ${shortDate(r.date)}, more than its usual ${money(usual)}.` });
      continue;
    }
    // BRO-10178: Vercel splits some months into two invoices and bills others in one, so for
    // usage bills only a dearer month is news. Every later charge re-checks the month, so a big bill that was
    // still under last month's total when it landed is reported once the month passes it.
    const mm = monthOf(r.date);
    const inMonth = (x) => rows.filter((y) => y.vendorKey === r.vendorKey && y.kind === r.kind && monthOf(y.date) === x && y.date <= weekEnd);
    const now = sum(inMonth(mm).map(amount));
    const before = sum(inMonth(shiftMonth(mm, -1)).map(amount));
    if (!inMonth(mm).some((x) => isBig(x, usual)) || now <= before * 1.25 || flaggedMonths.has(`${r.vendorKey} ${mm}`)) continue;
    flaggedMonths.add(`${r.vendorKey} ${mm}`);
    const name = (x) => monthName(x).split(' ')[0];
    flags.push({ kind: 'big-charge', vendor: r.vendor, text: `${r.vendor} charged ${money(now)} in ${name(mm)} by ${shortDate(weekEnd)}, against ${money(before)} in all of ${name(shiftMonth(mm, -1))}.` });
  }

  // 2. New vendors (never charged before this week).
  const seen = new Set(rows.filter((r) => r.date < weekStart).map((r) => r.vendorKey));
  const newOnes = new Map();
  for (const r of week) if (!seen.has(r.vendorKey)) newOnes.set(r.vendorKey, (newOnes.get(r.vendorKey) || 0) + amount(r));
  for (const [k, amt] of newOnes) {
    const v = week.find((r) => r.vendorKey === k).vendor;
    flags.push({ kind: 'new-vendor', vendor: v, text: `New: first charge from ${v} (${money(amt)}).` });
  }

  // 3. Refunds are good news, still worth a line.
  for (const r of week.filter((x) => x.kind === 'refund')) {
    flags.push({ kind: 'refund', vendor: r.vendor, text: `Refund from ${r.vendor}: ${money(Math.abs(amount(r)))}.`, good: true });
  }

  // 4. Usage bills running ahead of their usual month (only once a week of the month is in).
  if (d >= 7) {
    // Usage-type charges only: a flat monthly plan billed early in the month is not a pace.
    const isUsage = (r) => /usage|recharge|topup/.test(r.kind);
    const usageVendors = new Set(rows.filter(isUsage).map((r) => r.vendorKey));
    for (const k of usageVendors) {
      const vMtd = sum(inRange(rows, `${m}-01`, weekEnd).filter((r) => r.vendorKey === k && isUsage(r)).map(amount));
      const past = [1, 2, 3].map((n) => sum(rows.filter((r) => r.vendorKey === k && isUsage(r) && monthOf(r.date) === shiftMonth(m, -n)).map(amount)));
      const avg = sum(past) / 3;
      const pace = vMtd / d * daysInMonth(m);
      if (avg > 0 && pace > avg * 1.3 && pace - avg >= 200) {
        const v = rows.find((r) => r.vendorKey === k).vendor;
        flags.push({ kind: 'pace', vendor: v, text: `${v} is on pace for about ${money(pace)} this month, above its usual ${money(avg)} (3-month average).` });
      }
    }
  }

  // 5. A monthly subscription that hasn't billed yet, days after its usual date.
  // Anchor on the week's last day: on a Monday the 1st, asOf's month is the new one and last month's misses would vanish.
  const recurring = recurringVendors(rows, weekEnd);
  for (const s of recurring) {
    const charged = rows.some((r) => r.vendorKey === s.vendorKey && monthOf(r.date) === m);
    if (!charged && d > s.usualDay + 5) {
      flags.push({ kind: 'missing', vendor: s.vendor, text: `No ${s.vendor} receipt yet this month (usually around the ${ordinal(s.usualDay)}, ${money(s.usualAmount)}). Either it was cancelled or the receipt was missed.` });
    }
  }

  // 6. Receipts not booked, from named business services only (never personal mail).
  const unbooked = new Map();
  for (const q of reviewQueue || []) {
    const qd = String(q.date || '').slice(0, 10);
    if (qd < weekStart || qd > weekEnd) continue;
    const hay = `${q.from || ''} ${q.subject || ''}`;
    const hit = BUSINESS_HINTS.find((h) => h.re.test(hay));
    if (hit && !rows.some((r) => (r.vendor || '').toLowerCase().includes(hit.name.toLowerCase().split(' ')[0]))) unbooked.set(hit.name, true);
  }
  for (const name of unbooked.keys()) {
    flags.push({ kind: 'unbooked', vendor: name, note: true, text: `${name} sent a billing email, but it isn't in your cost tracking yet, so the totals leave it out.` });
  }

  // 7. The receipt reader itself: no new receipt for a week means it may have stopped.
  // Any receipt (overage included) proves the reader is alive.
  const newest = all.map((r) => r.date).sort().pop() || null;
  const staleDays = newest ? Math.round((Date.parse(`${weekEnd}T00:00:00Z`) - Date.parse(`${newest}T00:00:00Z`)) / DAY) : null;
  const readerOk = staleDays != null && staleDays <= 6;
  if (!readerOk) flags.push({ kind: 'reader', text: newest ? `No new receipts booked since ${shortDate(newest)}. The daily receipt reader may have stopped, so costs could be missing.` : 'No receipts in the ledger at all.' });

  // Coming up in the next 7 days.
  const upcoming = [];
  for (const s of recurring) {
    const charged = rows.some((r) => r.vendorKey === s.vendorKey && monthOf(r.date) === monthOf(asOf) && r.date >= `${monthOf(asOf)}-01`);
    for (let i = 0; i < 7; i++) {
      const day = addDays(asOf, i);
      if (dayOf(day) === Math.min(s.usualDay, daysInMonth(monthOf(day))) && !(charged && monthOf(day) === monthOf(asOf))) {
        upcoming.push({ date: day, vendor: s.vendor, amount: s.usualAmount, note: 'monthly' });
      }
    }
  }
  upcoming.sort((a, b) => (a.date < b.date ? -1 : 1));

  // Scraping, billed daily by the providers (the old Monday scraper email's one useful line).
  const scrape = (from, to) => {
    let t = 0; let days = 0;
    for (const r of providerDaily) {
      if (r.day < from || r.day > to) continue;
      days++;
      const p = r.providers || {};
      t += (p.brightdata && p.brightdata.cost) || 0;
      t += (p.browserbase && p.browserbase.cost) || 0;
    }
    return { total: round2(t), days };
  };
  const scrapingWeek = scrape(weekStart, weekEnd);
  const scrapingPrev = scrape(addDays(weekStart, -7), addDays(weekEnd, -7));
  const scraping = buildScrapingSection({ providerDaily, rows, weekStart, weekEnd });
  // Scrapingdog is a flat monthly plan: say whether a busy week costs anything.
  // The allowance includes rolled-over credits, so also say when the week's pace would outgrow the plan itself.
  const prepaidNote = (key) => {
    const pl = key === 'scrapingdog' && scraping.plans.find((x) => x.name === 'Scrapingdog');
    return pl && pl.projPct != null && pl.projPct <= 100 ? ` No extra cost this cycle: it is a flat plan, on pace to use ${pl.projPct}% of its allowance${pl.renewalDate ? ` by ${shortDate(pl.renewalDate)}` : ''}.${pl.dayPace * 30 > SCRAPINGDOG_PLAN.credits ? ' A whole month at this pace would need a bigger plan.' : ''}` : '';
  };
  const flaggedProvider = new Set(); // one flag per provider, even if its cost and usage both rose
  for (const m of scraping.metrics) {
    const provider = m.label.split(' ')[0];
    if (m.judge.verdict === 'up' && !flaggedProvider.has(provider) && flaggedProvider.add(provider)) flags.push({ kind: 'scraping-up', vendor: m.label, text: `${m.label}: ${m.fmt(m.value)} this week, above its normal range (usual ${m.fmt(m.judge.mean)}).${prepaidNote(m.key)}` });
  }
  for (const pl of scraping.plans) if (pl.flag) flags.push({ kind: 'scraping-plan', vendor: pl.name, text: pl.flag });
  // No full week of readings means the daily usage log stopped: say so rather than look quiet.
  const noData = [...new Set(scraping.metrics.filter((m) => m.judge.verdict === 'no-data').map((m) => m.label.split(' ')[0]))];
  if (noData.length) flags.push({ kind: 'scraping-nodata', vendor: noData.join(', '), text: `No full week of usage readings for ${noData.join(', ')}, so their spend can't be checked. The daily usage log may have stopped.` });

  const topVendors = [...week.reduce((acc, r) => acc.set(r.vendor, round2((acc.get(r.vendor) || 0) + amount(r))), new Map())]
    .sort((a, b) => b[1] - a[1]).map(([vendor, amt]) => ({ vendor, amount: amt, count: week.filter((r) => r.vendor === vendor).length }));

  return {
    kind: 'weekly',
    asOf, weekStart, weekEnd,
    weekTotal, weekJudge, history,
    month: m, mtd, prevMtd, avgMtd, prevMonthTotal, monthDay: d,
    charges: week.length, topVendors,
    flags, upcoming,
    scrapingWeek, scrapingPrev, scraping,
    overage: {
      week: sum(inRange(overageRows, weekStart, weekEnd).map(amount)),
      mtd: sum(inRange(overageRows, `${m}-01`, weekEnd).map(amount)),
    },
    newestReceipt: newest, readerOk,
  };
}

/**
 * Monthly report for `month` (YYYY-MM, the month just ended).
 * visitsDaily: [{date, sessions}] for cost per 1,000 visits. sessionCost: Claude worker-session
 * estimates [{date, costUsd, origin}] to say where Claude spend went.
 */
function buildMonthlyReport({ expenses, revenue = [], visitsDaily = [], sessionCost = [], month }) {
  const all = usable(expenses);
  const rows = all.filter((r) => !isAnthropicOverage(r));
  const overageOf = (m) => sum(all.filter((r) => isAnthropicOverage(r) && monthOf(r.date) === m).map(amount));
  const months = [];
  for (let i = 11; i >= 0; i--) months.push(shiftMonth(month, -i));
  const costOf = (m, filter = () => true) => sum(rows.filter((r) => monthOf(r.date) === m && filter(r)).map(amount));
  const revOf = (m) => {
    const rs = (revenue || []).filter((r) => (r.month || monthOf(r.date)) === m);
    return {
      realized: sum(rs.filter((r) => (r.status || 'realized') === 'realized').map((r) => Number(r.amountUsd) || 0)),
      pending: sum(rs.filter((r) => r.status === 'pending').map((r) => Number(r.amountUsd) || 0)),
      bySource: rs.map((r) => ({ source: r.source, amount: round2(Number(r.amountUsd) || 0), status: r.status || 'realized' })),
    };
  };
  const visitsOf = (m) => (visitsDaily || []).filter((v) => monthOf(v.date) === m).reduce((a, v) => a + (Number(v.sessions) || 0), 0);

  const trend = months.map((m) => {
    const byGroup = {};
    for (const g of Object.values(GROUPS)) byGroup[g] = costOf(m, (r) => groupOf(r) === g);
    const rev = revOf(m);
    return { month: m, cost: costOf(m), byGroup, revenue: round2(rev.realized + rev.pending), revenueRealized: rev.realized, visits: visitsOf(m) };
  });
  while (trend.length > 4 && trend[0].cost === 0 && trend[0].revenue === 0) trend.shift();
  const cur = trend[trend.length - 1];
  const prev = trend[trend.length - 2];
  const last3 = trend.slice(-4, -1);
  const avg3 = (k) => round2(last3.reduce((a, t) => a + t[k], 0) / last3.length);

  const rev = revOf(month);
  const revenueTotal = round2(rev.realized + rev.pending);
  const net = round2(revenueTotal - cur.cost);

  // Bridge: what moved total cost from last month to this month, by group.
  const bridge = Object.values(GROUPS)
    .map((g) => ({ group: g, change: round2(cur.byGroup[g] - prev.byGroup[g]) }))
    .filter((b) => Math.abs(b.change) >= 1)
    .sort((a, b) => Math.abs(b.change) - Math.abs(a.change));

  // Vendors that moved most, with the count of charges (top-ups explain most Claude swings).
  const vendorsIn = (m) => rows.filter((r) => monthOf(r.date) === m);
  const vendorKeys = new Set([...vendorsIn(month), ...vendorsIn(prev.month)].map((r) => r.vendorKey));
  const movers = [...vendorKeys].map((k) => {
    const now = vendorsIn(month).filter((r) => r.vendorKey === k);
    const was = vendorsIn(prev.month).filter((r) => r.vendorKey === k);
    const vendor = (now[0] || was[0]).vendor;
    return { vendor, now: sum(now.map(amount)), was: sum(was.map(amount)), chargesNow: now.length, chargesWas: was.length, change: round2(sum(now.map(amount)) - sum(was.map(amount))) };
  }).filter((v) => Math.abs(v.change) >= 10).sort((a, b) => Math.abs(b.change) - Math.abs(a.change)).slice(0, 6);

  // Subscriptions: every vendor billed as a subscription in the last 3 months.
  const recentSubs = rows.filter((r) => r.kind === 'subscription' && r.date >= `${shiftMonth(month, -2)}-01` && monthOf(r.date) <= month);
  const subs = [...new Set(recentSubs.map((r) => r.vendorKey))].map((k) => {
    const rs = recentSubs.filter((r) => r.vendorKey === k).sort((a, b) => (a.date < b.date ? -1 : 1));
    const last = rs[rs.length - 1];
    const usualDay = Math.round(median(rs.map((r) => dayOf(r.date))));
    const nextMonth = shiftMonth(month, 1);
    const refund = refundOf(rows, last);
    const billedThisMonth = monthOf(last.date) === month && !refund;
    return {
      refundedOn: refund ? refund.date : null,
      vendor: last.vendor, group: groupOf(last), amount: round2(amount(last)),
      lastDate: last.date, monthsBilled: new Set(rs.map((r) => monthOf(r.date))).size,
      nextDate: billedThisMonth ? `${nextMonth}-${String(Math.min(usualDay, daysInMonth(nextMonth))).padStart(2, '0')}` : null,
      stillActive: billedThisMonth,
    };
  }).sort((a, b) => b.amount - a.amount);
  const subsMonthly = sum(subs.filter((s) => s.stillActive).map((s) => s.amount));

  // Next month: known subscriptions + usage vendors' low-high over the last 3 months.
  const usageKeys = new Set(rows.filter((r) => r.kind !== 'subscription').map((r) => r.vendorKey));
  let lowUse = 0; let highUse = 0;
  // Range = lowest and highest of the three most recent months, this one included.
  const recent3 = trend.slice(-3).map((t) => t.month);
  for (const k of usageKeys) {
    const vals = recent3.map((mm) => costOf(mm, (r) => r.vendorKey === k && r.kind !== 'subscription'));
    lowUse += Math.min(...vals); highUse += Math.max(...vals);
  }
  const forecast = { low: round2(subsMonthly + lowUse), high: round2(subsMonthly + highUse), subscriptions: subsMonthly };

  // Where Claude spend went (estimates from worker-session cost records).
  const sess = (sessionCost || []).filter((s) => monthOf(s.date) === month);
  const sessTotal = sum(sess.map((s) => Number(s.costUsd) || 0));
  const claudeReceipts = overageOf(month);
  const topSessions = [...sess.reduce((acc, s) => acc.set(s.origin || 'Sessions without a name', (acc.get(s.origin || 'Sessions without a name') || 0) + (Number(s.costUsd) || 0)), new Map())]
    .sort((a, b) => b[1] - a[1]).slice(0, 5).map(([origin, cost]) => ({ origin, cost: round2(cost) }));

  const per1k = (v, visits) => (visits > 0 ? round2(v / visits * 1000) : null);

  return {
    kind: 'monthly',
    month,
    cost: cur.cost, prevCost: prev.cost, avg3Cost: avg3('cost'),
    revenue: revenueTotal, revenueRealized: rev.realized, revenuePending: rev.pending, revenueBySource: rev.bySource,
    prevRevenue: prev.revenue,
    net, coverage: cur.cost > 0 ? Math.round(revenueTotal / cur.cost * 100) : null,
    visits: cur.visits,
    costPer1k: per1k(cur.cost, cur.visits), revenuePer1k: per1k(revenueTotal, cur.visits),
    firstRevenueMonth: (revenue || []).map((r) => r.month || monthOf(r.date)).filter(Boolean).sort()[0] || month,
    trend, bridge, movers, subs, subsMonthly, forecast,
    overage: { month: overageOf(month), prev: overageOf(shiftMonth(month, -1)), avg3: Math.round([1, 2, 3].map((k) => overageOf(shiftMonth(month, -k))).reduce((a, b) => a + b, 0) / 3) },
    claude: { receipts: claudeReceipts, sessions: sessTotal, sessionCount: sess.length, topSessions },
    groups: Object.values(GROUPS),
  };
}

function money(n) {
  const v = Number(n) || 0;
  const abs = Math.abs(v);
  const s = abs >= 1000 ? `$${(abs / 1000).toFixed(abs >= 100000 ? 0 : 1)}K` : `$${abs >= 100 ? Math.round(abs) : abs.toFixed(abs % 1 ? 2 : 0)}`;
  return v < 0 ? `-${s}` : s;
}
function ordinal(n) { const s = ['th', 'st', 'nd', 'rd']; const v = n % 100; return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`; }
function shortDate(s) { return new Date(`${s}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }); }
function monthName(m) { return new Date(`${m}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }); }

/** First business day (Mon-Fri) of the month that `date` falls in. */
function firstBusinessDay(date) {
  const m = monthOf(date);
  for (let i = 1; i <= 7; i++) {
    const d = `${m}-0${i}`;
    const wd = new Date(`${d}T12:00:00Z`).getUTCDay();
    if (wd !== 0 && wd !== 6) return d;
  }
  return `${m}-01`;
}

/** --auto: monthly on the first business day, weekly on Mondays; a Monday that is both gets both. */
function autoModes(asOf) {
  const out = [];
  if (asOf === firstBusinessDay(asOf)) out.push('monthly');
  if (new Date(`${asOf}T12:00:00Z`).getUTCDay() === 1) out.push('weekly');
  return out;
}

module.exports = { autoModes,
  buildWeeklyCheck, buildMonthlyReport, judge, recurringVendors, firstBusinessDay,
  money, ordinal, shortDate, monthName, shiftMonth, addDays, GROUPS, BUSINESS_HINTS, isAnthropicOverage,
};
