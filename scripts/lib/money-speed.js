'use strict';
/**
 * BRO-9171: money-news speed report rules. For each ledger entry (a fact an article gave us), how many days
 * passed between the article's date and the day the figure showed up in commercial.json.
 * Pure functions; scripts/money-speed-report.js does the I/O.
 */
const DAY = 86400000;
const ALERT_HOURS = 48;

function parseTs(v) {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/** Does commercial record `rec` carry the value the article gave us for `field`? */
function factOnSite(rec, field, claimed) {
  if (!rec || claimed == null) return false;
  const have = rec[field];
  if (have == null) return false;
  if (typeof claimed === 'number') return Math.abs(Number(have) - claimed) <= Math.max(1, claimed * 0.02);
  return String(have) === String(claimed);
}

/**
 * entries: ledger entries {slug,url,fields:{field:value}|[field],sourceDate,detectedAt,onSiteAt}
 * Returns {rows, newlyOnSite, alerts}. `now` is ms. An entry still off the site past ALERT_HOURS from its
 * source date is an alert; one that landed late is reported with its measured lag.
 */
function evaluate(entries, commercial, now = Date.now()) {
  const rows = []; const alerts = []; const newlyOnSite = [];
  for (const e of entries || []) {
    const src = parseTs(e.sourceDate) ?? parseTs(e.detectedAt);
    if (src == null) continue;
    const fields = Array.isArray(e.fields) ? Object.fromEntries(e.fields.map(f => [f, undefined])) : (e.fields || {});
    const rec = commercial && commercial[e.slug];
    const names = Object.keys(fields);
    let onSiteAt = parseTs(e.onSiteAt);
    // Entries that only record field names (no claimed value) count as on site once the field is filled.
    const live = names.length > 0 && names.every(f => fields[f] === undefined ? (rec && rec[f] != null) : factOnSite(rec, f, fields[f]));
    if (onSiteAt == null && live) { onSiteAt = now; newlyOnSite.push(e); }
    const end = onSiteAt ?? now;
    const hours = Math.round(((end - src) / 3600000) * 10) / 10;
    const row = { slug: e.slug, url: e.url, fields: names, sourceDate: e.sourceDate || null, onSite: onSiteAt != null, hours, days: Math.round((hours / 24) * 10) / 10 };
    rows.push(row);
    if (hours > ALERT_HOURS) alerts.push(row);
  }
  return { rows, newlyOnSite, alerts };
}

/** A fact older than this (from its source date) drops off the alert card: it was rejected or is no longer news. */
const ALERT_WINDOW_DAYS = 14;

/**
 * BRO-9377: rows for the daily alert card. Only facts still NOT on the site past ALERT_HOURS and whose source date
 * is within ALERT_WINDOW_DAYS; a fact that landed late is reported in the table but needs no one now. Each row is
 * ids and numbers only (audit-alert clamps it).
 */
function speedAlertRows(alerts) {
  return (alerts || [])
    .filter((a) => !a.onSite && a.hours <= ALERT_WINDOW_DAYS * 24)
    .map((a) => `${a.slug} [${a.fields.join(',')}] not on the site ${a.hours}h after its source date${a.url ? ` (${a.url})` : ''}`);
}

module.exports = { evaluate, factOnSite, speedAlertRows, ALERT_HOURS, ALERT_WINDOW_DAYS, DAY };
