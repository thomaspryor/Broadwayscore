/** BRO-10187: one ticket per problem, and the one number that says whether old problems really stop. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { oneTicketPlan, writeCovers } = require('../recurrence-detector.js');
const rc = require('./recurrence-classes.js');
const H = require('./health-row-history.js');
const { coveredRowTitles, markTrackedReportOnly } = require('./digest-autofix.js');
const { checkCasesCovered, COMES_BACK_HEADING } = require('./root-cause-cases-covered.js');
const { plainHealthLine } = require('./autonomous-email-render.js');

const title = 'BSC Daily: Sync: baseline drift';
const key = rc.cardClassKey({ title });
const cases = [{ identifier: 'BRO-1', title }, { identifier: 'BRO-2', title: 'BSC Daily: Quality: something else' }];
const subjects = new Set();

test('no root card is filed while the digest ticket for the problem is open', () => {
  const cls = { key, instances: ['BRO-1'] };
  assert.equal(oneTicketPlan([cls], cases, [{ identifier: 'BRO-9', title }], subjects).hold.get(key), 'BRO-9');
  assert.equal(oneTicketPlan([cls], cases, [], subjects).hold.size, 0);
  // One held for an owner answer is worked by nobody, so it does not stop the root card.
  assert.equal(oneTicketPlan([cls], cases, [{ identifier: 'BRO-9', title, description: 'DECISION NEEDED: pay?' }], subjects).hold.size, 0);
});

test('an open root card learns which digest row it answers for, and the digest then files no second ticket', async () => {
  const root = { id: 'r', identifier: 'BRO-5', title: 'Root cause', description: rc.markerLine(key) };
  const cls = { key, rootCause: 'BRO-5', instances: ['BRO-1', 'BRO-2'] };
  const { covers } = oneTicketPlan([cls], cases, [root], subjects);
  assert.deepEqual(covers.map((c) => c.lines), [['covers-digest-row: Sync: baseline drift']]);
  let written;
  await writeCovers(covers, { getIssue: async () => root, updateIssue: async (id, i) => { written = i.description; } });
  assert.ok(rc.rootCauseMarker(written));
  const plan = [{ title, name: 'Sync: baseline drift', state: 'needs-card' }];
  markTrackedReportOnly(plan, new Set(), coveredRowTitles([{ description: written }]));
  assert.equal(plan[0].state, 'tracked');
  assert.deepEqual(oneTicketPlan([cls], cases, [{ ...root, description: written }], subjects).covers, []);
});

test('a covers line Linear stored with escapes is still the same line', async () => {
  const root = { id: 'r', identifier: 'BRO-5', description: 'covers-digest-row: Sync: drift \\[a\\_b\\]' };
  let writes = 0;
  await writeCovers([{ identifier: 'BRO-5', lines: ['covers-digest-row: Sync: drift [a_b]'] }], { getIssue: async () => root, updateIssue: async () => { writes++; } });
  assert.equal(writes, 0);
});

test('a digest ticket for a problem that came back must say how many past cases the fix stops', () => {
  const report = 'Landed abc1234def on main.';
  assert.match(checkCasesCovered({ description: `${COMES_BACK_HEADING}\nIt has appeared 4 times`, report }).reason, /keeps coming back, and the report does not say/);
  assert.equal(checkCasesCovered({ description: 'first time', report }), null);
  assert.equal(checkCasesCovered({ description: COMES_BACK_HEADING, report: `${report} CASES-COVERED: 4 of 4` }), null);
});

test('old problems: a new one is not counted, a flapping one counts once, a stuck one counts every week', () => {
  const w = Date.parse('2026-12-21T00:00:00Z');
  const v = (name, ...ep) => [H.historyKey(name), { name, ep }];
  const h = Object.fromEntries([
    v('Sync: baseline drift', ['2026-11-01T09:00:00Z', '2026-12-28T09:00:00Z']),
    v('Quality: star-vs-score mismatch', ['2026-11-01T09:00:00Z', '2026-11-02T09:00:00Z'], ['2026-12-22T09:00:00Z', '2026-12-22T09:00:00Z'], ['2026-12-25T09:00:00Z', '2026-12-25T09:00:00Z']),
    v('Quality: Show Score gap', ['2026-12-22T09:00:00Z', '2026-12-27T09:00:00Z']),
    v('Push-retry deadman', ['2026-11-01T09:00:00Z', '2026-12-28T09:00:00Z']),
  ]);
  assert.deepEqual(H.oldProblemsInWeek(h, w).sort(), ['Quality: star-vs-score mismatch', 'Sync: baseline drift']);
  assert.deepEqual(H.oldProblemsInWeek(h, w - 7 * 864e5), ['Sync: baseline drift']);
  assert.equal(H.oldProblemsLine(h, Date.parse('2026-12-29T10:00:00Z')), 'Old problems still showing up: 2 in the week of 2026-12-21 (the 4 weeks before: 1, 1, 1, 1). It should fall.');
  assert.equal(H.oldProblemsLine({}), null);
  // A history that began mid-December has no earlier weeks to compare with; it must not claim zeros.
  const young = Object.fromEntries([v('Sync: baseline drift', ['2026-12-10T09:00:00Z', '2026-12-28T09:00:00Z'])]);
  assert.equal(H.oldProblemsLine(young, Date.parse('2026-12-29T10:00:00Z')), 'Old problems still showing up: 1 in the week of 2026-12-21. It should fall.');
  const line = rc.improvementLine({ share: { thisWeek: {}, lastWeek: {} }, recurringCount: 31, withRootCause: 7 }, 'Old problems: 2.');
  assert.match(line, /^Old problems: 2\. /);
  assert.doesNotMatch(line, /31 problems/);
});

test('jobs that passed when re-run are not counted as failing', () => {
  const name = 'Cron: failing every scheduled run';
  const one = '1 of 139 scheduled workflow(s) failed their last scheduled runs (3 in a row, 2 for weekly crons): check-push-ledger.yml (5+ in a row without finishing, last 2026-12-28). 4 passed when re-run since the last scheduled failure: audit-provisional-venues.yml, audit-time-bomb-tests.yml, detect-revivals-ibdb.yml, scrape-thestage-roundups.yml.';
  assert.equal(plainHealthLine(name, one), 'The scheduled "check push ledger" job has failed on every run');
  assert.match(plainHealthLine(name, one.replace('1 of 139', '12 of 139')), /^12 scheduled jobs/);
});
