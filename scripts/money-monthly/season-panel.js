'use strict';
// BRO-9568 (owner, Dec 18: "All three"): the money email's season table and season box office, built the
// same way generate.mjs builds them, for the /biz pages. One builder (lib.buildIssue) and one set of words
// (season-words.js), so the site and the email never show two different numbers for the same day.
//
// Inputs that live in TypeScript (the site's profitability display and season-profile.ts) are passed in,
// because generate.mjs loads them through tsx and the Next build imports them directly.
const L = require('./lib');
const W = require('./season-words');
const { makeCapEstimator } = require('../lib/cap-comparables');
const { liveModelRun } = require('../lib/model-drift');
const { ALL_LIVE_OPTS } = require('../lib/recoupment-model');
const { makeGrossesLookup } = require('../lib/grosses-lookup');

// Last season's paid back as of the same date a year ago: the live model on the grosses up to that date
// (owner, Dec 18), as generate.mjs does it. A show the model cannot replay reads n/a, never an error.
function makeReturnedAsOf(grosses, grossesHistory) {
  const lookup = makeGrossesLookup(grosses, grossesHistory);
  return (show, c, asOf) => {
    let r;
    try { r = liveModelRun(show, c, lookup, { ...ALL_LIVE_OPTS, asOf, ignoreReportedOutcome: true }); } catch (e) { console.warn(`season panel: paid back as of ${asOf} left out for ${show.slug || show.id}: ${e && e.message}`); return null; }
    const pct = r && r.result && Number.isFinite(r.result.recoupmentPctCentral) ? r.result.recoupmentPctCentral : null;
    return pct == null ? null : Math.min(99, Math.max(0, pct)) / 100;
  };
}

/**
 * @param {object} o
 * @param {object} o.commercial  commercial.json `shows`
 * @param {object[]} o.shows     shows.json `shows`
 * @param {object} o.grosses     grosses.json (whole file)
 * @param {object} o.grossesHistory grosses-history.json (whole file)
 * @param {string} o.today       YYYY-MM-DD, New York date
 * @param {(show: object) => object|null} [o.profitOf] the site's profitability display for a show
 * @param {{ isOwnEstimate: Function, returnedCapitalShare: Function }} [o.seasonProfile] season-profile.ts
 */
function buildSeasonPanel({ commercial, shows, grosses, grossesHistory, today, profitOf = null, seasonProfile = null }) {
  const season = L.seasonOf(today);
  const window = { start: season.start, end: today, label: season.label, monthKey: today.slice(0, 7), catchup: true };
  const capitalOf = seasonProfile ? L.makeCapitalOf(seasonProfile, makeCapEstimator(shows, commercial)) : null;
  const returnedAsOf = grosses && grossesHistory ? makeReturnedAsOf(grosses, grossesHistory) : null;
  const issue = L.buildIssue({ commercial, shows, snapshot: null, window, grossesWeeks: grossesHistory ? grossesHistory.weeks : null, profitOf, capitalOf, returnedAsOf });
  // A season-to-date comparison needs every week matched to a week a year earlier; one gap hides it.
  if (!issue.seasonBox && grossesHistory && Object.keys(grossesHistory.weeks || {}).some((k) => k > season.start && k <= today)) {
    console.warn(`season panel: no season box office for ${season.label} although weeks are on file (a week with no match a year earlier?)`);
  }
  return {
    season: season.label,
    scoreboard: issue.scoreboard ? W.scoreboardWords(issue.scoreboard, issue.prevScoreboard, issue.sameScoreboard, issue.projection) : null,
    box: issue.seasonBox ? W.boxOfficeWords(issue.seasonBox, window) : null,
  };
}

module.exports = { buildSeasonPanel };
