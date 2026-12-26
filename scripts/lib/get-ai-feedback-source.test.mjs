import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { parse } from 'yaml';

// Exercise the production guard without credentials, network, checkout actions or providers.
const file = path => readFileSync(new URL('../../.github/' + path, import.meta.url), 'utf8');
const workflow = parse(file('workflows/get-ai-feedback.yml'));
const job = workflow.jobs['get-feedback'];
const steps = job.steps;
const guard = steps.find(s => s.name === 'Verify public review source');

test('full checkout is still the default and the optional mode skips only private data', () => {
  const inputs = workflow.on.workflow_dispatch.inputs;
  assert.equal(inputs.source_only.type, 'boolean');
  assert.equal(inputs.source_only.default, false);
  assert.equal(inputs.plan_file.default, 'docs/biz-section-plan.md');
  const checkout = steps.filter(s => s.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.length, 1);
  assert.equal(checkout[0], steps[0]);
  assert.equal(checkout[0].with['fetch-depth'], 1000);
  assert.equal(checkout[0].with['sparse-checkout-cone-mode'], false);
  assert.equal(checkout[0].with['sparse-checkout'], "${{ inputs.source_only && env.SOURCE_PATHS || '' }}");
  assert.equal(steps[1], guard);
  assert.equal(guard.id, 'source_guard');
  assert.equal(guard.if, '${{ inputs.source_only }}');
  assert.equal(guard.env.PLAN_FILE, '${{ inputs.plan_file }}');
  assert.doesNotMatch(guard.run, /\$\{\{/);
  assert.equal(steps[2].if, '${{ inputs.source_only }}');
  assert.match(steps[2].run, /reconcile-merged-json/);
  assert.equal(steps[3].uses, './.github/actions/checkout-core-data');
  assert.equal(steps[3].if, '${{ !inputs.source_only }}');
  assert.equal(steps.find(s => s.name === 'Get AI Feedback').if, undefined);
  assert.equal(steps.find(s => s.name === 'Publish feedback to the run summary').if,
    "always() && (!inputs.source_only || steps.source_guard.outcome == 'success')");
  assert.equal(steps.at(-1).uses, './.github/actions/commit-scraper-spend-ledger');
  assert.equal(steps.at(-1).if, 'always()');
});

test('the static list supplies the provider code, local actions, merge attributes and every ledger path', () => {
  const sparse = job.env.SOURCE_PATHS.trim().split('\n').sort();
  const commit = parse(file('actions/commit-scraper-spend-ledger/action.yml'));
  const paths = commit.runs.steps.flatMap(s => [...s.run.matchAll(/^git add (data\/audit\/\S+\.jsonl) /gm)].map(m => '/' + m[1]));
  assert.ok(paths.length >= 3);
  // Require a deliberate update for each new dependency. A broader root can silently bring data back.
  for (const path of paths) assert.ok(sparse.includes(path), path);
  assert.deepEqual(sparse, ['/.github/', '/scripts/', '/src/', '/tests/', '/config/', '/AGENTS.md', '/CLAUDE.md',
    '/data/west-end-venues.json', '/data/off-broadway-venues.json',
    '/package.json', '/package-lock.json', '/.gitignore', '/.gitattributes', ...paths].sort());
});

test('source-only mode accepts clean tracked files, rejecting unexpected input before any paid step', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'review-source-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', args, { cwd, env, stdio: 'pipe' });
  git('init', '-q');
  for (const dir of ['scripts/lib', 'src/app/[slug]', 'tests', '.github/workflows', 'data', 'docs']) {
    mkdirSync(join(cwd, dir), { recursive: true });
  }
  const ok = ['scripts/lib/models.js', 'src/app/[slug]/page.tsx', 'tests/fake.test.mjs',
    '.github/workflows/example.yml', 'AGENTS.md', 'CLAUDE.md'];
  const changed = 'scripts/mutated.js';
  writeFileSync(join(cwd, 'scripts/huge.js'), 'x'.repeat(131073));
  for (const file of [...ok, changed, 'scripts/gone', 'docs/biz-section-plan.md', 'data/shows.json']) {
    writeFileSync(join(cwd, file), 'example');
  }
  symlinkSync('../data/shows.json', join(cwd, 'scripts/link'));
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Fixture');
  writeFileSync(join(cwd, 'scripts/untracked'), 'extra');
  writeFileSync(join(cwd, changed), 'changed');
  rmSync(join(cwd, 'scripts/gone'));
  const check = name => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', guard.run], {
    cwd, env: { ...env, PLAN_FILE: name }, encoding: 'utf8', timeout: 5000,
  });
  for (const name of ok) {
    const result = check(name);
    assert.equal(result.status, 0, name + ' ' + result.stderr);
  }
  for (const bad of ['', 'scripts', 'scripts/lib', 'scripts/link', 'scripts/untracked', 'scripts/gone', changed,
    'scripts/../data/shows.json', 'scripts/./lib/models.js', './AGENTS.md', 'scripts//lib/models.js',
    'scripts/lib/*.js', 'scripts/lib/models.js\n', 'scripts/$(echo fail)', '/etc/passwd', 'data/shows.json',
    'docs/biz-section-plan.md', '.git/config', 'scripts\\lib\\models.js', '--help', '.github/actions/other',
    'scripts/huge.js']) {
    assert.equal(check(bad).status, 1, JSON.stringify(bad));
  }
  writeFileSync(join(cwd, 'docs/ai-feedback-previous.md'), 'old result');
  assert.equal(check(ok[0]).status, 1);
});
