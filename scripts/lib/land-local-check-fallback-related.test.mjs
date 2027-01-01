// BRO-10395: the mutex-timeout fallback runs every direct importer, and does not drop failures it saw.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const L = require('./land-fast-tests.js');
const { runMutexFallback } = require('./land-local-mutex-fallback.js');

const importer = 'tests/unit/routing.test.mjs';
const select = (allDirect) => L.selectFastTests({
  changed: ['scripts/lib/inbox-review.js'],
  universe: { nodeSet: new Set([importer]), tsxSet: new Set(), libFiles: [] },
  readText: () => '', invariants: [], slow: new Set([importer]), allDirect,
  graph: new Map(),
});

test('a slow-listed direct importer is still run in the fallback', () => {
  const graphMod = require('./land-import-graph.js');
  const real = graphMod.reachedFrom;
  graphMod.reachedFrom = () => new Map([[importer, { dist: 1, via: 'scripts/lib/inbox-review.js' }]]);
  try {
    assert.deepEqual(select(false).files, []);
    assert.deepEqual(select(true).files.map((f) => f.file), [importer]);
  } finally { graphMod.reachedFrom = real; }
});

const fallback = (newFailures, again = { status: 3, stdout: '{"newFailures":[]}' }) => {
  const seen = { lines: [], args: [] };
  let runs = 0;
  const spawn = (cmd, args) => {
    if (args[0] !== 'scripts/lib/land-fast-tests.js') return { status: 0, stdout: '' };
    seen.args = args;
    return ++runs === 1 ? { status: 1, stdout: JSON.stringify({ newFailures }) } : again;
  };
  seen.code = runMutexFallback({ root: '.', base: 'B', head: 'H', env: {}, budgetMs: 200_000, spawn, exists: () => true, lock: () => () => {}, log: (m) => seen.lines.push(m) });
  return seen;
};

test('a repo audit that cannot be repeated still blocks', () => {
  const r = fallback([{ gate: 'unit-tests-node', file: 'scripts/audit-broadway-category-predicate.test.mjs', name: 'no new predicate' }]);
  assert.equal(r.code, 1);
  assert.ok(r.args.includes('--all-direct'));
});

test('another test that cannot be repeated stays uncounted', () => {
  const r = fallback([{ gate: 'unit-tests-node', file: 'tests/unit/slow-under-load.test.mjs', name: 'x' }]);
  assert.equal(r.code, 4);
});

test('a repo audit whose gate timed out on the repeat still blocks', () => {
  const other = [{ gate: 'scripts-lib-tests', file: 'scripts/lib/other.test.mjs', name: 'y' }];
  const r = fallback([{ gate: 'unit-tests-node', file: 'scripts/audit-x.test.mjs', name: 'n' }],
    { status: 1, stdout: JSON.stringify({ newFailures: other, reason: 'unit-tests-node timed out' }) });
  assert.equal(r.code, 1);
});

test('a repo audit that passed on the repeat is dropped even when another gate timed out', () => {
  const other = [{ gate: 'scripts-lib-tests', file: 'scripts/lib/other.test.mjs', name: 'y' }];
  const r = fallback([{ gate: 'unit-tests-node', file: 'scripts/audit-x.test.mjs', name: 'n' }],
    { status: 1, stdout: JSON.stringify({ newFailures: other, reason: 'scripts-lib-tests timed out' }) });
  assert.equal(r.code, 4);
});

test('a timed-out gate keeps its printed failures and the other gates failures', async () => {
  const res = await L.runFast({
    root: process.cwd(), base: 'B',
    selection: { files: [{ file: 'a.test.mjs', gate: 'unit-tests-node' }, { file: 'b.test.mjs', gate: 'scripts-lib-tests' }] },
    withBase: async () => {},
    runGate: async (root, gate) => (gate === 'unit-tests-node'
      ? { exit: 124, text: '' }
      : { exit: 1, text: `TAP version 13\n# Subtest: boom\nnot ok 1 - boom\n  ---\n  location: '${root}/b.test.mjs:1:1'\n  failureType: 'testCodeFailure'\n  ...\n1..1\n` }),
  });
  assert.equal(res.status, 'fail');
  assert.match(res.reason, /unit-tests-node timed out/);
});
