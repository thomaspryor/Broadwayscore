'use strict';
// BRO-5905: verified launch of the crowned watchdog tab.
//
// createTab() used to treat "cmux printed workspace:N" as success. On
// 2026-08-19 three consecutive launches returned a ref while the injected
// command never ran, leaving "starting..." tabs with a frozen heartbeat. This
// helper launches, then waits for the dashboard to write a real heartbeat
// (mode other than starting/restarting, written after the launch began). If it
// never does, the dead workspace is closed and the launch retried. Every
// failed attempt is journaled through `journal`.
//
// All side effects are injected so the logic is testable without cmux.

const DEFAULTS = { attempts: 2, verifySec: 45, pollMs: 1000 };

function bootedHeartbeat(hb, launchedAtMs, pidAlive = null) {
  if (!hb || !hb.ts) return false;
  // A late heartbeat from a closed earlier attempt must not verify this one.
  if (pidAlive && !pidAlive(hb.pid)) return false;
  if (hb.mode === 'starting' || hb.mode === 'restarting') return false;
  const t = Date.parse(hb.ts);
  return Number.isFinite(t) && t >= launchedAtMs;
}

function launchVerifiedTab({ create, close, readHeartbeat, journal = () => {}, pidAlive = null, sleep, now = Date.now, attempts = DEFAULTS.attempts, verifySec = DEFAULTS.verifySec, pollMs = DEFAULTS.pollMs }) {
  let lastRef = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const launchedAt = now();
    const ref = create();
    // verifySec <= 0 turns verification off (tests with a mocked cmux).
    if (ref && verifySec <= 0) return { ok: true, ref, attempt, unverified: true };
    if (!ref) {
      journal({ attempt, reason: 'new-workspace-failed' });
      continue;
    }
    lastRef = ref;
    const deadline = launchedAt + verifySec * 1000;
    while (true) {
      if (bootedHeartbeat(readHeartbeat(), launchedAt, pidAlive)) return { ok: true, ref, attempt };
      if (now() >= deadline) break;
      sleep(pollMs);
    }
    journal({ attempt, ref, reason: 'dashboard-never-booted' });
    try { close(ref); } catch { /* already gone */ }
  }
  return { ok: false, ref: null, attempts, lastRef };
}

module.exports = { launchVerifiedTab, bootedHeartbeat, DEFAULTS };
