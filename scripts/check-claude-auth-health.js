#!/usr/bin/env node
/**
 * Local Claude OAuth token liveness probe (task #1076).
 *
 * Runs ONLY on the Mac, where the token lives — this is a launchd job
 * (scripts/launchd/com.broadwayscore.claude-auth-health.plist), not a
 * GitHub Action. CI's check-secrets-health.js probes api.anthropic.com with
 * an API KEY and is structurally incapable of seeing this Mac's OAuth token.
 *
 * `claude auth status` is deliberately NOT used to decide pass/fail — it
 * only reports the on-disk token's presence, not its server-side validity.
 * On 2026-08-05 the token was revoked server-side and `claude auth status`
 * reported {loggedIn: true} for the entire outage. The only real check is a
 * live API call, which is what preflightAuth() (scripts/lib/claude-cli.js)
 * already does for cmux-launch.js's own auth gate — reusing it here means
 * this health check reports exactly what a real launch attempt would see.
 *
 * On failure: a real auth rejection ('claude-auth:revoked') pages
 * immediately via routeAlert's page-worthy allowlist (category 2 —
 * opening-night pipeline dead). Spawn starvation / spawn errors
 * ('claude-spawn-starved' / 'claude-spawn-error') route to the morning digest
 * only (BRO-4141: an overloaded Mac is not something the owner can act on).
 *
 * A failed probe is re-run once after 45s (probeWithConfirm) and only pages if
 * both attempts fail — the 2026-10-21 09:00 ET run paged "log in again" on one
 * transient empty reply while every other run that day was healthy.
 */
'use strict';

require('./lib/mac-only-check').exitOffMac(module, { ownHelp: true });
require('./lib/llm-usage-install'); // LLM spend meter, before any client is built (BRO-5043)

const path = require('path');
const { spawnSync } = require('child_process');

// Under launchd, process.env carries ONLY the plist's EnvironmentVariables
// block (PATH) — no .env, no login shell (same root cause as task #713,
// documented at the top of scripts/lib/claude-cli.js). Without this, a real
// alert built below would fail to email: RESEND_API_KEY/OWNER_EMAIL are only
// in .env, and routeAlert()'s sendAlert() would silently no-op — the exact
// "detector exists but nobody gets told" failure this card is about. Mirrors
// opening-night-monitor-launch.js's identical preamble line.
require('./lib/load-env.js').loadEnv(path.join(__dirname, '..'));

const { preflightAuth } = require('./lib/claude-cli.js');
const { probeWithConfirm, evaluateAuthHealth, buildAlertPayload, buildBillingFallbackAlertPayload } = require('./lib/claude-auth-health.js');
const { hasHelpFlag } = require('./lib/cli-help.js');

// Best-effort only — never allowed to affect the pass/fail verdict (see file
// header). Failure here just means the alert body's status note is omitted.
function getAuthStatus() {
  try {
    const r = spawnSync('claude', ['auth', 'status', '--json'], { encoding: 'utf8', timeout: 15000 });
    if (r.status !== 0 || !r.stdout) return null;
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

const USAGE = `check-claude-auth-health.js — is this Mac's Claude OAuth token
actually usable? (task #1076)

Usage:
  node scripts/check-claude-auth-health.js   run the live probe
  --help, -h                                 show this message, do nothing else

Makes a REAL API call via preflightAuth() — \`claude auth status\` reports the
on-disk token, not its server-side validity, and said {loggedIn:true} through
the entire 2026-08-05 revocation. Exits 1 on failure; pages the owner only
when auth is actually rejected (starvation/spawn errors go to the digest).
`;

async function main(argv = process.argv.slice(2)) {
  // Before preflightAuth(), which spawns the CLI and makes a billable API call
  // — and before any routeAlert() that could page the owner from a --help run.
  if (hasHelpFlag(argv)) { console.log(USAGE); return; }
  const log = msg => console.error(`[claude-auth-health] ${msg}`);
  // Confirm a failure with a delayed second probe before paging (2026-10-21).
  const { preflight } = probeWithConfirm({
    probe: () => preflightAuth({ log }),
    sleep: ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    log,
  });
  const authStatus = getAuthStatus();
  const health = evaluateAuthHealth({ preflight, authStatus });

  console.log(`[claude-auth-health] ok=${health.ok} mode=${health.mode} authStatus.loggedIn=${health.authStatusLoggedIn}`);
  console.log(`[claude-auth-health] ${health.reason}`);

  const { routeAlert, resolveCondition } = require('./lib/owner-alert-router.js');

  if (!health.ok) {
    await routeAlert(buildAlertPayload(health)).catch(e => console.error(`[claude-auth-health] alert failed to send: ${e.message}`));
    process.exit(1);
  }

  // Recovery: clear any still-open incident now that a real call succeeded —
  // mirrors check-secrets-health.js's recovery path so a later recurrence
  // inside the same cooldown window re-notifies instead of being swallowed.
  // resolveCondition() is already a safe no-op on a missing/non-open key.
  // All three keys resolved unconditionally (BRO-2971): a healthy run proves
  // NONE of the failure modes is currently active, whichever one paged last.
  resolveCondition('claude-auth:revoked');
  resolveCondition('claude-spawn-starved');
  resolveCondition('claude-spawn-error');
  resolveCondition('claude-usage-cap');

  if (health.mode === 'api-key') {
    // Not a launch-blocking failure (preflightAuth's fallback still lets
    // cmux-launch.js proceed), but billing silently switched from
    // subscription to pay-per-token — this must reach the owner, not just a
    // launchd log nobody reads (ship-check finding, task #1076).
    console.warn(`[claude-auth-health] WARNING: ${health.reason}`);
    await routeAlert(buildBillingFallbackAlertPayload(health)).catch(e => console.error(`[claude-auth-health] alert failed to send: ${e.message}`));
  }

  console.log('[claude-auth-health] healthy.');
}

main().catch(err => {
  console.error('[claude-auth-health] check threw:', err);
  process.exit(1);
});
