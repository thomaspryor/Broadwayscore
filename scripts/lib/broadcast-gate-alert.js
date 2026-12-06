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
 * BRO-8004: close the per-gate alert conditions once the gate passes. The gate raises
 * `broadcast-gate:<gate>:<sorted show list>` when it blocks and nothing ever resolved it
 * after the cause was fixed, so the ledger kept it open forever ("open but quiet",
 * check-alert-condition-absent exit 3) and the auto-filed card could never verify.
 * Current shows that are breached, overridden or unverified still block resolution.
 * Shows no longer in the gate set have aged out. An unknown key can close only
 * when the entire current gate set is clear. An empty gate set proves nothing.
 * Returns the keys resolved. Never throws:
 * the gate must not fail on this.
 */
function resolveGatePassed(gate, { gateShows = '', breached = '', overridden = '', unverified = '' } = {}, { resolveFn, openKeysFn, log = console } = {}) {
  if (!GATES[gate]) throw new Error(`unknown broadcast gate "${gate}" (expected ${Object.keys(GATES).join('|')})`);
  const csv = (x) => String(x || '').split(',').map((v) => v.trim()).filter(Boolean);
  const blocked = new Set([...csv(breached), ...csv(overridden), ...csv(unverified)]);
  const current = new Set(csv(gateShows));
  if (!current.size) return [];
  const prefix = `broadcast-gate:${gate}:`;
  const resolved = [];
  try {
    const router = resolveFn && openKeysFn ? null : require('./owner-alert-router');
    const resolve = resolveFn || router.resolveCondition;
    const openKeys = openKeysFn
      ? openKeysFn()
      : Object.entries((router.loadLedger() || {}).conditions || {}).filter(([, c]) => c && c.status === 'open').map(([k]) => k);
    for (const key of openKeys) {
      if (!key.startsWith(prefix)) continue;
      const ids = csv(key.slice(prefix.length));
      if (!ids.length || (ids.includes('unknown')
        ? blocked.size > 0
        : ids.some((id) => blocked.has(id)))) continue;
      if (resolve(key, { reason: `${gate} gate passed for ${ids.join(',')}` })) resolved.push(key);
    }
  } catch (e) {
    log.error(`::warning::could not resolve ${gate} gate alerts: ${e && e.message}`);
  }
  return resolved;
}

module.exports = { GATES, isOwnerInformed, alertGateBlocked, runGateAlert, resolveGatePassed, showTitles };

if (require.main === module && process.argv[2] === 'resolve') {
  const resolved = resolveGatePassed(process.argv[3], {
    gateShows: process.env.GATE_SHOWS, breached: process.env.BREACHED_LIST, overridden: process.env.OVERRIDDEN_LIST, unverified: process.env.UNVERIFIED_LIST,
  });
  console.log(`resolved ${process.argv[3]} gate alert(s): ${resolved.join(' ') || 'none open'}`);
} else if (require.main === module) {
  runGateAlert(process.argv[2], process.env.BREACHED_LIST, { outputFile: process.env.GITHUB_OUTPUT })
    .then((code) => { process.exitCode = code; });
}
