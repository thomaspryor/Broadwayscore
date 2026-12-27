'use strict';

function isLocalDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isLocalTime(localTime) {
  return typeof localTime === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(localTime);
}

// The same clock check protects the displayed time and the booking link.
// The index still sees malformed entries so they can flag a conflicting ID.
function groupScheduleTimes(showtimes) {
  const days = {};
  for (const st of showtimes) {
    if (!isLocalDate(st?.localDate) || !isLocalTime(st.localTime)) continue;
    (days[st.localDate] ??= []).push(st);
  }
  return days;
}

// Check what the existing daypart writer would have linked BEFORE dropping
// invalid clocks. One bad row on a three-show day can cost an entire slot.
function curtainCoverage(rows, index) {
  const days = new Map();
  const valid = row => isLocalDate(row?.localDate) && isLocalTime(row.localTime) &&
    Number.isSafeInteger(row.id) && index[row.localDate + 'T' + row.localTime] === row.id;
  let excluded = 0, slots = 0, missed = 0;
  for (const row of rows) {
    if (!valid(row)) excluded++;
    if (!row?.localDate) continue; // original writer skipped undated rows
    if (!days.has(row.localDate)) days.set(row.localDate, []);
    days.get(row.localDate).push(row);
  }
  const clock = row => typeof row.localTime === 'string' ? row.localTime : '';
  for (const day of days.values()) {
    day.sort((a, b) => clock(a).localeCompare(clock(b)));
    const ends = day.length === 1 ? day : [day[0], day[day.length - 1]];
    slots += ends.length;
    for (const row of ends) if (!valid(row)) missed++;
  }
  return { excluded, slots, missed };
}

// A day can have 3+ performances or two matinees. A slot label is not an ID.
// Build a second, sparse index. Both directions must be unambiguous.
function buildCurtainIndex(showtimes) {
  const idForTime = new Map();
  const timeForId = new Map();
  for (const entry of showtimes) {
    const { id, localDate, localTime } = entry || {};
    const key = isLocalDate(localDate) && isLocalTime(localTime)
      ? localDate + 'T' + localTime : null;
    // A malformed alternative still creates a conflict. For example, if
    // the same ID appears as a string at a second time, trust neither.
    if (!Number.isSafeInteger(id) || id <= 0) {
      if (key) idForTime.set(key, null);
      if (typeof id === 'string' && Number.isSafeInteger(Number(id))) timeForId.set(Number(id), null);
      continue;
    }
    if (!key) {
      timeForId.set(id, null);
      continue;
    }
    const priorId = idForTime.get(key);
    const priorTime = timeForId.get(id);
    idForTime.set(key, priorId === undefined || priorId === id ? id : null);
    timeForId.set(id, priorTime === undefined || priorTime === key ? key : null);
  }
  return Object.fromEntries([...idForTime].filter(([key, id]) => id && timeForId.get(id) === key));
}

// A feed format change should not turn most deep links into ordinary show
// links overnight. Allow isolated ambiguities but keep the previous file
// if more than one in twenty saved slots lacks a unique time on its day.
function healthyCurtainCoverage(shows) {
  let expected = 0, found = 0;
  for (const { byCurtain, showtimes } of Object.values(shows)) {
    const dated = new Set(Object.entries(byCurtain).map(([key, id]) => key.slice(0, 10) + '/' + id));
    for (const [date, day] of Object.entries(showtimes)) {
      for (const id of Object.values(day)) {
        expected++;
        if (Number.isSafeInteger(id) && id > 0 && dated.has(date + '/' + id)) found++;
      }
    }
  }
  return expected > 0 && found / expected >= 0.95;
}

module.exports = { buildCurtainIndex, healthyCurtainCoverage, groupScheduleTimes, curtainCoverage };
