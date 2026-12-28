import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { applyReviewFieldEdit, executeReviewFieldEditIn } = require('../../scripts/lib/review-field-edit');
const { duplicateOfExclusion } = require('../../scripts/lib/duplicate-of-exclusion');
const stamp = { fixId: 'bro-10092', at: '2026-12-28T00:00:00.000Z' };
const copy = 'ny1--published-935-pm-et-oct-02-2019.json';
const keep = 'ny1--roma-torre.json';

function apply(records, file, field, oldValue, newValue) {
  return applyReviewFieldEdit(records[file], { field, oldValue, newValue }, stamp, {
    file, readSibling: name => records[name] || null, fileCount: Object.keys(records).length,
  });
}

for (const field of ['duplicateOf', 'duplicateTextOf']) {
  test(`approved duplicateOf refuses a reciprocal ${field} without changing either record`, () => {
    const records = { [copy]: {}, [keep]: { [field]: copy } };
    const before = structuredClone(records);
    const result = apply(records, copy, 'duplicateOf', null, keep);
    assert.equal(result.ok, false);
    assert.match(result.reason, /cycle/);
    assert.deepEqual(records, before);
  });
}

test('cycle guard follows longer paths and the second pointer of a branching target', () => {
  const records = { [copy]: {}, [keep]: { duplicateOf: 'end.json', duplicateTextOf: 'middle.json' },
    'middle.json': { duplicateOf: copy }, 'end.json': {} };
  assert.equal(apply(records, copy, 'duplicateOf', null, keep).ok, false);
  assert.equal(apply(records, copy, 'duplicateOf', null, copy).ok, false, 'self pointer');
});

test('clear then set retains Roma Torre as the only copy at the real exclusion gate', t => {
  const records = { [copy]: {}, [keep]: { duplicateTextOf: copy } };
  const clear = apply(records, keep, 'duplicateTextOf', copy, null);
  assert.equal(clear.ok, true, clear.reason);
  records[keep] = clear.record;
  const set = apply(records, copy, 'duplicateOf', null, keep);
  assert.equal(set.ok, true, set.reason);
  records[copy] = set.record;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-cycle-fixture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [file, record] of Object.entries(records)) fs.writeFileSync(path.join(dir, file), JSON.stringify(record));
  const survivors = Object.entries(records).filter(([file, record]) => !duplicateOfExclusion(record, path.join(dir, file), {
    referenceExcluded: () => false, inheritedFlag: () => null,
  }).reason).map(([file]) => file);
  assert.deepEqual(survivors, [keep]);
});

test('acyclic pairs stay allowed and compare-and-set still refuses stale plans', () => {
  const records = { [copy]: {}, [keep]: {} };
  assert.equal(apply(records, copy, 'duplicateOf', null, keep).ok, true);
  assert.equal(apply(records, copy, 'duplicateOf', 'old.json', keep).ok, false);
});

test('executor supplies the sibling graph and refuses before writing approved stamps', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-cycle-executor-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'fixture-show'); fs.mkdirSync(dir);
  const records = { [copy]: {}, [keep]: { duplicateTextOf: copy } };
  for (const [file, record] of Object.entries(records)) fs.writeFileSync(path.join(dir, file), JSON.stringify(record));
  const result = executeReviewFieldEditIn(root, { file: `fixture-show/${copy}`, field: 'duplicateOf', oldValue: null, newValue: keep }, stamp);
  assert.equal(result.ok, false);
  assert.match(result.reason, /cycle/);
  for (const [file, record] of Object.entries(records)) assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, file))), record);
});
