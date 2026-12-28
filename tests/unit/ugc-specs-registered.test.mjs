// BRO-9803 class guard: a spec hidden from default Playwright runs by the UGC
// testIgnore list in playwright.config.ts only runs where RUN_UGC_TESTS=1 is
// set, which is test-ugc.yml. A spec in that list that test-ugc.yml never
// names runs in no CI job, so a regression on the page it covers is only
// caught by hand (edge-case-explorer and welcome-setup sat like that).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const config = readFileSync(join(root, 'playwright.config.ts'), 'utf8');
// Comment lines do not count as registration.
const workflow = readFileSync(join(root, '.github/workflows/test-ugc.yml'), 'utf8')
  .split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');

// The UGC block is the RUN_UGC_TESTS ternary inside testIgnore.
export function ugcIgnoredSpecs(src) {
  const start = src.indexOf('process.env.RUN_UGC_TESTS');
  assert.ok(start >= 0, 'playwright.config.ts no longer has a RUN_UGC_TESTS testIgnore block; update this guard');
  const end = src.indexOf(']),', start);
  assert.ok(end > start, 'could not find the end of the UGC testIgnore block');
  const block = src.slice(start, end);
  const literals = [...block.matchAll(/(['"`])([^'"`\n]*)\1/g)].map((m) => m[2]).filter((l) => l.includes('*') || l.includes('/'));
  const names = [];
  for (const l of literals) {
    const m = /^\*\*\/([a-z0-9-]+)\*$/.exec(l);
    assert.ok(m, `unrecognised testIgnore entry '${l}': use the form '**/name*' so this guard can read it`);
    names.push(m[1]);
  }
  return names;
}

export function missingFromWorkflow(names, yml, specFiles) {
  return names.filter((n) => {
    const files = specFiles.filter((f) => f.startsWith(n) && f.endsWith('.spec.ts'));
    if (files.length === 0) return false; // stale ignore entry, nothing to register
    // Registered = the path is an argument line of a playwright command, not any mention.
    const argLine = (f) => yml.split('\n').some((l) => new RegExp(`^\\s*(npx playwright test\\b.*)?tests/e2e/${f.replace(/\./g, '\\.')}(\\s|\\\\|$)`).test(l));
    return !files.every(argLine);
  });
}

const specFiles = readdirSync(join(root, 'tests/e2e'));

test('the guard reads a plausible number of UGC specs', () => {
  assert.ok(ugcIgnoredSpecs(config).length >= 10);
});

test('every spec in the UGC testIgnore list is named in test-ugc.yml', () => {
  const missing = missingFromWorkflow(ugcIgnoredSpecs(config), workflow, specFiles);
  assert.deepEqual(missing, [], `these specs run in no CI job; add them to .github/workflows/test-ugc.yml: ${missing.join(', ')}`);
});

test('the guard catches an unregistered spec (red-then-green)', () => {
  const names = ['edge-case-explorer', 'my-shows-mock'];
  const yml = 'npx playwright test tests/e2e/my-shows-mock.spec.ts';
  const files = ['edge-case-explorer.spec.ts', 'my-shows-mock.spec.ts'];
  assert.deepEqual(missingFromWorkflow(names, yml, files), ['edge-case-explorer']);
  assert.deepEqual(missingFromWorkflow(names, yml + ' \\\n            tests/e2e/edge-case-explorer.spec.ts \\', files), []);
});

test('an echo or name mentioning a spec path does not count as registered', () => {
  assert.deepEqual(missingFromWorkflow(['a-spec'], '  run: echo tests/e2e/a-spec.spec.ts', ['a-spec.spec.ts']), ['a-spec']);
});
