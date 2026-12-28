// BRO-9382: the create step is time-budgeted, so candidates it has never decided must be reached first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { sortForCreate } = require('./tour-roundup-candidate');

const row = (slug, extra = {}) => ({ key: `page:${slug}:2026-12-15`, tourScheduleSlug: slug, title: slug, ...extra });

test('undecided standalone candidates are tried before decided ones', () => {
  const out = sortForCreate([
    row('decided-a', { createOutcome: 'suggest' }),
    row('potted-potter'),
    row('decided-b', { createOutcome: 'skip-too-few-stops' }),
    row('another-new'),
  ]).map(c => c.tourScheduleSlug);
  assert.deepEqual(out, ['potted-potter', 'another-new', 'decided-a', 'decided-b']);
});

test('undecided first, then rank (unclassified last within a group); ties keep file order', () => {
  const out = sortForCreate([
    row('needs-class', { needsClassification: true }),
    row('decided', { createOutcome: 'suggest' }),
    row('new-1'),
    row('new-2'),
  ]).map(c => c.tourScheduleSlug);
  assert.deepEqual(out, ['new-1', 'new-2', 'needs-class', 'decided']);
});

test('an undecided standalone page is reached before decided parented tours (the Potted Potter starvation)', () => {
  const parented = n => ({ key: `p${n}`, title: `p${n}`, parentId: `show-${n}`, parent: `show-${n}`, createOutcome: 'suggest' });
  const rows = [parented(1), parented(2), row('potted-potter')];
  const out = sortForCreate(rows);
  assert.equal(out[0].tourScheduleSlug, 'potted-potter');
});

test('a row that only waited on the write cap stays undecided', () => {
  const { applyTourCreationResults, STANDALONE_CAP_SKIP } = require('./tour-roundup-candidate');
  const rows = [row('capped'), row('decided')];
  const changed = applyTourCreationResults(rows, [
    { candidate: rows[0].key, skip: STANDALONE_CAP_SKIP },
    { candidate: rows[1].key, outcome: 'suggest' },
  ]);
  assert.equal(changed, true);
  assert.equal(rows[0].createOutcome, undefined);
  assert.equal(rows[1].createOutcome, 'suggest');
});

test('rows the old code stamped suggest only for the write cap still sort as undecided', () => {
  const { STANDALONE_CAP_SKIP } = require('./tour-roundup-candidate');
  const out = sortForCreate([
    row('decided', { createOutcome: 'suggest', createReason: '' }),
    row('legacy-capped', { createOutcome: 'suggest', createReason: STANDALONE_CAP_SKIP }),
  ]).map(c => c.tourScheduleSlug);
  assert.deepEqual(out, ['legacy-capped', 'decided']);
});
