'use strict';

const { rowMatchKey } = require('./health-row-check-cmd.js');
const { rootCauseIssueNumber } = require('./feedback-rootcause-cases.js');
const { digestKeyMatchesTitle, DIGEST_PREFIX } = require('./digest-condition-title.js');
// No recent ledger activity means quiet cannot be trusted.
const LEDGER_MAX_AGE_H = 48;

function ts(v) {
  const t = Date.parse(v || '');
  return Number.isFinite(t) ? t : NaN;
}

function activityOf(entry) {
  return Math.max(ts(entry && entry.lastSeen) || 0, ts(entry && entry.resolvedAt) || 0);
}

function newestActivity(ledgers) {
  return Math.max(0, ...ledgers.flatMap(l => Object.values(l.conditions).map(activityOf)));
}

function ledgerIsStale(ledgers, nowMs) {
  const newest = newestActivity(ledgers);
  return !newest || (nowMs - newest) / 36e5 > LEDGER_MAX_AGE_H;
}

/**
 * Ledger rows `key` answers to: Map<ledgerKey, {entry, path}>, the most
 * recently active entry per ledger key across ledgers.
 * "Dispatch a fix" links from the morning digest carry a synthetic
 * `digest-needs-you:<title>` key that no router ever writes to the ledger, so
 * the check could never pass for them (BRO-6208). Such a key also matches
 * every ledger row whose title is that digest line's title, with or without
 * the router's resurface/escalation decoration (BRO-7685).
 */
function matchingRows(ledgers, key) {
  const target = rowMatchKey(key);
  const isDigestKey = key.startsWith(DIGEST_PREFIX);
  const byKey = new Map();
  for (const l of ledgers) {
    for (const [k, entry] of Object.entries(l.conditions)) {
      const titleHit = isDigestKey && entry && digestKeyMatchesTitle(key, entry.title);
      if (rowMatchKey(k) !== target && !titleHit) continue;
      const prev = byKey.get(k);
      if (!prev || activityOf(entry) > activityOf(prev.entry)) byKey.set(k, { entry, path: l.path });
    }
  }
  return byKey;
}

function defaultQuietHoursFor(key) {
  return require('./owner-alert-router.js').absenceQuietHoursFor(key);
}

// BRO-6867: families with no absence rule that ARE resolved explicitly, by a
// scheduled job that re-evaluates them every run (route-cost-report-alerts.js
// resolves every scraper-cost-report key whose red line is clear). Waiting
// does make these pass: at the next run after lastSeen. Without this the probe
// said "never" for them, and RECHECK-AFTER stamps on the report's own Monday
// failed every time (the report fires ~9-12h after its 14:00 UTC cron, so a
// Monday recheck still reads last week's row: BRO-6866/6867 on 2026-11-30).
// periodHours is owned by the job's module; slackHours covers start-time jitter
// (the report starts 8-12h after its cron, so run-to-run spread is up to ~4h,
// plus the run's own length).
const costReport = require('./cost-report-alerts.js');
const SCHEDULED_RESOLVERS = [
  { keys: costReport.CARD_KEYS, periodHours: costReport.RESOLVE_CADENCE_HOURS, slackHours: 12, by: 'the weekly Scraper Cost Report (scraper-cost-report.yml)' },
];

function scheduledResolverFor(key) {
  return SCHEDULED_RESOLVERS.find(({ keys }) => keys.includes(key)) || null;
}

/**
 * BRO-8426: the earliest moment this check can pass for `key`, so a
 * RECHECK-AFTER stamp is not set before it (BRO-7437 and BRO-7669 were
 * stamped days before their checks could go green). A lower bound: an open
 * row also needs the router's absence sweep to run (and any linked tracker to
 * be Done) before it reads resolved.
 * @returns {null | { atMs: number|null, never?: true (legacy, not set by earliestPass), why: string }}
 *   null = no future window known (passes on today's data, or cannot tell).
 */
function earliestPass(ledgers, key, nowMs = Date.now(), { replay = null, quietHoursFor = defaultQuietHoursFor } = {}) {
  if (rootCauseIssueNumber(key) != null) return null;
  // A replay that decides answers on today's data: no window to wait out.
  if (replay && replay(key)) return null;
  if (ledgerIsStale(ledgers, nowMs)) return null;
  let latest = null;
  let unknown = null;
  for (const [k, { entry }] of matchingRows(ledgers, key)) {
    if (!entry || entry.status !== 'open') continue;
    const lastSeen = ts(entry.lastSeen);
    if (!Number.isFinite(lastSeen)) continue;
    const quietHours = quietHoursFor(k);
    const scheduled = quietHours == null ? scheduledResolverFor(k) : null;
    if (scheduled) {
      const atMs = lastSeen + (scheduled.periodHours + scheduled.slackHours) * 36e5;
      if (!latest || atMs > latest.atMs) latest = { atMs, why: `"${k}" last fired ${entry.lastSeen}; ${scheduled.by} re-evaluates it every ${scheduled.periodHours}h, so it can read resolved no sooner than the next run, and only if that run sees it clear (allow ${scheduled.slackHours}h for start-time jitter)` };
      continue;
    }
    if (quietHours == null) {
      // Keep scanning: a sibling row's known window is a real lower bound and must not be dropped.
      unknown = unknown || { atMs: null, why: `"${k}" is open and needs an explicit resolve; producer cadence is unknown, so no earliest pass time is known` };
      continue;
    }
    const atMs = lastSeen + quietHours * 36e5;
    if (!latest || atMs > latest.atMs) latest = { atMs, why: `"${k}" last fired ${entry.lastSeen}; the router resolves it no earlier than ${quietHours}h after that` };
  }
  if (latest && latest.atMs > nowMs) return latest;
  return unknown;
}

module.exports = { earliestPass, matchingRows, ledgerIsStale, newestActivity, ts, LEDGER_MAX_AGE_H };
