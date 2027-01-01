// BRO-10366: a file that fails once under load is re-run on the branch before a land is refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const { computeBranchRecheck } = require('./land-gate-delta.js');
const CLI = new URL('./land-gate-delta.js', import.meta.url).pathname;
const GATE = 'unit-tests-node';

const red = (file) => [
  'TAP version 13', `# Subtest: slow`, 'not ok 1 - slow', '  ---',
  `  location: '/r/${file}:1:1'`, "  failureType: 'testCodeFailure'", '  ...', '1..1', '# tests 1', '# pass 0', '# fail 1', '',
].join('\n');
const green = 'TAP version 13\nok 1 - slow\n1..1\n# tests 1\n# pass 1\n# fail 0\n';

function resultDir(t, { exit, text, files }) {
  const dir = makeTmpDir(t, 'recheck-');
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ root: '/r', sha: 'a'.repeat(40) }));
  fs.writeFileSync(path.join(dir, `${GATE}.exit`), `${exit}\n`);
  fs.writeFileSync(path.join(dir, `${GATE}.log`), text);
  if (files) fs.writeFileSync(path.join(dir, `${GATE}.files`), `${files.join('\n')}\n`);
  return dir;
}
const judge = (base, branch, extra = []) => spawnSync(process.execPath, [CLI, '--base-dir', base, '--branch-dir', branch, '--gates', GATE, ...extra], { encoding: 'utf8', env: { ...process.env, LAND_STRICT_GATES: '' } });

test('fails once: the file is re-checked, and a green re-run passes', (t) => {
  const base = resultDir(t, { exit: 0, text: green });
  const branch = resultDir(t, { exit: 1, text: red('a.test.mjs'), files: ['a.test.mjs', 'b.test.mjs'] });
  assert.equal(judge(base, branch).status, 1);
  const out = makeTmpDir(t, 'scope-');
  const summary = path.join(out, 'summary.md');
  const r = judge(base, branch, ['--branch-recheck', '--summary-file', summary]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`^recheck_gates=${GATE}$`, 'm'));
  assert.equal(spawnSync(process.execPath, [CLI, '--rerun-scope', branch, '--gates', GATE, '--out', out, '--isolated']).status, 0);
  assert.equal(fs.readFileSync(path.join(out, `${GATE}.files`), 'utf8'), 'a.test.mjs\n');
  assert.match(fs.readFileSync(summary, 'utf8'), /a\.test\.mjs::slow/);
  assert.equal(judge(base, resultDir(t, { exit: 0, text: green })).status, 0);
});

test('fails twice: still refused', (t) => {
  const base = resultDir(t, { exit: 0, text: green });
  assert.equal(judge(base, resultDir(t, { exit: 1, text: red('a.test.mjs') })).status, 1);
});

test('nothing is re-checked for a crash, an incomplete split or a file the gate did not run', () => {
  const refused = (mode, n = 1) => [{ gate: GATE, verdict: 'fail', mode, newFailures: Array(n).fill({ file: 'a', name: 'x' }) }];
  const read = () => ({ exit: 1, text: red('a.test.mjs'), root: '/r' });
  assert.deepEqual(computeBranchRecheck(refused('fail-safe'), read, () => ['a.test.mjs']).gates, []);
  assert.deepEqual(computeBranchRecheck(refused('shard-incomplete', 0), read, () => ['a.test.mjs']).gates, []);
  assert.deepEqual(computeBranchRecheck(refused('delta'), () => ({ exit: 137, text: 'Killed' }), () => ['a.test.mjs']).gates, []);
  assert.deepEqual(computeBranchRecheck(refused('delta'), read, () => ['b.test.mjs']).gates, []);
  assert.deepEqual(computeBranchRecheck(refused('delta'), read, () => ['a.test.mjs']).gates, [GATE]);
});

test('land.yml runs the re-check and clears a refusal only when it succeeds', () => {
  const yml = fs.readFileSync(new URL('../../.github/workflows/land.yml', import.meta.url), 'utf8');
  assert.match(yml, /id: recheck\n\s+shell: bash\n\s+if: steps\.delta\.outcome == 'failure'/);
  assert.match(yml, /--branch-recheck /);
  assert.match(yml, /--rerun-scope "\$G\/branch" [^\n]*--isolated/);
  assert.match(yml, /\[ "\$\{\{ steps\.recheck\.outcome \}\}" = "success" \]/);
});

test('a confirm refusal still reaches the re-check, and a flaky result is never a base', () => {
  const yml = fs.readFileSync(new URL('../../.github/workflows/land.yml', import.meta.url), 'utf8');
  assert.match(yml, /id: confirm\n\s+if: [^\n]+\n(\s+#[^\n]*\n)*\s+continue-on-error: true/);
  assert.match(yml, /steps\.recheck\.outcome != 'success'\n\s+continue-on-error: true/);
});
