// Pure half of data/audit/exclusion-daily-totals.json: the writer's prune and
// layout (rebuild-exclusion-audit.js) and the day-level merge. No fs, so the
// merge registry can require it without widening the safe-form require graph.
'use strict';

const DAILY_TOTALS_KEEP_DAYS = 15;

// Latest run of a day wins; days older than keepDays are pruned.
function mergeDailyTotals(existing, day, totals, keepDays = DAILY_TOTALS_KEEP_DAYS) {
  const days = { ...((existing && existing.days) || {}), [day]: totals };
  const kept = Object.keys(days).sort().slice(-keepDays);
  return { days: Object.fromEntries(kept.map((d) => [d, days[d]])) };
}

// One day per line: small diffs, and two bots touching different days never
// share a hunk when push-with-retry rebases.
function serializeDailyTotals(doc) {
  const days = Object.keys(doc.days).sort();
  const lines = days.map((d, i) => `    ${JSON.stringify(d)}: ${JSON.stringify(doc.days[d])}${i < days.length - 1 ? ',' : ''}`);
  return `{\n  "days": {\n${lines.join('\n')}${lines.length ? '\n' : ''}  }\n}\n`;
}

// Ours wins a shared day; every other day from either side is kept. With a base
// (the API push fallback and the registry autostash merge, BRO-9916), a day we
// did not change since base takes theirs.
function mergeDays(ours, theirs, base) {
  if (!ours || !theirs) return ours || theirs;
  const was = (base && base.days) || {};
  let doc = { days: { ...theirs.days } };
  for (const day of Object.keys(ours.days || {}).sort()) {
    const untouched = day in doc.days && day in was && JSON.stringify(ours.days[day]) === JSON.stringify(was[day]);
    if (!untouched) doc = mergeDailyTotals(doc, day, ours.days[day]);
  }
  return doc;
}

/** core-data-merge-registry.js shape. */
function mergeDailyTotalsFile(ours, theirs, base) {
  return { merged: mergeDays(ours, theirs, base), stats: {} };
}

module.exports = { DAILY_TOTALS_KEEP_DAYS, mergeDailyTotals, serializeDailyTotals, mergeDays, mergeDailyTotalsFile };
