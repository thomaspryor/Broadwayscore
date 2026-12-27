'use strict';
// BRO-8502: CLI exit decision for gather-reviews.js. Every requested id unknown
// => exit 2 (a typo'd or retired id must not give a green run that gathered nothing).
// Some unknown => exit 0 (a removed show in a multi-show cron list must not turn the run red),
// but list them so the run log and GITHUB_OUTPUT show it. Pure; CLI path only.
const NOT_FOUND = 'Show not found';

function decideGatherExit(results, requestedIds) {
  const list = Array.isArray(results) ? results : [];
  const unknownShowIds = list.filter(r => r && r.error === NOT_FOUND).map(r => r.showId).filter(Boolean);
  const requested = Array.isArray(requestedIds) ? requestedIds.length : list.length;
  const allUnknown = requested > 0 && list.length === requested && list.every(r => r && r.error === NOT_FOUND);
  return { exitCode: allUnknown ? 2 : 0, unknownShowIds, allUnknown };
}

module.exports = { decideGatherExit, NOT_FOUND };
