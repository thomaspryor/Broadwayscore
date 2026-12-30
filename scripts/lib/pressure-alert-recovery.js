'use strict';
// BRO-10323: resolve the Mac's disk and memory pressure alerts once the pressure
// is gone. Called by bsc-runner's admission check and by every watchdog sweep,
// so an empty queue does not leave an alert open.

const DISK_KEY = 'bsc-runner:disk-pressure';
const MEMORY_KEY = 'dispatch-memory-pressure';
// The router's cooldown only holds while a row is open. Resolving inside it would
// let the next swing notify again at once, so wait it out first.
const COOLDOWN_HOURS = 6;

/** Which alerts this reading shows as recovered. Unknown or disabled readings clear nothing. */
function recoveredKeys({ freeGB, floorGB, marginGB = 0, memVerdict, env = process.env }) {
  const keys = [];
  if (floorGB > 0 && Number.isFinite(freeGB) && freeGB >= floorGB + marginGB) keys.push(DISK_KEY);
  // 'warning' is this Mac's routine state under load; dispatch runs in it.
  if (String(env.BSC_DISPATCH_MEM_GUARD || '').trim() !== '0' && memVerdict && memVerdict.critical === false) keys.push(MEMORY_KEY);
  return keys;
}

function resolveRecoveredPressure(reading, { router, now = Date.now(), platform = process.platform } = {}) {
  if (platform !== 'darwin') return [];
  const resolved = [];
  for (const key of recoveredKeys(reading)) {
    try {
      const alerts = router || require('./owner-alert-router.js');
      const row = alerts.loadLedger().conditions[key];
      if (!row || row.status !== 'open') continue;
      // No readable time means the cooldown cannot be checked: leave it open.
      const notifiedAt = Date.parse(row.lastNotifiedAt || row.lastSeen);
      if (!Number.isFinite(notifiedAt) || now - notifiedAt < COOLDOWN_HOURS * 3600 * 1000) continue;
      if (alerts.resolveCondition(key, { reason: 'Mac admission measurement recovered' })) resolved.push(key);
    } catch (error) {
      console.error(`[pressure-alert-recovery] Could not resolve ${key}: ${error.message}`);
    }
  }
  return resolved;
}

module.exports = { recoveredKeys, resolveRecoveredPressure, DISK_KEY, MEMORY_KEY, COOLDOWN_HOURS };
