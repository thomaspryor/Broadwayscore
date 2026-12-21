// BRO-9723: a pre-existing validate-data error must not block a clean orphan auto-draft; a draft that adds an error is undone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const D = require('./orphan-auto-draft.js');

const SEAGULL = '❌ ERROR: [wrong-production-by-date] the-seagull-globe-off-west-end-2026/timeout-london--andrzej-lukowski.json: review dated 2026-05-01 is 40d before the show\'s earliest date';
const NEW_ERR = '❌ ERROR: [schema] jacob-marleys-christmas-carol-broadway-2026: missing field';
const out = (...errs) => ['Validating...', ...errs, '', `❌ FAILED: ${errs.length} error(s) found`].join('\n');

// Mirrors the script's decision: undo only when the add introduces an error outside the pre-add snapshot.
const undoNeeded = (beforeOut, afterOut) => D.newErrors(D.validateErrorSet(1, beforeOut), D.validateErrorSet(afterOut.includes('ERROR') ? 1 : 0, afterOut)).length > 0;

test('pre-existing error does not block a clean draft', () => {
  const known = D.validateErrorSet(1, out(SEAGULL));
  assert.deepEqual(known, [SEAGULL]);
  assert.deepEqual(D.newErrors(known, D.validateErrorSet(1, out(SEAGULL))), []);
  assert.equal(undoNeeded(out(SEAGULL), out(SEAGULL)), false);
});

test('a draft that adds an error is undone', () => {
  const known = D.validateErrorSet(1, out(SEAGULL));
  assert.deepEqual(D.newErrors(known, D.validateErrorSet(1, out(SEAGULL, NEW_ERR))), [NEW_ERR]);
  assert.equal(undoNeeded(out(SEAGULL), out(SEAGULL, NEW_ERR)), true);
});

test('clean before, new error after is undone; crash with no error line counts as a failure', () => {
  assert.deepEqual(D.validateErrorSet(0, 'ok'), []);
  assert.deepEqual(D.newErrors([], D.validateErrorSet(1, out(NEW_ERR))), [NEW_ERR]);
  const crash = D.validateErrorSet(2, 'TypeError: boom');
  assert.equal(crash.length, 1);
  assert.equal(D.newErrors([], crash).length, 1);
});

test('script wires the set comparison and no longer requires a clean pre-check', () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'auto-draft-orphan-productions.js'), 'utf8');
  assert.match(src, /D\.newErrors\(knownErrs, validateDataErrors\(\)\)/);
  assert.doesNotMatch(src, /validateDataOk/);
  assert.doesNotMatch(src, /skipping this run/);
});
