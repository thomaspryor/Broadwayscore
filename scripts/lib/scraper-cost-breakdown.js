'use strict';
/**
 * BRO-9733: the plain-English "where the money went" part of the Monday scraper cost email.
 * Replaces the old "Cost This Week" table, which summed log lines from only the last 5 runs of each workflow (it showed
 * Bright Data at $0.21 when the bill was $21, and ScrapingBee "credits" after it was switched off). This reads the
 * per-job daily totals (data/audit/scraper-spend-daily-agg.jsonl) and splits the BILLED week total across jobs by
 * their share of calls, so the parts add up to the bill. Pure: rows in, { text, html } out.
 */
const fs = require('fs');
const path = require('path');

const AGG_PATH = path.join(__dirname, '..', '..', 'data', 'audit', 'scraper-spend-daily-agg.jsonl');

// Plain names for the jobs that spend the most. Anything else falls back to its file name in words.
const JOB_NAMES = {
  'gather-reviews.js': 'the main review search',
  'opening-night-poller.js': 'the opening-night checker',
  'opening-night-lane.js': 'the opening-night checker',
  'discover-opening-night-reviews.js': 'the opening-night Google search',
  'audit-show-review-gap.js': 'the missing-review check',
  'collect-review-texts.js': 'the full-text collector',
  'ingest-review-from-url.js': 'single-review imports',
  'collect-outlet-reviews.js': 'the outlet review search',
  'recover-explicit-ratings.js': 'the star-rating recovery',
  'fetch-show-images-auto.js': 'poster lookups',
  'validate-show-venue.js': 'new-show checks',
  'outlet-listing-poller.js': 'outlet listing checks',
  'refresh-nyt-critics-picks.js': "the NYT Critic's Pick check",
  'replay-pending-bylines.js': 'critic-name lookups',
  'backfill-unknown-critics.js': 'critic-name lookups',
};
const jobName = (script) => JOB_NAMES[script] || String(script || 'other jobs').replace(/\.(m?js|ts)$/, '').replace(/[-_]/g, ' ');

function readAgg(file = AGG_PATH) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); if (r && typeof r === 'object' && typeof r.day === 'string') out.push(r); } catch { /* skip a torn line */ }
  }
  return out;
}

function addDays(day, n) { const t = new Date(`${day}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); }

/** Group one provider's rows in [fromDay, toDay] by plain job name. metric: 'calls' | 'credits'. */
function byJob(rows, provider, fromDay, toDay, metric) {
  const m = new Map(); let total = 0;
  for (const r of rows) {
    if (!r || r.provider !== provider || typeof r.day !== 'string' || r.day < fromDay || r.day > toDay) continue;
    const v = Number(r[metric]) || 0;
    if (!v) continue;
    const k = jobName(r.script);
    m.set(k, (m.get(k) || 0) + v); total += v;
  }
  return { total, jobs: [...m.entries()].sort((a, b) => b[1] - a[1]) };
}

const usd = (n) => (n < 1 ? `under $1` : `$${Math.round(n)}`);
const pct = (n) => `${Math.round(n * 100)}%`;
function listJoin(parts) { return parts.length <= 1 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`; }

/**
 * @param rows   scraper-spend-daily-agg rows
 * @param opts   { endDay: newest billed day (YYYY-MM-DD), bdBilled7: billed Bright Data $ for the same 7 days,
 *                 runs: { total, failed, cancelled } or null }
 */
function buildCostBreakdown(rows, { endDay, bdBilled7 = null, runs = null } = {}) {
  if (!endDay) return null;
  const fromDay = addDays(endDay, -6);
  const lines = [];

  const bd = byJob(rows, 'brightdata', fromDay, endDay, 'calls');
  if (bd.total > 0) {
    const top = bd.jobs.slice(0, 3).map(([name, calls]) => {
      const share = calls / bd.total;
      const amt = bdBilled7 != null ? bdBilled7 * share : null;
      return amt != null && amt >= 1 ? `${name} (about ${usd(amt)})` : `${name} (${pct(share)})`;
    });
    lines.push(`Bright Data${bdBilled7 != null && bdBilled7 >= 1 ? ` (${usd(bdBilled7)} this week)` : bdBilled7 != null ? ' (under $1 this week)' : ''} went mostly to ${listJoin(top)}. It charges for every page load, including ones that fail.`);
  }

  const sd = byJob(rows, 'scrapingdog', fromDay, endDay, 'credits');
  if (sd.total > 0) {
    const top = sd.jobs.slice(0, 3).map(([name, c]) => `${name} (${pct(c / sd.total)})`);
    lines.push(`Scrapingdog is a flat monthly fee, so extra use costs nothing until the plan runs out. Most of its credits went to ${listJoin(top)}.`);
  }

  const bb = byJob(rows, 'browserbase', fromDay, endDay, 'calls');
  if (bb.total > 0) {
    lines.push(`Browserbase, the costly browser for sites that block the others, was used mostly by ${listJoin(bb.jobs.slice(0, 2).map(([n]) => n))}.`);
  }

  if (runs && Number.isFinite(runs.total) && runs.total > 0) {
    const f = Number(runs.failed) || 0; const c = Number(runs.cancelled) || 0;
    let s = `The scraper jobs ran ${runs.total.toLocaleString('en-US')} times.`;
    s += f ? ` ${f} failed.` : ' None failed.';
    if (c) s += ` ${c} were cancelled (usually replaced by a newer run of the same job, sometimes a timeout).`;
    lines.push(s);
  }

  if (!lines.length) return null;
  const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = `<h3 style="font-size:15px;margin:20px 0 8px 0">Where it went this week</h3>${lines.map((l) => `<p style="margin:0 0 12px;font-size:15px;line-height:1.5">${esc(l)}</p>`).join('')}`;
  return { text: lines.join('\n\n'), html, lines };
}

module.exports = { buildCostBreakdown, readAgg, jobName, byJob };
