'use strict';

/**
 * S4-T2 — outlet heartbeat alert-state: digest-first, ACTION only after 2
 * consecutive red weeks (counted in weeks, not runs: see countsAsNewWeek). A single red run is noise — false alarms in
 * seasonal lulls are exactly what outlet-cadence.js's market-pulse anchoring
 * already guards against, but this adds a second layer: even a genuine miss
 * gets one silent week before it becomes an email, so a same-week self-heal
 * (the outlet resumes, or the extractor gets fixed) never pages anyone.
 */

/**
 * BRO-7758: a pair silent this long is DORMANT (defunct outlet, or a market it
 * never really covered), not a fresh extractor break. A real break alerts at
 * ~45-70d silent (threshold + 2 red weeks), long before this. Pairs only reach
 * it already-dormant (market-pulse anchoring made them eligible late), and each
 * one used to cost a "BSC Daily: outlet-heartbeat red flags" card plus a manual
 * baseline ack (BRO-5435/6698/7447/7656/7667). They are counted, never alerted.
 */
const DORMANT_SILENT_DAYS = 365;

// Relative to the pair's own red threshold: slow outlets (threshold 300-436d)
// only go dormant a full year PAST their threshold, so their first real break
// still alerts (ship-check 2026-11-18).
function isDormantRow(row) {
  const threshold = Number(row && row.thresholdDays);
  const floor = Number.isFinite(threshold) ? threshold + DORMANT_SILENT_DAYS : DORMANT_SILENT_DAYS;
  return Number(row && row.silentDays) >= Math.max(DORMANT_SILENT_DAYS, floor);
}

/**
 * BRO-7758 (second pass, after BRO-9235 slipped past the dormant rule): a red
 * row whose missed openings are within what the outlet's own trailing-year
 * coverage rate predicts is a SELECTIVE outlet between reviews, not a break.
 * Fields come from outlet-cadence.js coverageStats(). Rows written before
 * that existed have no coverageRate and keep alerting as before.
 */
function isCoverageExplained(row) {
  if (!row || typeof row.coverageRate !== 'number' || typeof row.missesNeeded !== 'number') return false;
  return Number(row.missedOpenings) < row.missesNeeded;
}

/**
 * BRO-7758 (third pass): a pair that reviewed almost nothing even while active
 * never covered that market, so its silence says nothing about an extractor:
 * 2 or fewer reviews in its last active year (nysr, 2 of 168 West End
 * openings), or under 5% of openings (nypost, 3 West End reviews a year; up to ~8 in London's 170). An
 * alert there could only come after 90+ misses, most of a year late, and a
 * broken extractor shows first in the market the outlet does cover (nypost on
 * Broadway: 3 misses). Needs a real sample (20+ openings), so a small window
 * still leans toward alerting.
 */
const INCIDENTAL_MIN_OPENINGS = 20;
const INCIDENTAL_MAX_COVERED = 2;
const INCIDENTAL_MAX_RATE = 0.05;

function isIncidentalRow(row) {
  if (!row || typeof row.coverageRate !== 'number') return false;
  if (!(Number(row.windowOpenings) >= INCIDENTAL_MIN_OPENINGS)) return false;
  if (row.coverageRate < INCIDENTAL_MAX_RATE) return true;
  // Undo coverageStats' Laplace smoothing: rate = (covered + 1) / (window + 2).
  const covered = Math.round(row.coverageRate * (Number(row.windowOpenings) + 2)) - 1;
  return covered <= INCIDENTAL_MAX_COVERED;
}

/** Red but not worth an alert: dormant 1y+, selective coverage, or never really covered the market. */
function isQuietRow(row) {
  return isDormantRow(row) || isCoverageExplained(row) || isIncidentalRow(row);
}

/**
 * BRO-7758 (third pass): "2 consecutive weeks" was counted in RUNS. On
 * 2026-12-07/09/10/11 the weekly audit ran four times in five days (manual
 * dispatches), so four Broadway outlets went from first red to streak 4 (LA
 * Times: green to 2 overnight) and filed BRO-9235. A rerun inside the same
 * week now keeps the streak where it is. 6 days, not 7: the Monday cron starts
 * up to ~14h late, so two real weekly runs can sit under 7 days apart.
 */
const STREAK_MIN_GAP_DAYS = 6;

