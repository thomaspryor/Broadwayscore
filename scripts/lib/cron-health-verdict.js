'use strict';
// Pure verdict for one "Cron: <name>" health row (extracted from
// scripts/health-check.js checkCronHealth so it can be tested).
//
// Why this exists: high-churn workflows (Rebuild Reviews, Collect Review Texts,
// LLM Ensemble Score) run dozens of times a day, and the daily digest runs at
// ~10:30 UTC, the same minute two of them fire on schedule. Reading only the
// newest run meant "Last run still running" whenever the digest caught one
// mid-flight, which the owner email rendered as "job is not running on time"
// even with a green run minutes earlier. An in-flight head run with a success
// inside the freshness window is a healthy cron.

/**
 * @param {Array<{createdAt:string, conclusion:(string|null)}>} runs newest first
 * @param {{name:string, maxHours:number, livenessOnly?:boolean}} cron
 * @param {(iso:string)=>number} hoursAgo
 * @param {(h:number)=>string} formatAge
 */
function cronHealthVerdict(runs, cron, hoursAgo, formatAge) {
  const { name, maxHours, livenessOnly } = cron;
  const rowName = `Cron: ${name}`;
  if (!runs || !runs.length) {
    return { name: rowName, status: 'warn', message: 'No runs found' };
  }
  const run = runs[0];
  const age = hoursAgo(run.createdAt);
  if (age > maxHours) {
    return { name: rowName, status: 'error', message: `Last run ${formatAge(age)} ago (max ${maxHours}h). Conclusion: ${run.conclusion || 'still running'}`, hint: 'Check Actions tab — workflow may be disabled' };
  }
  if (livenessOnly && run.conclusion) {
    return { name: rowName, status: 'pass', message: `${formatAge(age)} ago, ran (${run.conclusion}; liveness-only check)` };
  }
  if (run.conclusion === 'success') {
    return { name: rowName, status: 'pass', message: `${formatAge(age)} ago, success` };
  }
  const recentSuccess = runs.find(r => r.conclusion === 'success' && hoursAgo(r.createdAt) <= maxHours);
  if (!run.conclusion) {
    // Lean only on the latest FINISHED run (cancel-cascade casualties skipped):
    // [in progress, failure, success] must not pass, or an active retry would
    // hide the failure it is retrying.
    const lastFinished = runs.find(r => r.conclusion && r.conclusion !== 'cancelled');
    if (lastFinished && lastFinished.conclusion === 'success' && hoursAgo(lastFinished.createdAt) <= maxHours) {
      return { name: rowName, status: 'pass', message: `${formatAge(hoursAgo(lastFinished.createdAt))} ago, success (newest run in progress)` };
    }
    // In flight with no recent success to lean on: not proof of a problem,
    // stays at baseline urgency (not the fix-now `Cron failed:` name).
    return { name: rowName, status: 'warn', message: `Last run still running (started ${formatAge(age)} ago)` };
  }
  if (recentSuccess) {
    return { name: rowName, status: 'pass', message: `${formatAge(hoursAgo(recentSuccess.createdAt))} ago, success (newest run ${run.conclusion} — superseded, not a failure)` };
  }
  return { name: `Cron failed: ${name}`, status: 'warn', message: `Last run inconclusive: ${run.conclusion} (${formatAge(age)} ago), no success in ${maxHours}h` };
}

/**
 * True when a full page of newest runs holds no run that ended on its own, only
 * ones still going or cancelled by a newer one. Such a page can't tell a busy
 * job from a broken one, so the caller must read further back. On Jan 1 2027
 * Rebuild Reviews was cancelled by newer data four times in 20 minutes, the
 * green run 20 minutes before that fell off a 5-run page, and the email said
 * the job was not running on time (BRO-10359).
 *
 * @param {Array<{conclusion:(string|null)}>} runs
 * @param {number} pageSize how many were asked for
 */
function needsOlderRuns(runs, pageSize) {
  return runs.length >= pageSize && !runs.some(r => r.conclusion && r.conclusion !== 'cancelled');
}

/**
 * ": Sentry, Vercel" for the services the last failed secrets check named, or
 * ''. check-secrets-health.js files its alert under `secrets-health:A+B` and
 * closes it when the check passes, so the open alert names what is refused.
 *
 * @param {{conditions?:Object<string,{status?:string}>}} ledger alert ledger
 */
function refusedServicesSuffix(ledger) {
  const open = Object.entries((ledger && ledger.conditions) || {})
    .filter(([k, v]) => k.startsWith('secrets-health:') && v && v.status === 'open')
    .sort((a, b) => String(b[1].lastSeen || '').localeCompare(String(a[1].lastSeen || '')));
  return open.length ? `: ${open[0][0].slice('secrets-health:'.length).split('+').join(', ')}` : '';
}

module.exports = { cronHealthVerdict, needsOlderRuns, refusedServicesSuffix };
