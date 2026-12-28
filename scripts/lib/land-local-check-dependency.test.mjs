import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { reportScopedDependencyGates } = require('./land-local-check.js');
const summary = ['unit-tests-node', 'unit-tests-tsx', 'unit-tests-e2e', 'scripts-lib-tests', 'tsc']
  .map(gate => `| ${gate} | PASS | strict | 0 | 0 | 0 | green |`).join('\n');

test('dependency-only changes cannot report scoped unit gates as passing', () => {
  for (const file of ['package.json', 'package-lock.json']) {
    const git = (...args) => ({ stdout: args[0] === 'diff' ? file : '' });
    const result = reportScopedDependencyGates(summary, git, 'base', 'head', true);
    assert.match(result, /\| unit-tests-node \| SKIPPED \|/);
    assert.match(result, /\| unit-tests-tsx \| SKIPPED \|/);
    assert.match(result, /\| unit-tests-e2e \| SKIPPED \|/);
    assert.match(result, /\| scripts-lib-tests \| SKIPPED \|/);
    assert.match(result, /\| tsc \| PASS \|/);
    assert.equal(reportScopedDependencyGates(summary, git, 'base', 'head', false), summary);
    const failed = '| unit-tests-node | **FAIL** | strict | 1 | 0 | 0 | failure |';
    assert.equal(reportScopedDependencyGates(failed, git, 'base', 'head', true), failed);
  }
  assert.equal(reportScopedDependencyGates(summary, () => ({ stdout: '' }), 'base', 'head', true), summary);
});
