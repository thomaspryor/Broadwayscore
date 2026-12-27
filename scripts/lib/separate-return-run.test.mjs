// A show that comes back months later on the same TodayTix id is a new run. It must not reopen
// or stretch the old row, and discovery must not skip it as already listed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isSeparateReturnRun, priorRunLink, returnRunId, rowForTodayTixListing } = require('./separate-return-run.js');
const { refreshTodayTixDates } = require('../update-show-status.js');
const { newRowDuplicate } = require('./add-show-action.js');
const { duplicateOfCandidate, fragmentDuplicateOfCandidate } = require('./shows-duplicate-rule.js');
const { checkForDuplicate, findSameTitleTwinIfNoOpeningDate } = require('./deduplication.js');

const oldRun = (over = {}) => ({
  id: 'a-return-show-off-broadway-2026', title: 'A Return Show', slug: 'a-return-show-off-broadway', status: 'closed',
  category: 'off-broadway', market: 'broadway', venue: 'Theater 555', todaytixId: 4242,
  previewsStartDate: '2026-03-18', openingDate: '2026-03-26', closingDate: '2026-04-25', ...over,
});
const listing = (startDate, endDate) => ({ id: 4242, displayName: 'A Return Show', areRegularTicketsAvailable: true, startDate, endDate });
const refresh = (shows, tt) => refreshTodayTixDates({ shows }, [], { fetchShows: async () => [tt] });

test('a return months later leaves the closed run closed, with its own dates', async () => {
  const row = oldRun();
  const res = await refresh([row], listing('2027-01-28', '2027-02-27'));
  assert.equal(row.status, 'closed');
  assert.equal(row.closingDate, '2026-04-25');
  assert.equal(res.blockedReopens[0].reason, 'separate-return-run');
});

test('a run closed too early still reopens: its listing start is the original one', async () => {
  const row = oldRun();
  await refresh([row], listing('2026-03-18', '2027-02-27'));
  assert.equal(row.status, 'open');
  assert.equal(row.closingDate, '2027-02-27');
});

test('a run still open is not stretched over the gap to a return already on sale, but a real extension applies', async () => {
  const row = oldRun({ status: 'open' });
  await refresh([row], listing('2027-01-28', '2027-02-27'));
  assert.equal(row.closingDate, '2026-04-25');
  await refresh([row], listing('2026-03-18', '2026-05-30'));
  assert.equal(row.closingDate, '2026-05-30');
});

test('discovery adds the return as a new row, then matches it to that row', () => {
  const candidate = { title: 'A Return Show', slug: 'a-return-show', venue: 'Theater 555', category: 'off-broadway',
    todaytixId: 4242, openingDate: null, previewsStartDate: '2027-01-28', closingDate: '2027-02-27' };
  const old = oldRun();
  assert.equal(rowForTodayTixListing([old], candidate), null);
  assert.equal(checkForDuplicate(candidate, [old], { creditTypoGuard: true }).isDuplicate, false);
  assert.equal(findSameTitleTwinIfNoOpeningDate(candidate, [old]), null);
  const added = oldRun({ id: 'a-return-show-off-broadway-2027', status: 'upcoming', previewsStartDate: '2027-01-28', openingDate: null, closingDate: '2027-02-27' });
  assert.equal(rowForTodayTixListing([added, old], candidate), added);
  // The gates between discovery and shows.json let it through beside the old row on the same id.
  assert.equal(newRowDuplicate([old], added, [], { ticketOnly: true }), null);
  assert.equal(duplicateOfCandidate([old], added), null);
  assert.equal(fragmentDuplicateOfCandidate([old], added), null);
  // An unconfirmed start is still a stated start; no start at all stays with the row we have.
  assert.equal(rowForTodayTixListing([old], { ...candidate, previewsStartDate: null, unconfirmedStartDate: '2027-01-28' }), null);
  assert.equal(rowForTodayTixListing([old], { ...candidate, previewsStartDate: null }), old);
});

test('a move to another theatre is a new run at any gap; a longer name for the same theatre is not', () => {
  const next = (venue) => ({ ...listing('2026-05-08', '2026-09-01'), venue });
  assert.equal(isSeparateReturnRun(oldRun(), next('DR2 Theatre')), true);
  assert.equal(isSeparateReturnRun(oldRun(), next({ name: 'Theater 555' })), false);
  assert.equal(isSeparateReturnRun(oldRun({ venue: '92NY Buttenwieser Hall' }), next('92NY Buttenwieser Hall at The Arnhold Center')), false);
});

