'use strict';
// BRO-4939: operation-mincemeat-tour-2026 was flipped to status "closed" with no closingDate by an
// unidentified job while it still had stops ahead. Two data invariants catch that class on every
// validate-data run, whichever job wrote it: a closed tour must carry a closingDate, and a closed
// tour must not have a stop that ends today or later in data/tour-schedules.json.
const TOUR_ID_RE = /-tour-\d{4}$/;

/**
 * @param {Array<{id:string,status?:string,closingDate?:string|null}>} shows
 * @param {{[tourId:string]: {stops?: Array<{end?:string,start?:string}>}}} schedules data/tour-schedules.json `.tours`
 * @param {string} today YYYY-MM-DD
 * @returns {{noClosingDate: string[], futureStops: Array<{id:string, lastEnd:string}>}}
 */
function tourClosureProblems(shows, schedules, today) {
  const noClosingDate = [];
  const futureStops = [];
  for (const s of shows || []) {
    if (!s || !TOUR_ID_RE.test(s.id) || s.status !== 'closed') continue;
    if (!s.closingDate) noClosingDate.push(s.id);
    const stops = (schedules && schedules[s.id] && schedules[s.id].stops) || [];
    const ends = stops.map((st) => st.end || st.start).filter(Boolean).sort();
    const lastEnd = ends[ends.length - 1];
    if (lastEnd && lastEnd >= today) futureStops.push({ id: s.id, lastEnd });
  }
  return { noClosingDate, futureStops };
}
module.exports = { tourClosureProblems, TOUR_ID_RE };
