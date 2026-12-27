// BRO-9288: a sparse checkout must contain every code file its `node scripts/X.js` steps load.
// The reclaim job died on "Cannot find module ../../src/lib/owner-decision-chat-link.js" for two days.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { findSparseCheckoutMissingDeps } = require('../../scripts/lib/audit-workflow-hygiene-rules.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const job = (entries, run, extra = '') => `on: push\njobs:\n  reclaim:\n    runs-on: x\n    steps:\n${extra}      - uses: actions/checkout@abc # v5\n        with:\n          sparse-checkout: |\n${entries.map((e) => `            ${e}`).join('\n')}\n      - name: go\n        run: ${run}\n`;

test('the reclaim job as it was (scripts only) is flagged for src/lib', () => {
  const hits = findSparseCheckoutMissingDeps(job(['scripts', '.github/actions'], 'node scripts/linear-reclaim-abandoned.js'), ROOT);
  assert.equal(hits.length, 1);
  assert.ok(hits[0].missing.includes('src/lib/owner-decision-chat-link.js'), hits[0].missing.join(','));
});

test('adding src/lib clears it', () => {
  assert.deepEqual([...findSparseCheckoutMissingDeps(job(['scripts', '.github/actions', 'src/lib'], 'node scripts/linear-reclaim-abandoned.js'), ROOT)], []);
});

test('a job with a full checkout is not checked, and the marker exempts a job', () => {
  const full = `on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: actions/checkout@abc\n      - run: node scripts/linear-reclaim-abandoned.js\n`;
  assert.equal(findSparseCheckoutMissingDeps(full, ROOT).sparseJobs, 0);
  const marked = job(['scripts'], 'node scripts/linear-reclaim-abandoned.js', '      # hygiene-sparse-deps-ok: test fixture\n');
  assert.deepEqual([...findSparseCheckoutMissingDeps(marked, ROOT)], []);
});

// BRO-9983: a full checkout on another branch cannot satisfy this one.
const sparseIf = "inputs.wait_for_run == '' && steps.gate-files.outputs.paths == 'scripts'";
const fullIf = "inputs.wait_for_run == '' && steps.gate-files.outputs.paths != 'scripts'";
const variant = (condition, paths = '') =>
  `      - ${condition ? `if: ${condition}\n        ` : ''}uses: actions/checkout@abc\n` +
  (paths ? `        with:\n          sparse-checkout: |\n${paths.split(' ').map(p => '            ' + p).join('\n')}\n` : '');
const audit = (...steps) => findSparseCheckoutMissingDeps(
  'jobs:\n  gate:\n    steps:\n' + steps.join('') + '      - run: node scripts/linear-reclaim-abandoned.js\n', ROOT);

test('an unconditional full root checkout keeps the exemption, even with a notification checkout', () => {
  const hits = audit(variant('') + '        env:\n          if: nested\n', variant('failure()', '.github/actions'));
  assert.equal(hits.sparseJobs, 0);
  assert.equal(hits.length, 0);
  assert.equal(audit(variant(fullIf)).sparseJobs, 0);
});

test('a conditional full checkout cannot cover an incomplete sparse branch in either order', () => {
  const sparse = variant(sparseIf, 'scripts');
  const full = variant(fullIf);
  const extraSpace = full.replace('- if:', '-  name: Other branch\n         if:').replace('        uses:', '         uses:');
  for (const pair of [[sparse, full], [full, sparse], [sparse, full.replace('- if:', "- 'if':")],
    [sparse, full.replace('- if:', '- name: Other branch\n        "if":')], [sparse, extraSpace]]) {
    const hits = audit(...pair);
    assert.equal(hits.sparseJobs, 1);
    assert.equal(hits.length, 1);
    assert.ok(hits[0].missing.includes('src/lib/owner-decision-chat-link.js'));
  }
  const complete = audit(full, variant(sparseIf, 'scripts src/lib'));
  assert.equal(complete.sparseJobs, 1);
  assert.equal(complete.length, 0);
});

test('two sparse variants must each supply the graph, counting the job and each missing file once', () => {
  const left = variant(sparseIf, 'scripts');
  const right = variant(fullIf, 'src/lib');
  for (const pair of [[left, right], [right, left]]) {
    const hits = audit(...pair);
    assert.equal(hits.sparseJobs, 1);
    assert.equal(hits.length, 1);
    assert.ok(hits[0].missing.includes('scripts/linear-reclaim-abandoned.js'));
    assert.ok(hits[0].missing.includes('src/lib/owner-decision-chat-link.js'));
  }
  const shared = audit(left, variant(fullIf, 'scripts'));
  assert.equal(shared.sparseJobs, 1);
  assert.equal(shared[0].missing.filter(f => f === 'src/lib/owner-decision-chat-link.js').length, 1);
  const ok = audit(variant(sparseIf, 'scripts src/lib'), variant(fullIf, 'scripts src/lib'));
  assert.equal(ok.sparseJobs, 1);
  assert.equal(ok.length, 0);
});

