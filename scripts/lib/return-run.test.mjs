import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { isReturnRun } = createRequire(import.meta.url)('./return-run.js');

const show = (venue, openingDate, priorRuns) => ({ venue, openingDate, priorRuns });

test('an encore at the same theatre is a return (Degenerates)', () => {
  assert.equal(isReturnRun(show('Playwrights Horizons', '2026-12-15',
    [{ venue: 'Playwrights Horizons/Peter Jay Sharp Theater', openingDate: '2026-09-29', closingDate: '2026-11-08' }])), true);
});

test('a transfer to another theatre is an opening (Pride)', () => {
  assert.equal(isReturnRun(show('Bridge Theatre', '2026-11-25', [{ venue: 'Dorfman Theatre', closingDate: '2026-09-12' }])), false);
});

test('a run years ago at the same theatre is not a return (Miles for Mary)', () => {
  assert.equal(isReturnRun(show('Playwrights Horizons', '2027-02-23', [{ venue: 'Playwrights Horizons', closingDate: '2018-02-25' }])), false);
});

test('missing dates, venues or prior runs are never a return', () => {
  assert.equal(isReturnRun(null), false);
  assert.equal(isReturnRun(show('A', '2026-12-15', undefined)), false);
  assert.equal(isReturnRun(show('A', null, [{ venue: 'A', closingDate: '2026-11-01' }])), false);
  assert.equal(isReturnRun(show('A', '2026-12-15', [{ venue: 'A', closingDate: null }])), false);
});
