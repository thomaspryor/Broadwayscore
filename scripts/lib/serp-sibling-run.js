'use strict';

const { toDateMs } = require('./date-utils');
const { normalizeRoutingTitle } = require('./routing-title');
const { classifyClassAContamination, isClassAExempt } = require('./cross-market-contamination');
const { isWithinPriorRun } = require('./wrong-production-autoclear');

// Only an explicit search-result date is evidence. Never infer a date from a URL.
function siblingRunForCandidate(show, shows, date) {
  if (!show || !date || !Array.isArray(shows)) return null;
  const parse = value => toDateMs(value);
  const published = parse(date);
  if (!published || !Number.isFinite(published) || isClassAExempt(show, date, parse)
      || isWithinPriorRun(new Date(published), show.priorRuns)) return null;
  const title = normalizeRoutingTitle(show.title);
  if (!title) return null;
  const siblings = shows.filter(s => s.id !== show.id && normalizeRoutingTitle(s.title) === title && s.openingDate);
  const result = classifyClassAContamination(published, parse(show.openingDate), siblings.map(s => parse(s.openingDate)));
  return result.isClassA ? siblings[result.sibIndex].id : null;
}
module.exports = { siblingRunForCandidate };
