'use strict';
/**
 * Tour-stop override layer (BRO-7271). fetch-tour-schedules.js rewrites
 * data/tour-schedules.json from Tours To You, so a hand correction there is
 * lost on the next run. Corrections live in data/tour-stop-overrides.json and
 * are re-applied after every fetch:
 *   { overrides: [{ tourId, start, set: { end?, start?, venue?, city? }, reason }] }
 * `start` is the stop's start date as fetched (it also matches the corrected
 * start when `set.start` is used, so re-applying is idempotent).
 * `was` (required) holds the fetched value of each field in `set`. If upstream
 * now shows something else (it fixed the date itself, or the stop moved) the
 * override is DRIFTED: skipped, and reported so it can be deleted or updated.
 *
 * allCompaniesTours: [{ tourId, reason }] - one page for a closed tour that several companies played
 *   at once (Hamilton 2017-2024): every listed stop from its launch to its close is kept (BRO-10189).
 * addStops: [{ tourId, city, venue, start, end, reason }] - a real engagement Tours To You leaves out.
 */
const SETTABLE = ['city', 'venue', 'start', 'end'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Problems with an overrides document; [] when valid. Pure. */
function validateOverrides(doc) {
  const errs = [];
  if (!doc || !Array.isArray(doc.overrides)) return ['overrides must be an array'];
  doc.overrides.forEach((o, i) => {
    const at = `overrides[${i}]`;
    if (!o || !o.tourId) errs.push(`${at}: tourId required`);
    if (!o || !DATE.test(o.start || '')) errs.push(`${at}: start must be YYYY-MM-DD`);
    if (!o || !o.reason) errs.push(`${at}: reason required`);
    const set = (o && o.set) || {};
    const keys = Object.keys(set);
    if (!keys.length) errs.push(`${at}: set is empty`);
    for (const k of keys) {
      if (!SETTABLE.includes(k)) errs.push(`${at}: cannot set ${k}`);
      else if ((k === 'start' || k === 'end') && !DATE.test(set[k])) errs.push(`${at}: ${k} must be YYYY-MM-DD`);
    }
    const was = (o && o.was) || {};
    for (const k of keys) if (typeof was[k] !== 'string') errs.push(`${at}: was.${k} required`);
    if (set.start && set.end && set.end < set.start) errs.push(`${at}: end before start`);
  });
  // layoffAllowances: a tour that paused longer than the fetcher's 365-day
  // new-company cutoff and resumed under the same title (BRO-8456).
  (doc.layoffAllowances || []).forEach((a, i) => {
    const at = `layoffAllowances[${i}]`;
    if (!a || !a.tourId) errs.push(`${at}: tourId required`);
    if (!a || !Number.isInteger(a.maxLayoffDays) || a.maxLayoffDays < 366 || a.maxLayoffDays > 1500) errs.push(`${at}: maxLayoffDays must be an integer 366-1500`);
    if (!a || !a.reason) errs.push(`${at}: reason required`);
  });
  // latestEraTours: an open tour older than its schedule page's window (BRO-8456).
  (doc.latestEraTours || []).forEach((a, i) => {
    const at = `latestEraTours[${i}]`;
    if (!a || !a.tourId) errs.push(`${at}: tourId required`);
    if (!a || !a.reason) errs.push(`${at}: reason required`);
  });
  (doc.allCompaniesTours || []).forEach((a, i) => {
    const at = `allCompaniesTours[${i}]`;
    if (!a || !a.tourId) errs.push(`${at}: tourId required`);
    if (!a || !a.reason) errs.push(`${at}: reason required`);
  });
  (doc.addStops || []).forEach((a, i) => {
    const at = `addStops[${i}]`;
    for (const k of ['tourId', 'venue', 'reason']) if (!a || !a[k]) errs.push(`${at}: ${k} required`);
    if (!a || !/,\s*[A-Z]{2}$/.test(a.city || '')) errs.push(`${at}: city must be "City, ST"`);
    if (!a || !DATE.test(a.start || '') || !DATE.test(a.end || '') || a.end < a.start) errs.push(`${at}: start and end must be YYYY-MM-DD, in order`);
  });
  // No two overrides may target the same stop or chain (one's result = another's selector).
  const seen = new Map();
  doc.overrides.forEach((o, i) => {
    if (!o) return;
    for (const key of [o.start, o.set && o.set.start].filter(Boolean)) {
      const id = `${o.tourId}|${key}`;
      if (seen.has(id) && seen.get(id) !== i) errs.push(`overrides[${i}]: selector collides with overrides[${seen.get(id)}]`);
      seen.set(id, i);
    }
  });
  return errs;
}

/**
 * New stops array with this tour's overrides applied. Pure; input untouched.
 * `report` (optional) gets { override, status: 'applied'|'drifted'|'unmatched' }.
 */
function applyStopOverrides(tourId, stops, overrides, report) {
  const mine = (overrides || []).filter(o => o.tourId === tourId);
  const used = new Set();
  const out = (stops || []).map(stop => {
    const o = mine.find(x => x.start === stop.start || (x.set && x.set.start === stop.start));
    if (!o) return stop;
    used.add(o);
    const already = Object.keys(o.set).every(k => stop[k] === o.set[k]);
    const asFetched = Object.keys(o.set).every(k => stop[k] === (o.was || {})[k]);
    if (!already && !asFetched) { if (report) report({ override: o, status: 'drifted' }); return stop; }
    if (report) report({ override: o, status: 'applied' });
    return { ...stop, ...o.set };
  });
  if (report) for (const o of mine) if (!used.has(o)) report({ override: o, status: 'unmatched' });
  return out;
}

/** The tour is one page for several companies playing at once. Pure. */
const isAllCompanies = (doc, tourId) => ((doc && doc.allCompaniesTours) || []).some(a => a && a.tourId === tourId);

/** Stops with this tour's hand-added engagements put in date order; one the source now lists is not doubled. Pure. */
function withAddedStops(tourId, stops, addStops) {
  const extra = (addStops || []).filter(a => a.tourId === tourId
    && !stops.some(s => s.city === a.city && s.start <= a.end && a.start <= s.end));
  if (!extra.length) return stops;
  return [...stops, ...extra.map(({ city, venue, start, end }) => ({ city, venue, start, end }))]
    .sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
}

/** Apply to every tour in a `tours` map in place; returns ids whose stops changed. */
function applyAllOverrides(tours, overrides, report, addStops) {
  const changed = [];
  for (const id of Object.keys(tours || {})) {
    const next = applyStopOverrides(id, withAddedStops(id, tours[id].stops || [], addStops), overrides, report);
    if (JSON.stringify(next) !== JSON.stringify(tours[id].stops)) {
      tours[id].stops = next;
      tours[id].updatedAt = new Date().toISOString();
      changed.push(id);
    }
  }
  return changed;
}

/**
 * Tours whose saved schedule was read under the other rule (one company / all companies), so the
 * page must be read again: a closed tour is otherwise never fetched twice. Pure.
 */
function companyRuleChanged(doc, tour, saved) {
  return Boolean(saved && saved.stops && saved.stops.length) && isAllCompanies(doc, tour.id) !== Boolean(saved.allCompanies);
}

module.exports = { companyRuleChanged, isAllCompanies, withAddedStops, validateOverrides, applyStopOverrides, applyAllOverrides };
