import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { announcedRunWindowProblem, undatedUpcomingProblem, undatedUpcomingFinding, undatedSeasonProblems } = require('../../scripts/lib/undated-show-guard');

const TODAY = '2026-12-19';
const window = { start: '2026-06-01', end: '2026-09-30', sourceUrl: 'https://example.org/season' };
const bocking = { id: 'bocking', title: 'Bocking', category: 'off-broadway', status: 'upcoming', venue: "Theatre at St. Clement's", announcedRunWindow: window };
const rope = { id: 'rope', title: 'Rope', category: 'off-broadway', status: 'open', venue: "Theater at St. Clement’s", openingDate: '2026-11-03' };

test('undated upcoming NY rows fail, including provisional and legacy Broadway rows', () => {
  for (const show of [bocking, { ...bocking, provisional: true }, { ...bocking, category: undefined }]) {
    assert.match(undatedUpcomingProblem(show), /no.*date.*announced/i);
  }
});

test('rollout warns only for the two existing upcoming offenders; new offenders still fail', () => {
  for (const id of ['bocking-off-broadway-2026', 'jackals-off-broadway-2026']) {
    const show = { ...bocking, id, announcedRunWindow: undefined };
    const before = structuredClone(show);
    assert.equal(undatedUpcomingFinding(show).severity, 'warning');
    assert.match(undatedUpcomingFinding(show).message, /no.*date.*announced/i);
    assert.deepEqual(show, before);
    assert.equal(undatedUpcomingFinding({ ...show, status: 'announced' }), null);
    assert.equal(undatedUpcomingFinding({ ...show, openingDate: '2027-01-15' }), null);
  }
  assert.equal(undatedUpcomingFinding({ ...bocking, id: 'new-undated-show', announcedRunWindow: undefined }).severity, 'error');
  assert.equal(undatedUpcomingFinding({ ...bocking, provisional: true }).severity, 'error');
  assert.equal(undatedUpcomingFinding({ ...bocking, category: 'west-end' }), null);
  assert.equal(undatedUpcomingFinding(null), null);
});

test('a repaired baseline row cannot hide an upcoming regression after its fix plan applies', () => {
  for (const id of ['bocking-off-broadway-2026', 'jackals-off-broadway-2026']) {
    assert.equal(undatedUpcomingFinding({ ...bocking, id }).severity, 'error');
    assert.equal(undatedUpcomingFinding({ ...bocking, id, announcedRunWindow: undefined,
      statusBackfillSource: 'BRO-9596: the undated upcoming status was corrected through a sourced plan.' }).severity, 'error');
  }
});

test('any real run date, other statuses and non-NY markets do not fail', () => {
  for (const field of ['openingDate', 'previewsStartDate', 'closingDate']) {
    assert.equal(undatedUpcomingProblem({ ...bocking, [field]: '2027-01-15' }), null);
  }
  for (const status of ['announced', 'open', 'previews', 'closed']) assert.equal(undatedUpcomingProblem({ ...bocking, status }), null);
  for (const category of ['west-end', 'off-west-end', 'regional', 'tour']) assert.equal(undatedUpcomingProblem({ ...bocking, category }), null);
  assert.equal(undatedUpcomingProblem(null), null);
  assert.equal(undatedUpcomingProblem({ ...bocking, category: undefined, market: 'west-end' }), null);
});

test('expired announced windows and later occupants are triaged without changing status or dates', () => {
  const show = { ...bocking, status: 'announced' };
  const before = structuredClone(show);
  const problems = undatedSeasonProblems(show, [show, rope], TODAY);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /window.*ended.*2026-09-30/);
  assert.match(problems[1], /rope.*2026-11-03.*verify/i);
  assert.deepEqual(show, before);
  assert.equal(undatedSeasonProblems({ ...show, announcedRunWindow: { ...window, start: '2026-09-01', end: '2026-12-31' } }, [rope], TODAY).length, 1);
  assert.equal(undatedSeasonProblems(show, [{ ...rope, status: 'closed' }], TODAY).length, 2);
});

test('venue succession needs a sourced window and a different production opening since that window', () => {
  const show = { ...bocking, announcedRunWindow: { ...window, end: '2026-12-31' } };
  for (const other of [
    { ...rope, openingDate: '2026-05-01' }, { ...rope, openingDate: '2027-01-01' },
    { ...rope, status: 'upcoming' }, { ...rope, category: 'west-end' },
    { ...rope, venue: "Theatre at St. Clement's - Studio" },
    { ...rope, venue: 'TBA' }, { ...rope, title: 'Bocking' }, { ...rope, id: 'bocking' },
  ]) assert.deepEqual(undatedSeasonProblems(show, [other], TODAY), []);
  for (const row of [
    { ...show, announcedRunWindow: undefined }, { ...show, announcedRunWindow: { start: window.start } },
    { ...show, announcedRunWindow: { ...window, start: '2027-01-01', end: '2027-06-30' } },
    { ...show, openingDate: '2027-01-15' }, { ...show, status: 'closed' },
  ]) assert.deepEqual(undatedSeasonProblems(row, [rope], TODAY), []);
});

test('season-window plans validate their dates and source', () => {
  assert.equal(announcedRunWindowProblem(window), null);
  assert.equal(announcedRunWindowProblem(null), null);
  for (const bad of [{}, [], { ...window, start: '2026-02-30' }, { ...window, end: '2025-01-01' }, { ...window, sourceUrl: 'javascript:alert(1)' }]) {
    assert.ok(announcedRunWindowProblem(bad));
  }
});

test('the real pending-fix executor accepts sourced windows and refuses invalid ones', () => {
  const { applyDataEdit } = require('../../scripts/lib/data-edit-action');
  const action = { type: 'data-edit', file: 'shows.json', showId: bocking.id, field: 'announcedRunWindow', oldValue: null, newValue: window };
  const data = { shows: [{ ...bocking, announcedRunWindow: null }] };
  assert.equal(applyDataEdit(data, action).ok, true);
  assert.deepEqual(data.shows[0].announcedRunWindow, window);
  assert.equal(applyDataEdit(data, { ...action, oldValue: window, newValue: { ...window, end: '2026-02-30' } }).ok, false);
  const cancel = { ...action, field: 'cancelledBeforeOpening', newValue: true };
  assert.equal(applyDataEdit(data, cancel).ok, false, 'close the cancelled run before applying its marker');
  data.shows[0].status = 'closed';
  assert.equal(applyDataEdit(data, { ...cancel, newValue: 'yes' }).ok, false);
  assert.equal(applyDataEdit(data, cancel).ok, true);
  assert.equal(data.shows[0].cancelledBeforeOpening, true);
});
