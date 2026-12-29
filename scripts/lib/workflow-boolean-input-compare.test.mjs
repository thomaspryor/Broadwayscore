import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { findBooleanStringCompares } = require('./workflow-boolean-input-compare.js');
const { readWorkflowFilesOrFailClosed } = require('./workflow-glob-guard.js');

const wf = (inputsType, cond) => `name: x
on:
  workflow_dispatch:
    inputs:
      flag:
        type: ${inputsType}
        default: false
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - name: s
        if: ${cond}
        run: echo "\${{ inputs.flag }}" = "true"
`;

test('flags a boolean input compared with a quoted string, either order', () => {
  assert.equal(findBooleanStringCompares(wf('boolean', "inputs.flag == 'true'")).length, 1);
  assert.equal(findBooleanStringCompares(wf('boolean', "${{ !cancelled() && inputs.flag != 'false' }}")).length, 1);
  assert.equal(findBooleanStringCompares(wf('boolean', `"'true' == inputs.flag"`)).length, 1);
});

test('accepts the boolean forms, string inputs, event.inputs and shell interpolation', () => {
  assert.equal(findBooleanStringCompares(wf('boolean', 'inputs.flag == true')).length, 0);
  assert.equal(findBooleanStringCompares(wf('boolean', 'inputs.flag != true')).length, 0);
  assert.equal(findBooleanStringCompares(wf('string', "inputs.flag == 'true'")).length, 0);
  assert.equal(findBooleanStringCompares(wf('boolean', "github.event.inputs.flag == 'true'")).length, 0);
  assert.deepEqual(findBooleanStringCompares('not: [valid'), []);
});

test('no workflow compares a boolean input with a string', () => {
  const dir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../.github/workflows');
  const files = readWorkflowFilesOrFailClosed(dir);
  const bad = [];
  for (const f of files) {
    const full = path.isAbsolute(f) ? f : path.join(dir, f);
    for (const h of findBooleanStringCompares(fs.readFileSync(full, 'utf8'))) bad.push(`${path.basename(full)}:${h.line} ${h.text}`);
  }
  assert.deepEqual(bad, [], `boolean inputs compared with 'true'/'false' (always false; use == true):\n${bad.join('\n')}`);
});

// GitHub reads a bare off/on/yes/no as a boolean, so a dispatch that picks it
// is refused: "Provided value 'off' ... not in the list" (BRO-10135).
const BARE_CHOICE = /^\s*(?:options:.*[[,]\s*|default:\s*)(?:off|on|yes|no)\s*(?:[\],]|$)/i;
test('no workflow input offers or defaults to a bare off/on/yes/no', () => {
  assert.match('options: [apply, off]', BARE_CHOICE);
  assert.match('  default: off', BARE_CHOICE);
  assert.doesNotMatch("options: [apply, 'off']", BARE_CHOICE);
  const dir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../.github/workflows');
  const bad = readWorkflowFilesOrFailClosed(dir).flatMap((f) => {
    const full = path.isAbsolute(f) ? f : path.join(dir, f);
    return fs.readFileSync(full, 'utf8').split('\n').flatMap((line, i) => (BARE_CHOICE.test(line) ? [`${path.basename(full)}:${i + 1}`] : []));
  });
  assert.deepEqual(bad, [], `quote these ('off'): ${bad.join(', ')}`);
});
