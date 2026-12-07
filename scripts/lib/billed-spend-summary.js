'use strict';
/**
 * Billed provider spend from data/audit/provider-spend-daily.jsonl (BRO-8920).
 * The log-sample section of measure-scraper-usage.js is a traffic sample, not a bill (it once said Bright Data cost
 * ~$1.50/mo against ~$105/mo of real billing), so the readout leads with these ledger numbers.
 * Bright Data and Browserbase carry a billed `cost` per day. Scrapingdog and ScrapingBee are prepaid plans: the ledger
 * has `dayCredits`, shown as credits (the plan is a flat prepaid fee, so a per-call dollar figure would mislead).
 * Monthly run-rate divides by the days that carry a number, never a flat 30, so a short ledger is not understated.
 */
const fs = require('fs');
const path = require('path');
const { usdFor } = require('./provider-pricing');

const DEFAULT_FILE = path.join(__dirname, '..', '..', 'data', 'audit', 'provider-spend-daily.jsonl');
const PROVIDERS = ['brightdata', 'browserbase', 'scrapingdog', 'scrapingbee'];
const PREPAID = new Set(['scrapingdog', 'scrapingbee']);

/** Rows sorted by day; a day written twice keeps the later row. */
function readDays(file = DEFAULT_FILE) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const byDay = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const d = JSON.parse(line); if (d && d.day && d.providers) byDay.set(d.day, d); } catch { /* skip a torn line */ }
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}

function dayUsd(provider, entry) {
  if (!entry || entry.status === 'baseline') return null;
  if (PREPAID.has(provider)) return typeof entry.dayCredits === 'number' ? usdFor(provider, entry.dayCredits) : null;
  return typeof entry.cost === 'number' ? entry.cost : null;
}

/** Sum of the last `n` calendar rows that carry a number for this provider. */
function windowTotal(days, provider, n) {
  let total = 0; let counted = 0;
  for (const d of days.slice(-n)) { const v = dayUsd(provider, d.providers[provider]); if (v !== null) { total += v; counted++; } }
  return { total, counted };
}

function windowCredits(days, provider, n) {
  let c = 0;
  for (const d of days.slice(-n)) { const e = d.providers[provider]; if (e && e.status !== 'baseline' && typeof e.dayCredits === 'number') c += e.dayCredits; }
  return c;
}

function summarize(days) {
  const out = { newestDay: days.length ? days[days.length - 1].day : null, providers: {} };
  for (const p of PROVIDERS) {
    const w7 = windowTotal(days, p, 7); const w30 = windowTotal(days, p, 30);
    const perDay = w30.counted ? w30.total / w30.counted : 0;
    out.providers[p] = { last7: w7.total, last7Days: w7.counted, last30: w30.total, last30Days: w30.counted, perDay7: w7.counted ? w7.total / w7.counted : 0, perDay30: perDay, monthly: perDay * 30, prepaid: PREPAID.has(p), credits7: windowCredits(days, p, 7), credits30: windowCredits(days, p, 30) };
  }
  return out;
}

function formatSummary(summary) {
  const usd = (n) => `$${n.toFixed(2)}`;
  const lines = [`Billed spend (data/audit/provider-spend-daily.jsonl, newest day ${summary.newestDay || 'none'})`, ''];
  lines.push('Provider           Last 7d       Last 30d   Run-rate/mo');
  for (const p of PROVIDERS) {
    const s = summary.providers[p];
    if (s.prepaid) {
      lines.push(`${p.padEnd(13)} ${(s.credits7.toLocaleString('en-US') + ' cr').padStart(12)}   ${(s.credits30.toLocaleString('en-US') + ' cr').padStart(12)}   prepaid plan, billed flat (no per-call cost)`);
      continue;
    }
    lines.push(`${p.padEnd(13)} ${usd(s.last7).padStart(12)}   ${usd(s.last30).padStart(12)}   ${usd(s.monthly).padStart(10)}`);
  }
  return lines.join('\n');
}

module.exports = { readDays, dayUsd, windowTotal, summarize, formatSummary, DEFAULT_FILE };
