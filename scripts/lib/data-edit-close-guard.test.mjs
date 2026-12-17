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
