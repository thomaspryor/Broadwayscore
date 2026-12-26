'use strict';
/**
 * digest-queue-staleness.js — decide which queued digest lines still belong
 * in the morning digest (BRO-7583).
 *
 * WHY
 *   owner-alert-router queues a digest line when a condition first fires and
 *   health-check.js copies the whole queue into the digest snapshot hours
 *   later. Nothing re-read the alert ledger in between, so a condition that
 *   had already RESOLVED still reached the digest, and digest-autofix filed or
 *   refreshed a card for it. The class that kept coming back was
 *   "Landing blocked: scripts-lib-tests red" (BRO-5753, BRO-6319, BRO-6527):
 *   on 2026-12-07 the refreshed card listed 5 branches, 3 of which had landed
 *   the day before (land.yml had already resolved land:<branch>).
 *
 *   The other half: a land/** refusal is normally fixed by the session that
 *   pushed it (ledger, 2026-12-07: 1,314 resolved land: incidents, median
 *   1.5h to resolve, 61% inside 6h). A card for a refusal that is a few hours
 *   old duplicates work that session already owns. land: lines are held in
 *   the queue for LAND_GRACE_HOURS; still open after that, they surface.
 *
 * splitQueuedByLedger is pure (CLAUDE.md §15); callers pass the ledger's
 * `conditions` map.
 */

const LAND_PREFIX = 'land:';
const LAND_GRACE_HOURS = 12;

function ms(iso) {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : NaN;
}

/**
 * @param {Array<object>} queued   digest queue rows ({conditionKey, queuedAt, ...})
 * @param {object} conditions      alert ledger `conditions` map
 * @param {object} [o]
 * @param {number} [o.nowMs]
 * @param {number} [o.landGraceHours]
 * @param {boolean} [o.hold]       false = never hold (resolved filter only)
 * @returns {{surface: object[], resolved: object[], held: object[]}}
 */
function splitQueuedByLedger(queued, conditions, { nowMs = Date.now(), landGraceHours = LAND_GRACE_HOURS, hold = true } = {}) {
  const out = { surface: [], resolved: [], held: [] };
  const conds = conditions && typeof conditions === 'object' ? conditions : {};
  for (const q of Array.isArray(queued) ? queued : []) {
    if (!q || typeof q !== 'object') continue;
    const key = typeof q.conditionKey === 'string' ? q.conditionKey : '';
    const c = key ? conds[key] : null;
    if (c && c.status === 'resolved') {
      const resolvedAt = ms(c.resolvedAt);
      const queuedAt = ms(q.queuedAt);
      // Resolved after (or with no proof of being before) the line was queued:
      // the line describes an incident that is over. A line queued AFTER the
      // resolve belongs to a newer incident whose ledger write was lost; keep it.
      if (!Number.isFinite(queuedAt) || !Number.isFinite(resolvedAt) || resolvedAt >= queuedAt) {
        out.resolved.push(q);
        continue;
      }
    }
    if (hold && key.startsWith(LAND_PREFIX)) {
      // Age from the open incident's start; a resolved entry here belongs to an
      // EARLIER incident (this line was queued after it), so use queuedAt.
      const opened = c && c.status !== 'resolved' ? ms(c.incidentOpenedAt || c.firstSeen) : NaN;
      const start = Number.isFinite(opened) ? opened : ms(q.queuedAt);
      const age = nowMs - start;
      // A start more than an hour in the future is clock skew or a bad write;
      // surface it rather than hold it indefinitely.
      if (Number.isFinite(age) && age > -3600e3 && age < landGraceHours * 3600e3) {
        out.held.push(q);
        continue;
      }
    }
    out.surface.push(q);
  }
  return out;
}

// Latest-written view of a condition across ledgers. land.yml only writes the
// git-tracked ledger, while a Mac run reads its machine-local one, so a caller
// off CI passes both and the newer entry per key wins.
function entryStamp(c) {
  if (!c || typeof c !== 'object') return -Infinity;
  const t = Math.max(...[c.resolvedAt, c.lastSeen, c.incidentOpenedAt, c.firstSeen].map(ms).filter(Number.isFinite));
  return Number.isFinite(t) ? t : -Infinity;
}
function mergeLedgerConditions(...maps) {
  const out = {};
  for (const m of maps) {
    if (!m || typeof m !== 'object') continue;
    for (const [k, v] of Object.entries(m)) {
      if (!(k in out)) { out[k] = v; continue; }
      const a = entryStamp(v), b = entryStamp(out[k]);
      // Newer wins; on a tie a resolve wins (it is the later event in practice).
      if (a > b || (a === b && v && v.status === 'resolved')) out[k] = v;
    }
  }
  return out;
}

// IO wrapper: the tracked ledger (repo data/audit/alert-ledger.json) merged
// with whatever loadLedger() returns in this environment. Never throws.
function currentLedgerConditions({ repoRoot = require('path').join(__dirname, '..', '..'), loadLedger, env = process.env } = {}) {
  const fs = require('fs');
  let own = {};
  try { own = ((loadLedger || require('./owner-alert-router.js').loadLedger)() || {}).conditions || {}; } catch { own = {}; }
  // An explicit ALERT_LEDGER_PATH is a fixture or purpose-built ledger: never
  // mix the live tracked ledger into it (same rule as loadLedger, BRO-8118).
  if (env.ALERT_LEDGER_PATH) return own;
  let tracked = {};
  try { tracked = JSON.parse(fs.readFileSync(require('path').join(repoRoot, 'data', 'audit', 'alert-ledger.json'), 'utf8')).conditions || {}; } catch { tracked = {}; }
  return mergeLedgerConditions(tracked, own);
}

// The peeked lines a digest run consumes (removes from the queue): everything
// surfaced or dropped as resolved, minus any line whose key is held, so a held
// key never loses a sibling line.
function linesToConsume(split) {
  const heldKeys = new Set((split.held || []).map(q => q && q.conditionKey));
  return [...(split.surface || []), ...(split.resolved || [])].filter(q => q && !heldKeys.has(q.conditionKey));
}

module.exports = { splitQueuedByLedger, linesToConsume, mergeLedgerConditions, currentLedgerConditions, LAND_GRACE_HOURS, LAND_PREFIX };
