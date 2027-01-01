/**
 * BRO-10450: GitHub blocks pull_request_target on public repos, so a workflow using it ends in
 * startup_failure with zero jobs and its own failure notification never runs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const YAML = require('yaml');
const dir = path.resolve(import.meta.dirname, '../../.github/workflows');

// `on:` may be a string, a list or a map.
function triggers(text) {
  const on = YAML.parse(text, { uniqueKeys: false }).on;
  if (typeof on === 'string') return [on];
  return Array.isArray(on) ? on : Object.keys(on || {});
}

test('no workflow relies on pull_request_target', () => {
  const files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));
  assert.ok(files.length > 100, 'workflow directory not found');
  assert.deepEqual(files.filter((f) => triggers(fs.readFileSync(path.join(dir, f), 'utf8')).includes('pull_request_target')), []);
});

test('every spelling of the trigger is seen', () => {
  for (const on of ['on: pull_request_target', 'on: [push, pull_request_target]', 'on:\n  pull_request_target:\n    types: [opened]']) {
    assert.ok(triggers(on).includes('pull_request_target'), on);
  }
});