function countsAsNewWeek(prevEntry, nowIso) {
  const last = Date.parse(prevEntry.countedAt || prevEntry.lastCheckedAt);
  const now = Date.parse(nowIso);
  if (!Number.isFinite(last) || !Number.isFinite(now)) return true;
  return now - last >= STREAK_MIN_GAP_DAYS * 86400000;
}

/**
 * BRO-7758 (third pass): an ack is a verdict on ONE silence ("this outlet
 * stopped"), so it follows that silence, not the calendar. Given the baseline
 * document and this run's rows, return the document the alert logic should use:
 *   - outlet published since the ack (row.lastReviewDate is newer than the
 *     entry's): the verdict is about an old silence, drop the ack, so a new
 *     break alerts (the flat 90d ack hid it);
 *   - same silence: the verdict still stands, hold it for ACK_SAME_SILENCE_DAYS
 *     instead of re-asking every 90 days with nothing new to look at. Bounded
 *     (never forever, BRO-3364); the pair is dormant by then anyway;
 *   - no lastReviewDate on the entry, or no row: plain TTL as before.
 */
const ACK_SAME_SILENCE_DAYS = 365;

function ackDocForRows(doc, rows) {
  if (!doc || !Array.isArray(doc.keys)) return doc;
  const lastByKey = new Map((rows || []).map((r) => [`${r.outletId}::${r.market}`, r.lastReviewDate]));
  const keys = [];
  const entries = {};
  for (const key of doc.keys) {
    const entry = doc.entries && doc.entries[key];
    const acked = Date.parse(entry && entry.lastReviewDate);
    const current = Date.parse(lastByKey.get(key));
    if (Number.isFinite(acked) && Number.isFinite(current)) {
      if (current > acked) continue;
      keys.push(key);
      entries[key] = { ...entry, ttlDays: Math.max(Number(entry.ttlDays) || 0, ACK_SAME_SILENCE_DAYS) };
    } else {
      keys.push(key);
      if (entry) entries[key] = entry;
    }
  }
  return { ...doc, keys, entries };
}

/**
 * The baseline document without acks whose outlet has published since. A write
 * starts from this, so acking one pair can't also re-ack another pair's new,
 * never-triaged silence. Kept entries stay as they are on disk.
 */
function dropLapsedAcks(doc, rows) {
  if (!doc || !Array.isArray(doc.keys)) return doc;
  const live = new Set(ackDocForRows(doc, rows).keys);
  return {
    ...doc,
    keys: doc.keys.filter((k) => live.has(k)),
    entries: Object.fromEntries(Object.entries(doc.entries || {}).filter(([k]) => live.has(k))),
  };
}

/**
 * Stamp each ack with the silence it is about. A key acked or renewed by this
 * write takes the row's current last review date; a kept ack keeps its own.
 * @param {object} doc baseline document from buildBaseline()
 * @param {object|null} prevDoc the document it replaces
 * @param {Array} rows live rows
 */
function stampAckSilence(doc, prevDoc, rows) {
  const lastByKey = new Map((rows || []).map((r) => [`${r.outletId}::${r.market}`, r.lastReviewDate]));
  for (const [key, entry] of Object.entries(doc.entries || {})) {
    const prev = prevDoc && prevDoc.entries && prevDoc.entries[key];
    const kept = prev && prev.timestamp === entry.timestamp;
    const last = kept ? prev.lastReviewDate : lastByKey.get(key);
    if (last) entry.lastReviewDate = last;
  }
  return doc;
}

/**
 * Advance the per-(outlet,market) red-streak state by one run.
 * @param {object} prevState { [key]: { redStreak, lastStatus, lastCheckedAt } }
 * @param {Array<{outletId, market, status}>} cadenceRows this run's outlet-cadence.js rows
 * @param {string} nowIso
 * @returns {{ state: object, newlyActionable: Array }} newlyActionable = rows that JUST
 *   crossed the 2-consecutive-red threshold this run (fires once per red streak, not every week)
 */
