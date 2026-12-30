/**
 * temporal-byline-guard.js — Catch attributions to retired/deceased critics.
 *
 * Several critics regularly get reviews misattributed to them by the scraper
 * because their bylines persist in HTML templates / "related stories" lists
 * long after they stopped writing. We've cleaned 25+ Brantley/Teachout/Kissel
 * misattributions manually; this guard prevents future ones at write time.
 *
 * Each entry: { name, lastActiveDate, freelanceUntilDate?, reason }.
 *   - lastActiveDate: ISO date past which this critic stopped staff writing.
 *     For deceased: date of death (hard cutoff, no freelance).
 *     For retired: retirement date.
 *   - freelanceUntilDate (optional): if present, attributions between
 *     lastActiveDate and this date soft-warn (real freelance piece is possible).
 *     Past this date, hard-block — parser garbage.
 *     For deceased critics, never set freelanceUntilDate.
 *
 * Behavior of `validateTemporalAttribution`:
 *   - Returns { ok: true } if attribution is plausible.
 *   - Returns { ok: false, reason } if criticName has a hard cutoff and
 *     publishDate is past it.
 *   - Returns { ok: true, warning } if it's a soft case (freelancer).
 */

'use strict';

const RETIRED_CRITICS = [
  // Deceased
  { name: 'Charles Isherwood', lastActiveDate: null }, // explicitly NOT retired — alive at WSJ
  { name: 'Terry Teachout', lastActiveDate: '2022-01-13', reason: 'died 2022-01-13' },
  { name: 'Howard Kissel', lastActiveDate: '2012-02-24', reason: 'died 2012-02-24' },
  { name: 'Clive Barnes', lastActiveDate: '2008-11-19', reason: 'died 2008-11-19' },
  { name: 'John Simon', lastActiveDate: '2019-11-24', reason: 'died 2019-11-24' },
  { name: 'Michael Feingold', lastActiveDate: '2022-11-02', reason: 'died 2022-11-02' },

  // Retired NYT chief critics
  { name: 'Ben Brantley', lastActiveDate: '2020-10-30', freelanceUntilDate: '2023-12-31', reason: 'retired NYT 2020-10-30; rare freelance pieces through ~2023' },
  { name: 'Bruce Weber', lastActiveDate: '2010-12-31', reason: 'left NYT theater desk ~2010' },
  { name: 'Frank Rich', lastActiveDate: '1994-03-01', reason: 'left NYT as critic 1994' },

  // Other long-retired
  { name: 'Linda Winer', lastActiveDate: '2017-07-01', reason: 'retired Newsday 2017' },
  { name: 'John Lahr', lastActiveDate: '2013-12-31', reason: 'retired New Yorker ~2013' },
  { name: 'Marilyn Stasio', lastActiveDate: '2020-12-31', freelanceUntilDate: '2023-12-31', reason: 'semi-retired Variety ~2020' },
  { name: 'Jeremy Gerard', lastActiveDate: '2020-01-01', freelanceUntilDate: '2023-12-31', reason: 'mostly retired ~2020' },
  { name: 'Peter Marks', lastActiveDate: '2024-12-31', freelanceUntilDate: '2026-12-31', reason: 'WaPo ended theater desk 2024' },
];

// Outlet tenures (BRO-5243): a critic who joined an outlet on a known date
// cannot have written its reviews before then. The legacy LLM web-search step
// credited Terry Teachout's WSJ reviews (2017-2021) to his successor; 3 showed
// under Isherwood's name on the live site and one invented row double-counted
// WSJ. outletId is the canonical id (normalizeOutlet). lastActiveDate is the
// other end (BRO-9183): a critic who left. Vulture's Sea Wall/A Life (2019, by
// Sara Holdren) and Heathers (2025, by Jackson McHenry) stayed credited to Jesse
// Green, who had moved to the Times, so he showed twice on one show.
const OUTLET_TENURES = [
  { name: 'Charles Isherwood', outletId: 'wsj', firstActiveDate: '2022-01-14', reason: "succeeded Terry Teachout as WSJ critic after Teachout's death on 2022-01-13" },
  { name: 'Jesse Green', outletId: 'vulture', lastActiveDate: '2017-05-31', reason: 'left New York Magazine/Vulture for The New York Times, May 2017' },
];

const _retiredIndex = (() => {
  const map = new Map();
  for (const e of RETIRED_CRITICS) {
    if (e.lastActiveDate) map.set(e.name.toLowerCase(), e);
  }
  return map;
})();

/**
 * Validate that an attribution is temporally plausible.
 *
 * @param {string} criticName
 * @param {string} publishDate - ISO date or YYYY-MM-DD; can also accept "Month D, YYYY" forms.
 * @param {string|null} [outletId] - canonical outlet id; enables the OUTLET_TENURES check.
 * @returns {{ok: boolean, reason?: string, warning?: string, hardBlock?: boolean}}
 */
function validateTemporalAttribution(criticName, publishDate, outletId = null) {
  if (!criticName || !publishDate) return { ok: true };
  const pubIso = _toIso(publishDate);
  if (!pubIso) return { ok: true };

  if (outletId) {
    const name = String(criticName).toLowerCase();
    const tenure = OUTLET_TENURES.find((t) => t.outletId === outletId && t.name.toLowerCase() === name);
    if (tenure && tenure.firstActiveDate && pubIso < tenure.firstActiveDate) {
      return {
        ok: false,
        hardBlock: true,
        reason: `${criticName} joined ${outletId} on ${tenure.firstActiveDate} (${tenure.reason}). Article publishDate ${pubIso} cannot be authored by them there.`,
      };
    }
    if (tenure && tenure.lastActiveDate && pubIso > tenure.lastActiveDate) {
      return {
        ok: false,
        hardBlock: true,
        reason: `${criticName} left ${outletId} by ${tenure.lastActiveDate} (${tenure.reason}). Article publishDate ${pubIso} cannot be authored by them there.`,
      };
    }
  }

  const entry = _retiredIndex.get(String(criticName).toLowerCase());
  if (!entry) return { ok: true };

  if (pubIso <= entry.lastActiveDate) return { ok: true };

  // Inside freelance window — soft warn but accept.
  if (entry.freelanceUntilDate && pubIso <= entry.freelanceUntilDate) {
    return {
      ok: true,
      warning: `Attribution to ${criticName} after ${entry.lastActiveDate} but inside freelance window through ${entry.freelanceUntilDate} (${entry.reason}). Possible freelance piece — verify byline.`,
    };
  }

  // Past freelance window OR no freelance window: hard-block.
  return {
    ok: false,
    hardBlock: true,
    reason: `${criticName} is past their last-active date (${entry.lastActiveDate}${entry.freelanceUntilDate ? `; freelance through ${entry.freelanceUntilDate}` : ''}; ${entry.reason}). Article publishDate ${pubIso} cannot be authored by them.`,
  };
}

function _toIso(d) {
  if (!d) return null;
  const s = String(d);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  // "February 15th, 2019" (Show Score's form) does not parse; without this the guard passed every such date (BRO-9183).
  const t = Date.parse(s.replace(/\b(\d{1,2})(?:st|nd|rd|th)\b/i, '$1'));
  if (!isNaN(t)) return new Date(t).toISOString().slice(0, 10);
  return null;
}

module.exports = { validateTemporalAttribution, RETIRED_CRITICS, OUTLET_TENURES };
