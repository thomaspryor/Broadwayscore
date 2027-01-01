/**
 * Which of our launchd jobs last ended in an error, and what to say about it (BRO-10500).
 *
 * launchd keeps each job's last exit status and tells nobody. A scheduled job that died could
 * only be noticed by its own code, so one that crashed early, or alerted once and went quiet,
 * stayed broken until someone read the log: the WSJ sign-in crash on 2027-01-01 had no alert,
 * and the Mail+ renewal failed 20 runs in a row after a single alert.
 *
 * checkout-sync-post.js reads `launchctl list` every 30 minutes and hands the result here.
 * The alert is a digest row first and a board card once the job has stayed failed for
 * FILE_AFTER_HOURS, longer than any daily job needs to recover by itself.
 */
'use strict';

const LABEL_RE = /^com\.(broadwayscore|broadwayscorecard|bwsc|tompryor)\.[\w.-]+$/;
const FILE_AFTER_HOURS = 26;

// Exits the job has already reported itself, by label. They raise nothing here, and clear
// nothing either: the same code can hide a second fault, and a card is no use for these.
const SELF_REPORTED_EXITS = {
  // 3 = a login needs the owner (emailed). It outranks another outlet's 1, which
  // renew-cookies.js alerts on by itself for as long as it lasts.
  'com.broadwayscore.cookie-renew': [3],
  // Checks that alert on what they find and then exit 1.
  'com.broadwayscore.claude-auth-health': [1],
  'com.broadwayscore.hook-liveness': [1],
  'com.broadwayscore.infra-gate-registration': [1],
  'com.broadwayscore.morning-digest': [1],
  'com.broadwayscore.worktree-gc-freshness': [1],
  'com.broadwayscore.xcode-toolchain': [1],
};

const conditionKey = (label) => `mac:job-failed:${label}`;

/**
 * @param {string} text `launchctl list` output: PID, Status, Label ("-" = not running)
 * @returns {{failed: {label:string, status:number}[], healthy: string[]}} our jobs only. In
 *   neither list: a job that is running now (its status is from the run before) and one whose
 *   exit is self-reported.
 */
function classifyJobs(text) {
  const failed = [];
  const healthy = [];
  for (const line of String(text || '').split('\n')) {
    const [pid, status, label] = line.trim().split(/\s+/);
    if (!label || !LABEL_RE.test(label) || pid !== '-' || !/^-?\d+$/.test(status)) continue;
    const code = Number(status);
    if (code === 0) healthy.push(label);
    else if (!(SELF_REPORTED_EXITS[label] || []).includes(code)) failed.push({ label, status: code });
  }
  return { failed, healthy };
}

/** After a reboot or reload a job lists status 0 before it has run at all; that is not a good run. */
const neverRan = (launchctlPrint) => /last exit code = \(never exited\)/.test(String(launchctlPrint || ''));

/** PURE. The routeAlert options for one failed job. A negative status is the signal that killed it. */
function failureAlert({ label, status }) {
  const how = status < 0 ? `was killed (signal ${-status})` : `ended with error ${status}`;
  return {
    conditionKey: conditionKey(label),
    title: `Mac job ${label.split('.').pop()} failed on its last run`,
    description: `MAC-ONLY. launchd job ${label} ${how} and has not had a good run since. Log path: StandardOutPath in scripts/launchd/${label}.plist. Find the cause, fix it, then run it once: launchctl kickstart gui/$(id -u)/${label}`,
    severity: 'warning',
    disposition: 'auto',
    deferFilingHours: FILE_AFTER_HOURS,
  };
}

module.exports = { classifyJobs, failureAlert, conditionKey, neverRan, SELF_REPORTED_EXITS, FILE_AFTER_HOURS };
