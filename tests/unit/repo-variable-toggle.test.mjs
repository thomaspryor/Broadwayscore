import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const { TOGGLES, validateToggle, allValues } = createRequire(import.meta.url)('../../scripts/lib/repo-variable-toggle.js');
const yml = readFileSync(new URL('../../.github/workflows/repo-variable-toggle.yml', import.meta.url), 'utf8');

function options(input) {
  const block = yml.split(new RegExp(`^      ${input}:`, 'm'))[1].split(/^      \w+:/m)[0];
  return [...block.match(/options: \[(.*)\]/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

test('every allowlisted name takes its values and read; others are refused', () => {
  for (const [name, vals] of Object.entries(TOGGLES)) {
    for (const v of vals) assert.deepEqual(validateToggle(name, v), { ok: true, mode: 'set' });
    assert.deepEqual(validateToggle(name, 'read'), { ok: true, mode: 'read' });
  }
  assert.equal(validateToggle('GITHUB_TOKEN', 'true').ok, false);
  assert.equal(validateToggle('__proto__', 'true').ok, false);
  assert.equal(validateToggle('FREEZE_CLOCK_LIVE', 'enforce').ok, false);
  assert.equal(validateToggle('LAND_PRESS_HOLD', 'true').ok, false);
});

test('workflow dropdown options equal the module allowlist', () => {
  assert.deepEqual(options('name'), Object.keys(TOGGLES));
  assert.deepEqual(options('value').sort(), allValues().sort());
});

test('workflow validates in the shell before any write, with the same token', () => {
  assert.ok(yml.indexOf('repo-variable-toggle.js') < yml.indexOf('gh variable set'));
  assert.match(yml, /secrets\.REVIEW_TEXTS_TOKEN/);
  assert.match(yml, /runs-budget-ok:/);
});

test('every allowlisted name is read by a workflow or script via its real name', () => {
  for (const name of Object.keys(TOGGLES)) {
    const hit = execFileSync('grep', ['-rl', name, '.github/workflows', 'scripts'], { cwd: new URL('../..', import.meta.url).pathname, encoding: 'utf8' })
      .split('\n').filter((f) => f && !f.includes('repo-variable-toggle') && !f.endsWith('-flag.yml') && !f.includes('.test.'));
    assert.ok(hit.length > 0, `${name} has no reader`);
  }
});

test('CLI refuses a bad name before any write', () => {
  assert.throws(() => execFileSync('node', ['scripts/lib/repo-variable-toggle.js', 'NOPE', 'true'], { stdio: 'pipe' }));
  assert.equal(execFileSync('node', ['scripts/lib/repo-variable-toggle.js', 'LAND_PRESS_HOLD', 'read'], { encoding: 'utf8' }).trim(), 'read');
});
