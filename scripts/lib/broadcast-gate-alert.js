'use strict';

/**
 * Owner alert for a blocked opening-night broadcast gate (checklist_gate and
 * drift_gate in .github/workflows/opening-night-broadcast.yml).
 *
 * BRO-2816: both gates used to process.exit(1) after alerting, which failed the
 * step and silently skipped every later step lacking always() (the BRO-2815
 * overdue pager was one casualty). They now follow orphan_gate's pattern: once
 * the owner is informed, write `blocked=true` as a step output and exit 0; the
 * "Create broadcast draft" step checks that output instead.
 *
 * Exit 1 is kept for ONE case: the alert could not be confirmed delivered
 * (routeAlert threw, or a 'human' page was not delivered). The failed step is
 * what lets the job's generic "Notify on failure" fallback email the owner, so
 * a real block never goes unreported (codex adversarial review 2026-07-23).
 *
 * BRO-7607: the workflow now writes blocked/refresh_blocked itself (scoped by
 * scripts/lib/broadcast-gate-scope.js) and calls this with GITHUB_OUTPUT unset,
 * so from the workflow this only reports; its exit code still marks an
 * unconfirmed alert. The output-file writes remain for direct callers/tests.
 *
 * CLI (from the workflow):
 *   BREACHED_LIST=a,b GITHUB_OUTPUT= node scripts/lib/broadcast-gate-alert.js <checklist|drift>
 */

const fs = require('fs');
const path = require('path');

/** Show titles for a comma list of show ids; the owner never sees slugs (BRO-7297). */
function showTitles(breachedList, { readShows } = {}) {
  const ids = String(breachedList || '').split(',').filter(Boolean);
  if (!ids.length) return 'unknown';
  let byId = {};
  try {
    const data = readShows ? readShows() : JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'data', 'shows.json'), 'utf8'));
    byId = Object.fromEntries(((data && data.shows) || []).map((x) => [x.id, x.title]));
  } catch { /* fall back to ids */ }
  return ids.map((id) => byId[id] || id).join(', ');
}

const GATES = {
  checklist: {
    title: 'Opening-night email draft on hold: a quality check flagged a review',
    description: 'The opening-night email draft is on hold because the automatic quality check flagged at least one review (for example, a review of a different production). Nothing is sent while it is on hold. If the draft has not been made by 10am ET the day after opening, it is made anyway then and you get an email listing which reviews to check before you press Send.',
  },
  drift: {
    title: 'Opening-night email draft on hold: some scored reviews are not on the site yet',
    description: 'The opening-night email draft is on hold because some scored reviews have not reached the site yet, so the score would be off. This usually clears on the next site update. If the draft has not been made by 10am ET the day after opening, it is made anyway then and you get an email saying what to check before you press Send.',
  },
};

/**
 * 'silent' (already alerted within the 24h cooldown) and 'digest' (the
 * page-worthy gate, card #611, downgraded it; the owner sees it next morning)
 * both count as informed, as does a delivered 'human' page.
 */
function isOwnerInformed(result) {
  if (!result) return false;
  return result.action === 'silent' || result.action === 'digest'
    || (result.action === 'human' && !!result.delivered)
    // BRO-8005: a repeating page-gated alert gets promoted digest -> 'auto' and files a
    // Linear tracker. A filed tracker (dispatchOk) means the owner is informed.
    || (result.action === 'auto' && result.dispatchOk === true);
}

/**
 * Routes the blocked-gate alert and returns { informed, action }.
 * The conditionKey uses the caller's breached list as given; the workflow
 * sorts it so the same set always collapses to one key.
 */
async function alertGateBlocked(gate, breachedList, { routeAlertFn, readShows } = {}) {
  const cfg = GATES[gate];
  if (!cfg) throw new Error(`unknown broadcast gate "${gate}" (expected ${Object.keys(GATES).join('|')})`);
  const routeAlert = routeAlertFn || require('./owner-alert-router').routeAlert;
  const list = breachedList || 'unknown';
  const result = await routeAlert({
    conditionKey: `broadcast-gate:${gate}:${list}`,
    title: cfg.title,
    description: cfg.description,
    severity: 'error',
    disposition: 'human',
    cooldownHours: 24,
    subjectLabel: '',
    fields: [{ name: 'Show', value: showTitles(breachedList, { readShows }) }],
  });
  // A page-worthy downgrade to 'digest' counts as informed (see isOwnerInformed).
  return { informed: isOwnerInformed(result), action: result && result.action };
}

/**
 * Full CLI behavior, injectable for tests: writes the step output and returns
 * the exit code (0 = informed and blocked, 1 = delivery unconfirmed).
 */
async function runGateAlert(gate, breachedList, { routeAlertFn, outputFile, log = console } = {}) {
  let informed = false;
  try {
    ({ informed } = await alertGateBlocked(gate, breachedList, { routeAlertFn }));
  } catch (e) {
    log.error(`::warning::${gate} gate alert threw: ${e && e.message}`);
  }
  if (informed) {
    if (outputFile) fs.appendFileSync(outputFile, 'blocked=true\n');
    return 0;
  }
  log.error('::warning::Alert delivery unconfirmed — failing the step so the generic fallback notifier emails the owner');
  if (outputFile) fs.appendFileSync(outputFile, 'blocked=false\n');
  return 1;
}

/**
 * BRO-8004: close the per-show alert condition once the gate passes for it. The
 * gate raised `broadcast-gate:<gate>:<showId>` when it blocked, but nothing ever
 * resolved it after the cause was fixed, so the ledger kept it open forever
 * ("open but quiet", check-alert-condition-absent exit 3) and the auto-filed card
 * could never verify. Only single-show keys are resolved: a multi-show breach keys
 * on the sorted list, and each show passing later clears its own key.
 * Returns the ids actually resolved. Never throws (the gate must not fail on this).
 */
function resolveGatePassed(gate, passedList, { resolveFn, log = console } = {}) {
  if (!GATES[gate]) throw new Error(`unknown broadcast gate "${gate}" (expected ${Object.keys(GATES).join('|')})`);
  const ids = String(passedList || '').split(',').map((x) => x.trim()).filter(Boolean);
  const resolve = resolveFn || require('./owner-alert-router').resolveCondition;
  const resolved = [];
  for (const id of ids) {
    try {
      if (resolve(`broadcast-gate:${gate}:${id}`, { reason: `${gate} gate passed for ${id}` })) resolved.push(id);
    } catch (e) {
      log.error(`::warning::could not resolve ${gate} gate alert for ${id}: ${e && e.message}`);
    }
  }
  return resolved;
}

module.exports = { GATES, isOwnerInformed, alertGateBlocked, runGateAlert, resolveGatePassed, showTitles };

if (require.main === module && process.argv[2] === 'resolve') {
  const resolved = resolveGatePassed(process.argv[3], process.env.PASSED_LIST);
  console.log(`resolved ${process.argv[3]} gate alert(s): ${resolved.join(',') || 'none open'}`);
} else if (require.main === module) {
  runGateAlert(process.argv[2], process.env.BREACHED_LIST, { outputFile: process.env.GITHUB_OUTPUT })
    .then((code) => { process.exitCode = code; });
}
