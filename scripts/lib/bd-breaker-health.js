/**
 * Is the Bright Data daily breaker still tripping too often? (BRO-7285)
 *
 * Judges what the alert is about: how many days the breaker actually TRIPPED. It never compares total billed
 * requests to a ceiling. The total includes opening-night callers, which are exempt from the breaker, and the
 * effective ceiling moves with the opening window and with owner decisions (1750 became 2450 on 2026-12-10), so a
 * hard-coded number reports a healthy breaker as broken.
 */
'use strict';

const { breakerCalibrationVerdict, utcDay } = require('./brightdata-caps');

const MAX_STATE_AGE_DAYS = 2;

/**
 * @param {{rows: object[], state: object|null, zone: string, now?: Date}} p rows = breaker-transitions.jsonl,
 *   state = bd-circuit-breaker.json. A zone's `day` is rewritten
 *   only when its billing was actually read; `updatedAt` moves every hour even when billing is unknown, so it is not used.
 * @returns {{ok: boolean, tripDays: number, reason: string}} not ok when evidence is missing or stale: no trips
 *   recorded proves nothing if the breaker check stopped running.
 */
function bdBreakerHealth({ rows, state, zone, now = new Date() }) {
  const verdict = breakerCalibrationVerdict(rows, { conditionKey: `bd-circuit-breaker-${zone}`, now });
  const day = state?.zones?.[zone]?.day;
  const ageDays = (Date.parse(utcDay(now)) - Date.parse(day)) / 86400000;
  if (!(ageDays <= MAX_STATE_AGE_DAYS)) {
    return { ok: false, tripDays: verdict.tripDays, reason: `${zone}: billing last read ${day || 'never'}, so the trip count proves nothing` };
  }
  return {
    ok: !verdict.miscalibrated,
    tripDays: verdict.tripDays,
    reason: `${zone}: breaker tripped on ${verdict.tripDays} of the last 14 days`,
  };
}

module.exports = { bdBreakerHealth, MAX_STATE_AGE_DAYS };
