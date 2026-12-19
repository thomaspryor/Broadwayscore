'use strict';
/**
 * wrong-production-show-check.js (BRO-7302): the two wrong-production nets validate-data.js
 * runs over data/shows.json. BRO-7290 landed them as advisory warnings; they were 0 for a
 * week of data-health-check runs, so validate-data now fails on them (CLAUDE.md §19).
 *
 *  - badIbdb:      a show whose ibdbUrl points at an older production (ibdb-year-guard)
 *  - disjointCast: a cast array with zero overlap with the Playbill castBilling (cast-billing-overlap)
 *
 * A legitimate hit is cleared at the data (fix the ibdbUrl / cast), not by a baseline.
 */
const { ibdbUrlRejectReason } = require('./ibdb-year-guard');
const { castDisjointFromBilling } = require('./cast-billing-overlap');

/** @returns {{ badIbdb: {show: object, why: string}[], disjointCast: object[] }} */
function findWrongProductionShows(shows) {
  const list = Array.isArray(shows) ? shows : [];
  const badIbdb = list
    .map((s) => ({ show: s, why: ibdbUrlRejectReason(s, s.ibdbUrl) }))
    .filter((x) => x.why);
  const disjointCast = list.filter((s) => castDisjointFromBilling(s));
  return { badIbdb, disjointCast };
}

module.exports = { findWrongProductionShows };
