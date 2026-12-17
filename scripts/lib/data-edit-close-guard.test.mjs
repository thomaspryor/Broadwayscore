import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { applyDataEdit } = require('./data-edit-action.js');

const TODAY = '2026-12-15';
const run = (show, newValue = 'closed', oldValue = show.status) => {
  const data = { shows: [{ id: 'x', ...show }] };
  const res = applyDataEdit(data, { type: 'data-edit', file: 'shows.json', showId: 'x', field: 'status', oldValue, newValue }, { today: TODAY });
  return { res, row: data.shows[0] };
};

test('refuses closing before a future closingDate', () => {
  const { res, row } = run({ status: 'open', closingDate: '2027-01-10' });
  assert.equal(res.ok, false);
  assert.match(res.reason, /2027-01-10/);
  assert.equal(row.status, 'open');
});
test('closing day itself stays open (refused)', () => {
  assert.equal(run({ status: 'open', closingDate: TODAY }).res.ok, false);
});
test('allows once closingDate has passed', () => {
  const { res, row } = run({ status: 'open', closingDate: '2026-12-14' });
  assert.equal(res.ok, true);
  assert.equal(row.status, 'closed');
});
test('allows when no closingDate', () => {
  assert.equal(run({ status: 'open' }).res.ok, true);
});
test('"Closed " variant is caught too', () => {
  assert.equal(run({ status: 'open', closingDate: '2027-01-10' }, 'Closed ').res.ok, false);
});
test('already-closed replay is not refused', () => {
  assert.equal(run({ status: 'closed', closingDate: '2027-01-10' }, 'closed', 'open').res.ok, true);
});
test('other status changes unaffected', () => {
  assert.equal(run({ status: 'previews', closingDate: '2027-01-10' }, 'open').res.ok, true);
});

const runField = (show, field, newValue, oldValue) => {
  const data = { shows: [{ id: 'x', ...show }] };
  return applyDataEdit(data, { type: 'data-edit', file: 'shows.json', showId: 'x', field, oldValue, newValue }, { today: TODAY });
};
test('plan order close-then-future-closingDate: the date write is refused', () => {
  const data = { shows: [{ id: 'x', status: 'open', closingDate: null }] };
  const base = { type: 'data-edit', file: 'shows.json', showId: 'x' };
  const a = applyDataEdit(data, { ...base, field: 'status', oldValue: 'open', newValue: 'closed' }, { today: TODAY });
  const b = applyDataEdit(data, { ...base, field: 'closingDate', oldValue: null, newValue: '2027-01-10' }, { today: TODAY });
  assert.equal(a.ok && b.ok, false, 'one of the two must be refused');
  assert.equal(data.shows[0].status === 'closed' && data.shows[0].closingDate === '2027-01-10', false);
});
test('closingDate edits on open or already-past-closed shows are unaffected', () => {
  assert.equal(runField({ status: 'open', closingDate: null }, 'closingDate', '2027-01-10', null).ok, true);
  assert.equal(runField({ status: 'closed', closingDate: '2026-01-01' }, 'closingDate', '2026-02-01', '2026-01-01').ok, true);
});
test('case-variant stored status "Closed " counts as already closed (replay not refused)', () => {
  assert.equal(run({ status: 'Closed ', closingDate: '2027-01-10' }, 'closed', 'Closed ').res.ok, true);
});
