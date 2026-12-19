// BRO-9288: a sparse checkout must contain every code file its `node scripts/X.js` steps load.
// The reclaim job died on "Cannot find module ../../src/lib/owner-decision-chat-link.js" for two days.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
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
