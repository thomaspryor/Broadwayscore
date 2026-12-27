'use strict';
/**
 * Weekly scraper cost email (BRO-8933). Real billed spend from data/audit/provider-spend-daily.jsonl through the
 * same code measure-scraper-usage.js --billed-only uses (billed-spend-summary.js). Replaces the owner routine that
 * extrapolated sampled workflow logs. One transactional send to OWNER_EMAIL, never a broadcast (CLAUDE.md rule 17).
 * buildWeeklyScraperCostEmail is pure: ledger days in, { subject, text, html } out.
 */
const billed = require('./billed-spend-summary');
const { providerReading } = require('./provider-reading');

const SCRAPINGBEE_NEW_USAGE_CREDITS = 5000; // cancelled 2026-12; under this in 7 days is retry noise, not usage
// Scrapingdog is a flat prepaid plan, so the ledger has no dollars for it. Pro plan $200/month for 3M credits
// (Stripe receipts 2026-11-03 and 2026-12-03; scrapingdog.com/pricing 2026-12-07). The cycle cap reads higher
// (5.18M) because unused credits roll over, so the downgrade check compares with the next plan down, not the cap.
const SCRAPINGDOG_PLAN = { usd: 200, credits: 3000000 };
const SCRAPINGDOG_NEXT_DOWN = { usd: 90, credits: 1000000 };
const DAY_MS = 86400000;

// Local helper: billed-spend-summary.js is spend-guard infra (CLAUDE.md rule 18), so credits are summed here.
function credits(days, provider, n) {
  let c = 0;
  for (const d of days.slice(-n)) { const e = d.providers[provider]; if (e && e.status !== 'baseline' && typeof e.dayCredits === 'number') c += e.dayCredits; }
  return c;
}

const usd = (n) => `$${Math.round(n).toLocaleString('en-US')}`;
const num = (n) => Math.round(n).toLocaleString('en-US');
const NAMES = { brightdata: 'Bright Data', browserbase: 'Browserbase', scrapingdog: 'Scrapingdog', scrapingbee: 'ScrapingBee' };

// Newest real reading. With maxAgeDays, a reading older than that (provider cancelled, reader broken) does not count,
// so a dead plan stops adding its flat fee to the total.
function latestEntry(days, provider, today, maxAgeDays) {
  for (let i = days.length - 1; i >= 0; i--) {
    const e = days[i].providers[provider];
    if (e && e.status !== 'baseline' && typeof e.cycleUsed === 'number') {
      if (maxAgeDays != null && daysUntil(today, days[i].day) > maxAgeDays) return null;
      return { ...e, ledgerDay: days[i].day };
    }
  }
  return null;
}
const SD_MAX_AGE_DAYS = 35;

// Cycle start = renewal date minus one calendar month (Scrapingdog bills monthly on the same day).
function cycleStart(renewalDate) {
  const t = new Date(`${renewalDate}T00:00:00Z`);
  if (!Number.isFinite(t.getTime())) return null;
  const s = new Date(t); s.setUTCMonth(s.getUTCMonth() - 1);
  return s.toISOString().slice(0, 10);
}

function daysUntil(dateStr, fromDay) {
  const t = Date.parse(`${dateStr}T00:00:00Z`); const f = Date.parse(`${fromDay}T00:00:00Z`);
  return Number.isFinite(t) && Number.isFinite(f) ? Math.round((t - f) / DAY_MS) : null;
}

function paidLine(days, provider) {
  const w7 = billed.windowTotal(days, provider, 7);
  const prior = billed.windowTotal(days.slice(0, -7), provider, 7);
  const w30 = billed.windowTotal(days, provider, 30);
  const monthly = w30.counted ? (w30.total / w30.counted) * 30 : 0;
  const delta = w7.total - prior.total;
  const full = prior.counted === 7 && w7.counted === 7;
  const dir = !full || Math.abs(delta) < 0.5 ? 'flat' : delta > 0 ? `up ${usd(delta)}` : `down ${usd(-delta)}`;
  return { provider, last7: w7.total, prior7: prior.total, priorCounted: full ? prior.counted : 0, delta, last30: w30.total, monthly,
    text: `${NAMES[provider]}: ${usd(w7.total)} last 7 days (${full ? `${usd(prior.total)} the week before, ${dir}` : 'no full prior week on record'}), ${usd(w30.total)} over 30 days, about ${usd(monthly)} a month.` };
}

