#!/usr/bin/env node
'use strict';
// BRO-9066 / BRO-9201: resolve "Landing blocked ... on land/<ref>" alerts whose
// ref will never land: deleted from origin, or left behind after its Linear card
// finished, or its work is proven on main through another ref (BRO-9774).
// Default is a dry run; --apply
// resolves through owner-alert-router.resolveCondition. Runs from
// sweep-resolved-alert-cards.js --apply in the daily health job.
//   node scripts/resolve-abandoned-land-alerts.js [--apply]
const path = require('path');
const { spawnSync } = require('child_process');
const { hasHelpFlag } = require('./lib/cli-help.js');
if (hasHelpFlag(process.argv.slice(2))) { console.log('Usage: node scripts/resolve-abandoned-land-alerts.js [--apply]'); process.exit(0); }
const { openLandAlerts, decideLandAlert } = require('./lib/abandoned-land-alert-resolve.js');
const { checkLandAlertWorkOnMain } = require('./lib/land-alert-work-on-main.js');
const ROOT = path.resolve(__dirname, '..');
const LEDGER = path.join(ROOT, 'data/audit/alert-ledger.json');
// The router writes its own per-machine ledger off CI; this sweep owns the tracked one.
if (!process.env.ALERT_LEDGER_PATH) process.env.ALERT_LEDGER_PATH = LEDGER;

function remoteLandRefs() {
  const r = spawnSync('git', ['ls-remote', '--heads', 'origin', 'refs/heads/land/*'], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
  if (r.status !== 0) { console.log(`git ls-remote failed (exit ${r.status}); resolving nothing`); return null; }
  const refs = new Set(String(r.stdout).split('\n').map(l => l.split('\t')[1]).filter(Boolean).map(s => s.replace(/^refs\/heads\//, '')));
  // An empty list is far likelier a bad remote or proxy reply than "no land refs at all": never read it as "every ref gone".
  if (!refs.size) { console.log('git ls-remote listed no land/ refs; resolving nothing'); return null; }
  return refs;
}

// BRO-9555: branch -> landed time, newest per branch, from land.yml's ledger.
// card-landings.readLandings prefers origin/main's copy (the job's checkout can be
// behind a land that finished since). Any read error only disables this check.
function landedBranchTimes() {
  const out = new Map();
  let rows = [];
  try { rows = require('./lib/card-landings.js').readLandings(ROOT) || []; }
  catch (err) { console.log(`landings ledger unreadable (${err.message}); superseded-ref check skipped`); return out; }
  if (!rows.length) console.log('landings ledger empty or unavailable; superseded-ref check skipped');
  for (const r of rows) if (r && typeof r.branch === 'string' && r.ts) out.set(r.branch, r.ts);
  return out;
}

async function main() {
  const apply = process.argv.includes('--apply');
  // Read through the router so the rows decided on are the rows it writes (ALERT_LEDGER_PATH).
  const router = require('./lib/owner-alert-router.js');
  const ledger = router.loadLedger();
  const alerts = openLandAlerts(ledger.conditions);
  const remoteRefs = remoteLandRefs();
  const landedBranches = landedBranchTimes();
  const now = Date.now();
  let linear = null;
  try { if (process.env.LINEAR_API_KEY) linear = require('./lib/linear-client.js'); } catch { linear = null; }
  const cardState = new Map();
  let resolved = 0, kept = 0, failedWrite = 0;
  for (const a of alerts) {
    let cardStateType = null;
    // Only a live ref needs its card read; a gone ref decides on its own.
    if (remoteRefs && remoteRefs.has(a.ref) && a.card && linear) {
      if (!cardState.has(a.card)) {
        try { const issue = await linear.getIssue(a.card); cardState.set(a.card, issue && issue.state ? issue.state.type : null); }
        catch (err) { console.log(`could not read ${a.card}: ${err.message}`); cardState.set(a.card, null); }
      }
      cardStateType = cardState.get(a.card);
    }
    const context = { remoteRefs, cardStateType, now, landedBranches };
    let d = decideLandAlert(a, context);
    if (!d.resolve) {
      const workOnMain = checkLandAlertWorkOnMain(a, { remoteRefs, now, cwd: ROOT });
      d = decideLandAlert(a, { ...context, workOnMain });
    }
    if (!d.resolve) { kept++; console.log(`left open: ${a.ref} (${d.reason})`); continue; }
    if (apply) {
      // A land run may have re-fired this alert while the sweep looked things up: re-read before resolving.
      const fresh = router.loadLedger().conditions[a.key];
      if (!fresh || fresh.status !== 'open' || (fresh.lastSeen || fresh.firstSeen || null) !== a.lastSeen) { kept++; console.log(`left open: ${a.ref} (re-fired or changed during the sweep)`); continue; }
      if (!router.resolveCondition(a.key, { reason: `${d.reason} (BRO-9066)` })) { failedWrite++; console.log(`resolve failed to persist: ${a.key}`); continue; }
    }
    resolved++;
    console.log(`${apply ? 'resolved' : 'would resolve'}: ${a.ref} (${d.reason})`);
  }
  if (failedWrite) process.exitCode = 1;
  console.log(`resolve-abandoned-land-alerts: ${resolved} ${apply ? 'resolved' : 'resolvable'}, ${kept} left open, ${failedWrite} failed to persist${linear ? '' : ' (no Linear key: finished-card check skipped)'}`);
}

main().catch(err => { console.error(err.stack || err.message); process.exit(1); });