test('every sparse workflow job holds the code its scripts load', () => {
  const dir = path.join(ROOT, '.github', 'workflows');
  const offenders = [];
  let jobs = 0;
  for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
    const hits = findSparseCheckoutMissingDeps(readFileSync(path.join(dir, f), 'utf8'), ROOT);
    jobs += hits.sparseJobs;
    for (const h of hits) offenders.push(`${f} ${h.job}: ${h.script} needs ${h.missing.join(', ')}`);
  }
  assert.ok(jobs > 5, `parser found only ${jobs} sparse jobs`);
  assert.deepEqual(offenders, [], offenders.join('\n'));
});

test('flag, ./ and quoted invocation forms are seen; commented-out ones are not', () => {
  for (const run of ['node --max-old-space-size=4096 scripts/linear-reclaim-abandoned.js', 'node ./scripts/linear-reclaim-abandoned.js', 'node "scripts/linear-reclaim-abandoned.js"']) {
    assert.equal(findSparseCheckoutMissingDeps(job(['scripts'], run), ROOT).length, 1, run);
  }
  assert.equal(findSparseCheckoutMissingDeps(job(['scripts'], 'echo hi\n        # node scripts/linear-reclaim-abandoned.js'), ROOT).length, 0);
});

test('a second repo checked out into a subdir neither supplies nor hides the root deps', () => {
  const other = (sparse) => `      - uses: actions/checkout@abc\n        with:\n          repository: o/other\n          path: other\n${sparse ? '          sparse-checkout: |\n            src/lib\n' : ''}`;
  for (const sparse of [true, false]) {
    const hits = findSparseCheckoutMissingDeps(job(['scripts'], 'node scripts/linear-reclaim-abandoned.js', other(sparse)), ROOT);
    assert.equal(hits.length, 1, `second repo sparse=${sparse}`);
  }
});

// Exercise the workflow's parsed patterns in Git itself. A string comparison
// alone cannot tell whether excluding a parent also hid an alert file.
function checkFiles(t, patterns, script) {
  const dir = mkdtempSync(path.join(tmpdir(), 'workflow-files-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const git = (args, input) => execFileSync('git', args, {
    cwd: dir, input, env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' },
  });
  git(['init', '-q']);
  const keep = [
    'package.json', '.nvmrc', '.github/actions/notify-failure/action.yml',
    script, 'scripts/lib/owner-alert-router.js', 'src/lib/shared.ts', 'config/shared.json',
    'data/audit/alert-ledger.json', 'data/audit/alert-digest-queue.json',
    'data/audit/alert-router-attempts.jsonl', 'data/audit/owner-email-log.jsonl',
  ];
  const omit = ['public/images/example.png', 'data/archive/item.json', 'data/audit/history.jsonl'];
  for (const file of [...keep, ...omit]) {
    const dest = path.join(dir, file);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, 'fixture');
  }
  git(['add', '--force', '--', ...keep, ...omit]);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture']);
  git(['sparse-checkout', 'set', '--no-cone', '--stdin'], patterns);
  for (const file of keep) assert.ok(existsSync(path.join(dir, file)), 'missing ' + file);
  for (const file of omit) assert.ok(!existsSync(path.join(dir, file)), 'unexpected ' + file);
}

// BRO-10024. Both checks read the public tree. The failure action also
// loads scripts and alert state, so checking only the happy path can
// silently lose notifications. Keep the helper trees and only the alert state.
for (const [name, script] of [
  ['demo-alias-watchdog', 'scripts/lib/demo-pin.js'],
  ['guard-no-orphan-commit', 'scripts/check-orphan-commits.js'],
]) {
  test(name + ' keeps root files, code and alert records in order without bulky archives', (t) => {
    const file = path.join(ROOT, '.github/workflows', name + '.yml');
    const workflow = require('js-yaml').load(readFileSync(file, 'utf8'));
    const { steps } = workflow.jobs.check;
    const checkouts = steps.filter(s => s.uses?.startsWith('actions/checkout@'));
    assert.equal(checkouts.length, 1);
    assert.equal(steps[0], checkouts[0]);
    assert.deepEqual(steps[0].with, {
      'sparse-checkout-cone-mode': false,
      'sparse-checkout': [
        '/*', '!/*/', '/.github/', '/scripts/', '/src/', '/config/',
        '/data/', '!/data/*', '/data/audit/', '!/data/audit/*',
        '/data/audit/alert-*', '/data/audit/owner-email-log.jsonl', '',
      ].join('\n'),
    });
    checkFiles(t, steps[0].with['sparse-checkout'], script);
    assert.ok(steps.some(s => s.run?.includes('node ' + script)));
    assert.ok(steps.some(s => s.uses === './.github/actions/notify-failure' && s.if === 'failure()'));
  });
}
