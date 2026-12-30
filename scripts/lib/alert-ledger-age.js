'use strict';

// How old an alert ledger is. Split from earliest-pass.js (BRO-8881) so a script that
// only needs this does not load the alert router and the secrets it reads.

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

module.exports = { LEDGER_MAX_AGE_H, ts, activityOf, newestActivity, ledgerIsStale };
