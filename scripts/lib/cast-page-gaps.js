'use strict';
/**
 * BRO-9826: show pages read cast only from data/cast/<id>.json, while the app reads shows.json
 * `cast`. A cast typed into shows.json alone (a pending-fix plan, a new row) leaves the page saying
 * "Cast information is not yet available". On 2026-12-23 that was 53 open shows.
 *
 * Single definition of that gap, shared by the weekly repair job (backfill-cast-web.js), the health
 * check row and the warning in new-fix-plan.js. The repair always re-reads a source page: shows.json
 * casts are never copied across, because most of the 53 were stale or from another production.
 */
const { CAST_NOT_APPLICABLE_SHOW_IDS } = require('./cast-tombstone');
const { rotateShowWindow, isTombstoneShape } = require('./rotate-show-window');

const GAP_RETRY_DAYS = 6; // under the weekly cadence of backfill-cast-web.yml, so every run retries

// cast-from-app.js: a page cast copied from shows.json, so it follows later edits of that cast by itself.
const APP_CAST_SOURCE = 'app-cast-named-in-reviews';

const nonEmpty = (a) => Array.isArray(a) && a.length > 0;

/** Would the show page have anything to list? Mirrors CastSection.tsx and build-cast-manifest.js. */
function pageHasCast(castFile) {
  return !!castFile && (nonEmpty(castFile.openingNightCast) || nonEmpty(castFile.currentCast) || nonEmpty(castFile.replacements));
}

/** A show on stage whose shows.json has a cast but whose page has none. */
function isCastPageGap(show, castFile) {
  if (!show || (show.status !== 'open' && show.status !== 'previews')) return false;
  if (CAST_NOT_APPLICABLE_SHOW_IDS.has(show.id)) return false;
  return nonEmpty(show.cast) && !pageHasCast(castFile);
}

/** Gap shows the weekly job should try now: no file, or no attempt in the last GAP_RETRY_DAYS. */
function shouldRetryCastPageGap(show, castFile, now = Date.now()) {
  if (!isCastPageGap(show, castFile)) return false;
  if (!castFile) return true;
  // The job may only write over a tombstone; anything else would be searched weekly and never saved.
  if (!isTombstoneShape(castFile)) return false;
  const times = [castFile.scrapedAt, castFile.lastAttemptAt].map((v) => Date.parse(v || '')).filter(Number.isFinite);
  return !times.length || now - Math.max(...times) > GAP_RETRY_DAYS * 864e5;
}

const GAP_SLOTS = 15; // of the weekly 40, so gap shows never crowd out the normal queue

// Broadway is repaired by the IBDB job. Regional web searches are the likeliest to return another
// production's cast (backfill-cast-web.yml), so those gaps go to the health row, not this job.
const RETRY_CATEGORIES = new Set(['off-broadway', 'west-end', 'off-west-end']);

const RECHECK_DAYS = 14; // then the daily job stops asking pages that still list fewer people

/** BRO-10303: the daily description check found this show's stored people wrong, and its cast has not been read since. */
function castRecheckDue(show, castFile, now = Date.now()) {
  const c = show && show.synopsisCheck;
  if (!c || c.result !== 'people' || (show.status !== 'open' && show.status !== 'previews')) return false;
  if (!RETRY_CATEGORIES.has(show.category) || !pageHasCast(castFile) || String(castFile.source || '').startsWith('manual')) return false;
  return String(castFile.scrapedAt || '').slice(0, 10) < c.at && now - Date.parse(c.at) < RECHECK_DAYS * 864e5;
}

/** A re-read may replace a stored cast only when it lists at least as many people. */
function recheckReplaces(castFile, next) {
  const held = nonEmpty(castFile.currentCast) ? castFile.currentCast : castFile.openingNightCast;
  return next.length >= (held || []).length;
}

/** Put the gap shows due a retry first (at most GAP_SLOTS), rotating when there are more. */
function gapShowsFirst(queue, allShows, readCastFile, { step = 0, now = Date.now(), slots = GAP_SLOTS } = {}) {
  const due = (allShows || []).filter((s) => RETRY_CATEGORIES.has(s.category) && shouldRetryCastPageGap(s, readCastFile(s.id), now));
  const picked = rotateShowWindow(due, slots, step).slice(0, slots);
  const ids = new Set(picked.map((s) => s.id));
  return picked.concat((queue || []).filter((s) => !ids.has(s.id)));
}

/** Gaps the weekly job has already had two chances to close: the health row reports these. */
const GAP_REPORT_DAYS = 14;
function overdueCastPageGaps(shows, readCastFile, now = Date.now()) {
  return findCastPageGaps(shows, readCastFile).filter((s) => {
    // First night on stage, so a long preview run is not hidden behind a future opening date.
    const dates = [s.previewsStartDate, s.openingDate].map((d) => Date.parse(d || '')).filter(Number.isFinite);
    return !dates.length || now - Math.min(...dates) > GAP_REPORT_DAYS * 864e5;
  });
}

function findCastPageGaps(shows, readCastFile) {
  return (shows || []).filter((s) => isCastPageGap(s, readCastFile(s.id)));
}

/** Warnings for a fix plan that sets <show>.cast while the page file stays empty. */
function castEditWarnings(actions, readCastFile) {
  const out = [];
  for (const a of actions || []) {
    const isEdit = a && a.type === 'data-edit' && a.file === 'shows.json' && a.field === 'cast';
    const isAdd = a && a.type === 'add-show' && a.show;
    if (!isEdit && !isAdd) continue;
    const id = isEdit ? a.showId : a.show.id;
    if (!nonEmpty(isEdit ? a.newValue : a.show.cast) || pageHasCast(readCastFile(id))) continue;
    out.push(`${id}: this cast reaches the app only. The show page reads data/cast/${id}.json, which has no cast: add it in the same landing (source "manual-verified", sourceUrl, openingNightCast or currentCast) or the page keeps saying cast is not available (BRO-9826)`);
  }
  return out;
}

module.exports = { APP_CAST_SOURCE, castRecheckDue, recheckReplaces, pageHasCast, isCastPageGap, shouldRetryCastPageGap, findCastPageGaps, castEditWarnings, gapShowsFirst, overdueCastPageGaps, GAP_RETRY_DAYS, GAP_SLOTS, GAP_REPORT_DAYS };