test('a listing with no tickets on sale never adds a row: its dates may be stale', () => {
  const candidate = { title: 'A Return Show', previewsStartDate: '2027-01-28', todaytixBookable: false };
  const old = oldRun();
  assert.equal(rowForTodayTixListing([old], candidate), old);
  assert.equal(rowForTodayTixListing([old], { ...candidate, todaytixBookable: true }), null);
  assert.equal(rowForTodayTixListing(undefined, candidate), null);
});

test('short gaps, unknown dates and repertory houses stay one run', () => {
  assert.equal(isSeparateReturnRun(oldRun(), listing('2026-05-20')), false);
  assert.equal(isSeparateReturnRun(oldRun({ closingDate: null }), listing('2027-01-28')), false);
  assert.equal(isSeparateReturnRun(oldRun(), listing('null')), false);
  assert.equal(isSeparateReturnRun(oldRun({ venue: 'Repertorio Español' }), listing('2027-01-28')), false);
});

test('a return in the same year gets its own id, with the year still last', () => {
  assert.equal(returnRunId('that-math-show-off-broadway-2026'), 'that-math-show-return-off-broadway-2026');
  assert.equal(returnRunId('a-show-off-west-end-2026'), 'a-show-return-off-west-end-2026');
  assert.equal(returnRunId('a-show-2026'), 'a-show-return-2026');
});

test('the new row links to the latest earlier run and leaves its reviews there', () => {
  const link = priorRunLink([oldRun(), oldRun({ id: 'older', closingDate: '2024-01-01' })]);
  assert.deepEqual(link, { id: 'a-return-show-off-broadway-2026', venue: 'Theater 555', openingDate: '2026-03-26',
    closingDate: '2026-04-25', inheritReviews: false, previewsStartDate: '2026-03-18' });
  assert.equal(priorRunLink([]), null);
  // Row order in the file does not matter, and an undated row does not hide a dated one.
  const undated = oldRun({ id: 'undated', closingDate: '2026-08-01', openingDate: null, previewsStartDate: null });
  assert.equal(priorRunLink([undated, oldRun()]).id, 'a-return-show-off-broadway-2026');
});

test('with two closed runs on one id, the later one decides, whatever the file order', async () => {
  const older = oldRun({ id: 'older', closingDate: '2024-01-01' });
  for (const shows of [[older, oldRun()], [oldRun(), older]]) {
    const res = await refresh(shows, listing('2027-01-28', '2027-02-27'));
    assert.equal(res.blockedReopens[0].id, 'a-return-show-off-broadway-2026');
  }
});

test('a run put back past its old closing before it began moves to the new dates and is not opened', async () => {
  const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const soon = () => oldRun({ status: 'upcoming', previewsStartDate: day(5), openingDate: day(12), closingDate: day(40) });
  const row = soon();
  await refresh([row], listing(day(100), day(150)));
  assert.deepEqual([row.status, row.previewsStartDate, row.openingDate, row.closingDate], ['upcoming', day(100), null, day(150)]);
  assert.equal(row.closingExtensions, undefined);
  // Later weeks of the same run, and a hand-set date, stay.
  assert.equal(isSeparateReturnRun(soon(), listing(day(100), day(150))), false);
  const recycled = { ...listing(day(100), day(150)), displayName: 'Something Else' };
  for (const [r, tt] of [[soon(), recycled], [soon(), listing(day(20), day(40))], [{ ...soon(), humanCorrectedOpeningDate: true }, listing(day(100), day(150))]]) {
    await refresh([r], tt);
    assert.equal(r.previewsStartDate, day(5));
  }
});

test('a return on sale does not count as the earlier run still playing', async () => {
  const listed = await refresh([oldRun({ status: 'open' })], listing('2026-03-18', '2026-04-25'));
  assert.equal(listed.ttActiveShowIds.size, 1);
  const returned = await refresh([oldRun({ status: 'open' })], listing('2027-01-28', '2027-02-27'));
  assert.equal(returned.ttActiveShowIds.size, 0);
});

test('a theatre whose name merely starts another name is a different theatre', () => {
  const next = { ...listing('2026-05-08', '2026-09-01'), venue: 'Parkside Hall' };
  assert.equal(isSeparateReturnRun(oldRun({ venue: 'Park' }), next), true);
});