function prepaidLines(days, today) {
  const out = [];
  const sd = latestEntry(days, 'scrapingdog', today, SD_MAX_AGE_DAYS);
  if (sd) {
    const credits30 = credits(days, 'scrapingdog', 30);
    // BRO-9751: the daily ledger labels yesterday's spend, but cycleUsed is
    // read from the account API today. Keep its timestamp with the balance;
    // live readings later in the report can legitimately be higher.
    const { readAt, day: readingDay, label } = providerReading(sd, sd.ledgerDay);
    const left = sd.renewalDate ? daysUntil(sd.renewalDate, readingDay) : null;
    let line = `Scrapingdog: ${usd(SCRAPINGDOG_PLAN.usd)} a month flat for ${num(SCRAPINGDOG_PLAN.credits)} credits. ${num(sd.cycleUsed)} of ${num(sd.cap)} credits used this cycle`;
    line += ` ${label}`;
    if (left !== null) line += `, renews ${sd.renewalDate}${readAt ? ` (${left} days from that reading)` : ''}`;
    line += `, ${num(credits30)} credits over 30 days.`;
    let flag = null;
    const start = sd.renewalDate ? cycleStart(sd.renewalDate) : null;
    if (left !== null && left >= 0 && start) {
      const length = daysUntil(sd.renewalDate, start);
      const elapsed = Math.max(1, daysUntil(readingDay, start) + 1); // count the reading day, not the report day
      const projected = (sd.cycleUsed / elapsed) * length;
      if (projected < SCRAPINGDOG_NEXT_DOWN.credits) flag = `At this pace the cycle ends near ${num(projected)} credits, so the ${usd(SCRAPINGDOG_NEXT_DOWN.usd)} plan (${num(SCRAPINGDOG_NEXT_DOWN.credits)} credits) would fit.`;
    }
    out.push(flag ? `${line} ${flag}` : line);
  }
  const sb7 = credits(days, 'scrapingbee', 7);
  if (sb7 >= SCRAPINGBEE_NEW_USAGE_CREDITS) out.push(`ScrapingBee (cancelled) shows new usage: ${num(sb7)} credits in the last 7 days. Something is still calling it.`);
  return out;
}

function buildWeeklyScraperCostEmail(days, opts = {}) {
  if (!days || !days.length) return null;
  const today = opts.today || days[days.length - 1].day;
  const bd = paidLine(days, 'brightdata'); const bb = paidLine(days, 'browserbase');
  const hasSd = !!latestEntry(days, 'scrapingdog', today, SD_MAX_AGE_DAYS);
  const total = bd.monthly + bb.monthly + (hasSd ? SCRAPINGDOG_PLAN.usd : 0);
  const headline = `Scraper spend runs about ${usd(total)} a month across ${hasSd ? 'Scrapingdog, Bright Data and Browserbase' : 'Bright Data and Browserbase'}.`;
  const lines = [headline, bd.text, bb.text, ...prepaidLines(days, today)];
  const text = lines.join('\n\n');
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:16px;line-height:1.5;color:#1f2937;max-width:560px;">${lines.map((l, i) => `<p style="margin:0 0 14px;${i === 0 ? 'font-weight:600;' : ''}">${esc(l)}</p>`).join('')}<p style="margin:18px 0 0;color:#6b7280;font-size:14px;">Billed numbers from the daily provider ledger, newest day ${esc(days[days.length - 1].day)}.</p></div>`;
  return { subject: `[BWSC] Scraper cost: ${usd(total)} a month`, text, html, totalMonthly: total };
}

module.exports = { buildWeeklyScraperCostEmail, SCRAPINGBEE_NEW_USAGE_CREDITS, SCRAPINGDOG_PLAN, SCRAPINGDOG_NEXT_DOWN };
