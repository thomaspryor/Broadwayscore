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
