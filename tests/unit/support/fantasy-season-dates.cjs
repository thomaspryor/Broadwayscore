'use strict';
/**
 * Fantasy test fixtures were written against the October 2026 launch (draft
 * opened 2026-10-30). The season moves (January 2027 relaunch, BRO-9358; every
 * future season too), and fixtures pinned to the old calendar broke when it
 * did. seasonDate() moves a fixture written for the October calendar by the
 * same number of days the live draftOpens has moved, so a fixture keeps its
 * meaning ("two weeks into the draft", "the Monday after launch weekend").
 *
 * Works for YYYY-MM-DD and full ISO timestamps (the UTC offset text is kept;
 * offsets in fixtures only matter for which New York day a moment falls on,
 * and the 1h EDT/EST difference never crosses midnight in these fixtures).
 *
 * The shift must be whole weeks: fixtures lean on weekdays (Monday-to-Sunday
 * box office weeks, the launch weekend). A season whose calendar is not the
 * October one moved by whole weeks throws here, so the fixtures get rewritten
 * on purpose instead of silently meaning something else.
 */
const seasonConfig = require('../../../src/config/fantasy-season.json');

const FIXTURE_DRAFT_OPENS = '2026-10-30';
const DAY_MS = 86_400_000;
const SHIFT_DAYS = Math.round((Date.parse(`${seasonConfig.draftOpens}T12:00:00Z`) - Date.parse(`${FIXTURE_DRAFT_OPENS}T12:00:00Z`)) / DAY_MS);
if (SHIFT_DAYS % 7 !== 0) {
  throw new Error(`fantasy test fixtures: draftOpens ${seasonConfig.draftOpens} is not a whole number of weeks from ${FIXTURE_DRAFT_OPENS}; rewrite the fixtures for the new calendar`);
}

function seasonDate(fixture) {
  const m = /^(\d{4}-\d{2}-\d{2})(.*)$/.exec(fixture);
  if (!m) throw new Error(`seasonDate: not a date: ${fixture}`);
  const day = new Date(Date.parse(`${m[1]}T12:00:00Z`) + SHIFT_DAYS * DAY_MS).toISOString().slice(0, 10);
  return day + m[2];
}

module.exports = { seasonDate, SHIFT_DAYS, FIXTURE_DRAFT_OPENS };
