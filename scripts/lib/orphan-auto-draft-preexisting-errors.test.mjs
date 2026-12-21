// BRO-9723: a pre-existing validate-data error must not block a clean orphan auto-draft; a draft that adds an error is undone.
// Calls the real functions the script uses (validateRun + draftVerdict); the last test pins the script's wiring.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const D = require('./orphan-auto-draft.js');

const SEAGULL = "❌ ERROR: [wrong-production-by-date] the-seagull-globe-off-west-end-2026/timeout-london--andrzej-lukowski.json: review dated 2026-05-01 is 40d before the show's earliest date";
const COUNT = (n) => `❌ ERROR: Only ${n} shows (baseline 6500)`;
const NEW_ERR = '❌ ERROR: [schema] jacob-marleys-christmas-carol-broadway-2026: missing field';
const run = (status, ...errs) => D.validateRun(status, [...errs, errs.length ? `\n❌ FAILED: ${errs.length} error(s) found` : ''].join('\n'));
const ID = 'jacob-marleys-christmas-carol-broadway-2026';

test('pre-existing error does not block a clean draft', () => {
  const known = run(1, SEAGULL).errs;
  assert.equal(known.length, 1);
  assert.equal(D.draftVerdict(run(1, SEAGULL), known, ID).undo, false);
});

test('a draft that adds an error is undone', () => {
  const known = run(1, SEAGULL).errs;
  const v = D.draftVerdict(run(1, SEAGULL, NEW_ERR), known, ID);
  assert.equal(v.undo, true);
  assert.equal(v.errors.length, 1);
  assert.match(v.errors[0], /missing field/);
});

test('clean data before, new error after is undone; clean after is kept', () => {
  assert.equal(D.draftVerdict(run(1, NEW_ERR), [], ID).undo, true);
  assert.equal(D.draftVerdict(run(0), [], ID).undo, false);
});

test('a count that drifts because of the add is the same pre-existing error', () => {
  assert.equal(D.draftVerdict(run(1, COUNT(101)), run(1, COUNT(100)).errs, ID).undo, false);
});

test('a crash is never "no new errors", even when it printed a pre-existing error or crashed before too', () => {
  const crashNoLines = D.validateRun(1, 'TypeError: boom');
  assert.equal(crashNoLines.crashed, true);
  assert.equal(D.draftVerdict(crashNoLines, [], ID).undo, true);
  const crashAfterKnown = D.validateRun(1, SEAGULL); // error line but no "FAILED:" summary
  assert.equal(crashAfterKnown.crashed, true);
  assert.equal(D.draftVerdict(crashAfterKnown, crashAfterKnown.errs, ID).undo, true);
});

test('retry of an interrupted add: errors naming the draft id are not grandfathered by the snapshot', () => {
  const r = run(1, NEW_ERR);
  assert.equal(D.draftVerdict(r, r.errs, ID).undo, true);
  assert.equal(D.draftVerdict(r, r.errs, undefined).undo, false);
});

test('script wires draftVerdict + snapshot, and has no clean-pre-check requirement', () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'auto-draft-orphan-productions.js'), 'utf8');
  assert.match(src, /D\.draftVerdict\(run, knownErrs, spec\.id\)/);
  assert.match(src, /knownErrs = snap\.errs/);
  assert.doesNotMatch(src, /validateDataOk|skipping this run'\)/);
});
