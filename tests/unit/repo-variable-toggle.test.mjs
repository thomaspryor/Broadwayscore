import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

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

test('workflow validates in the shell before any write, and a refusal fails the step', () => {
  const lines = yml.split('\n').filter((l) => !l.trim().startsWith('#'));
  const validate = lines.findIndex((l) => /^\s+MODE=\$\(node scripts\/lib\/repo-variable-toggle\.js/.test(l));
  const write = lines.findIndex((l) => l.includes('gh variable set'));
  assert.ok(validate >= 0 && write > validate, 'validator capture must precede gh variable set');
  assert.ok(!lines.some((l) => /echo "mode=\$\(node/.test(l)), 'substitution inside echo would swallow the exit code');
  assert.match(yml, /secrets\.REVIEW_TEXTS_TOKEN/);
  assert.match(yml, /runs-budget-ok:/);
});

test('concurrency groups match the legacy flag workflows so old and new writers serialize', () => {
  for (const g of ['freeze-clock-flag', 'land-press-hold-flag', 'show-refresh-skip-flag']) {
    assert.ok(yml.includes(`'${g}'`), g);
    assert.match(readFileSync(new URL(`../../.github/workflows/${g}.yml`, import.meta.url), 'utf8'), new RegExp(`group: ${g}`));
  }
});

test('every allowlisted name has a real reader (vars.NAME or process.env.NAME), not just a mention', () => {
  for (const name of Object.keys(TOGGLES)) {
    const re = `(vars\\.${name}|process\\.env\\.${name}|env\\.${name})`;
    let hit = '';
    try { hit = execFileSync('grep', ['-rlE', re, '.github/workflows', 'scripts'], { cwd: ROOT, encoding: 'utf8' }); } catch { /* no match */ }
    const readers = hit.split('\n').filter((f) => f && !f.includes('repo-variable-toggle') && !f.endsWith('-flag.yml'));
    assert.ok(readers.length > 0, `${name} has no reader`);
  }
});

test('CLI refuses a bad name before any write', () => {
  assert.throws(() => execFileSync('node', ['scripts/lib/repo-variable-toggle.js', 'NOPE', 'true'], { stdio: 'pipe', cwd: ROOT }));
  assert.equal(execFileSync('node', ['scripts/lib/repo-variable-toggle.js', 'LAND_PRESS_HOLD', 'read'], { encoding: 'utf8', cwd: ROOT }).trim(), 'read');
});