function updateHeartbeatState(prevState, cadenceRows, nowIso) {
  const prev = prevState || {};
  const next = {};
  const newlyActionable = [];
  const seen = new Set();
  for (const row of cadenceRows) {
    const key = `${row.outletId}::${row.market}`;
    seen.add(key);
    const prevEntry = prev[key] || { redStreak: 0 };
    const prevStreak = prevEntry.redStreak || 0;
    const counted = row.status === 'red' && (prevStreak === 0 || countsAsNewWeek(prevEntry, nowIso));
    const redStreak = row.status !== 'red' ? 0 : counted ? prevStreak + 1 : prevStreak;
    const dormant = row.status === 'red' && isQuietRow(row);
    next[key] = { redStreak, lastStatus: row.status, lastCheckedAt: nowIso, ...(redStreak ? { countedAt: counted ? nowIso : prevEntry.countedAt || prevEntry.lastCheckedAt } : {}), ...(dormant ? { dormant: true } : {}) };
    // A suppressed-dormant pair that wakes up (silence drops under the dormant
    // line while still red) must still fire its one ACTION.
    if (redStreak >= 2 && !dormant && ((prevEntry.redStreak || 0) < 2 || prevEntry.dormant)) {
      newlyActionable.push({ ...row, redStreak });
    }
  }
  // Carry forward entries a transient data gap dropped from this run's rows
  // (e.g. a partial reviews.json read) unchanged — don't silently delete or
  // reset an in-progress red streak just because this run's corpus snapshot
  // didn't include the pair (ship-check finding, 2026-07-23).
  for (const [key, entry] of Object.entries(prev)) {
    if (!seen.has(key)) next[key] = entry;
  }
  return { state: next, newlyActionable };
}

/**
 * Given this week's heartbeat rows + persisted state + an optional baseline
 * of already-acknowledged outlet×market keys (card #643), split the rows that
 * have crossed the 2-consecutive-red threshold into "new" (not yet
 * acknowledged — should alert) vs "baselined" (owner already knows, stay
 * quiet). Extracted as a pure function so the digest check and its test don't
 * duplicate the redStreak/baseline-membership logic.
 * @param {Array<{outletId, market, silentDays, ...}>} rows this week's outlet-heartbeat.json rows
 * @param {object} state outlet-heartbeat-state.json — { [key]: { redStreak } }
 * @param {Set<string>} [baselineKeys] keys already acknowledged as known-silent
 * @returns {{ actionable: Array, baselinedCount: number, totalCrossedThreshold: number }}
 *   actionable = new (non-baselined) rows crossing the threshold, sorted worst-first
 */
function getActionableOutletRows(rows, state, baselineKeys) {
  const baseline = baselineKeys || new Set();
  const crossedThreshold = rows.filter((r) => (state[`${r.outletId}::${r.market}`]?.redStreak || 0) >= 2);
  const actionable = crossedThreshold
    .filter((r) => !isQuietRow(r))
    .filter((r) => !baseline.has(`${r.outletId}::${r.market}`))
    .sort((a, b) => b.silentDays - a.silentDays);
  const dormantCount = crossedThreshold.filter(isDormantRow).length;
  const selectiveCount = crossedThreshold.filter((r) => !isDormantRow(r) && (isCoverageExplained(r) || isIncidentalRow(r))).length;
  const baselinedCount = crossedThreshold.filter((r) => !isQuietRow(r) && baseline.has(`${r.outletId}::${r.market}`)).length;
  return {
    actionable,
    dormantCount,
    selectiveCount,
    baselinedCount,
    totalCrossedThreshold: crossedThreshold.length,
  };
}

/**
 * Keys --write-baseline should write: every actionable row, plus any row that
 * crossed the streak threshold but is quiet now AND already holds an ack, so a
 * baseline write never drops a live ack just because the pair is currently
 * quiet (it would re-alert ack-less the week it turns loud again).
 * @param {Array} rows live red rows
 * @param {object} state heartbeat state
 * @param {Set<string>} prevAckKeys keys in the existing baseline
 */
function baselineKeysToWrite(rows, state, prevAckKeys) {
  const prev = prevAckKeys || new Set();
  const keys = new Set(getActionableOutletRows(rows, state, new Set()).actionable.map((r) => `${r.outletId}::${r.market}`));
  for (const r of rows) {
    const key = `${r.outletId}::${r.market}`;
    if ((state[key]?.redStreak || 0) >= 2 && isQuietRow(r) && prev.has(key)) keys.add(key);
  }
  return [...keys];
}

module.exports = { ackDocForRows, dropLapsedAcks, stampAckSilence, isIncidentalRow, STREAK_MIN_GAP_DAYS, ACK_SAME_SILENCE_DAYS, baselineKeysToWrite, updateHeartbeatState, getActionableOutletRows, isDormantRow, isCoverageExplained, isQuietRow, DORMANT_SILENT_DAYS };
