'use strict';

// An allowlist shared by the provider and private-write processes.
// No provider modules or credentials belong in this dependency graph.
const DAY = 86400000;
const WEEK = 7 * DAY;
const day = ms => new Date(ms).toISOString().slice(0, 10);
const groups = ['otherGoogle', 'highestRated', 'offBroadway', 'westEnd', 'prices', 'teenBrowse', 'teenGuide'];
const bands = ['earlier', 'recent', 'provisional'];
const check = ok => { if (!ok) throw new Error('incomplete ticket report'); };

function windowFor(now) {
  const today = Date.parse(day(now));
  const end = today - (new Date(today).getUTCDay() + 6) % 7 * DAY;
  return { start: end - 9 * WEEK, end };
}

function cell() {
  return { entries: 0, withPartnerClick: 0, withPositiveOrder: 0,
    reversed: 0, unknownState: 0, nonPositive: 0, pending: 0, approved: 0, locked: 0,
    pendingCents: 0, approvedCents: 0, lockedCents: 0 };
}

// Check the private handoff file against an allowlist, including all dates
// and the rules for suppressing small amounts. Never publish raw input.
const outcomes = ['app', 'missingVisitor', 'missingReferral', 'unmatched', 'ambiguous', 'stale',
  'notPartner', 'notGoogle', 'routeMismatch', 'outsideVisit', 'outOfOrder', 'late', 'assigned'];
const states = ['pending', 'approved', 'locked'];
function validate(report) {
  const keys = (obj, fields) => check(obj && Object.keys(obj).length === fields.length &&
    fields.every(k => Object.hasOwn(obj, k)));
  const number = x => Number.isSafeInteger(x) && x >= 0;
  keys(report, ['start', 'recentStart', 'provisionalStart', 'untilExclusive', ...bands, 'totalActions', 'coverage']);
  const { start, end } = windowFor(report.untilExclusive);
  check(day(start) === report.start && day(start + 4 * WEEK) === report.recentStart &&
    day(start + 8 * WEEK) === report.provisionalStart && day(end) === report.untilExclusive);
  keys(report.coverage, outcomes);
  check(number(report.totalActions) && report.totalActions > 0 && Object.values(report.coverage).every(number) &&
    Object.values(report.coverage).reduce((a, b) => a + b, 0) === report.totalActions);
  let accounted = 0;
  for (const band of bands) {
    keys(report[band], groups);
    for (const page of Object.values(report[band])) {
      keys(page, Object.keys(cell()));
      check(Object.keys(page).every(k => k.endsWith('Cents') || number(page[k])));
      check(page.withPositiveOrder <= page.withPartnerClick && page.withPartnerClick <= page.entries);
      accounted += page.reversed + page.unknownState + page.nonPositive;
      for (const state of states) {
        accounted += page[state];
        const cents = page[state + 'Cents'];
        check(page[state] < 5 ? cents === null : number(cents) && cents >= page[state]);
      }
    }
  }
  check(accounted === report.coverage.assigned);
}


function jobFile() {
  const env = process.env;
  check(env.GITHUB_ACTIONS === 'true' && env.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
    env.GITHUB_REPOSITORY === 'thomaspryor/Broadwayscore' && env.GITHUB_REF === 'refs/heads/main');
  return require('node:path').join(env.RUNNER_TEMP, 'ticket-entry.json');
}

module.exports = { DAY, WEEK, day, groups, bands, check, windowFor, cell, outcomes, states, validate, jobFile };
