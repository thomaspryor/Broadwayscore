import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(import.meta.url);
const { liveDataRelPath } = require('../lib/live-data-paths.js');

test('resolved symlinked core data and audit files remain attributable to data/', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8538-'));
  const fixtureRoot = path.join(dir, 'repo');
  const data = path.join(fixtureRoot, 'data');
  fs.mkdirSync(path.join(data, 'audit'), { recursive: true });
  try {
    for (const name of ['shows.json', 'reviews.json', 'recurrence-classes.json']) fs.writeFileSync(path.join(dir, name), '{}');
    fs.symlinkSync(path.join(dir, 'shows.json'), path.join(data, 'shows.json'));
    fs.symlinkSync(path.join(dir, 'reviews.json'), path.join(data, 'reviews.json'));
    fs.symlinkSync(path.join(dir, 'recurrence-classes.json'), path.join(data, 'audit', 'recurrence-classes.json'));
    for (const [name, expected] of [['shows.json', 'data/shows.json'], ['reviews.json', 'data/reviews.json'], ['recurrence-classes.json', 'data/audit/recurrence-classes.json']]) {
      assert.equal(liveDataRelPath(path.join(dir, name), fixtureRoot), expected);
    }
    assert.equal(liveDataRelPath(path.join(dir, 'other.json'), fixtureRoot), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a read of a data clone beside the repo counts as the data/ file CI reads instead', () => {
  const home = os.homedir();
  assert.equal(liveDataRelPath(path.join(home, 'broadway-scorecard-data', 'shows.json'), root), 'data/shows.json');
  assert.equal(liveDataRelPath(path.join(home, 'broadway-review-texts', 'cats-2016', 'a--b.json'), root), 'data/review-texts/cats-2016/a--b.json');
  assert.equal(liveDataRelPath(path.join(home, 'broadway-scorecard-data', '.git', 'HEAD'), root), null);
  assert.equal(liveDataRelPath(path.join(home, 'broadway-scorecard-data-copy', 'shows.json'), root), null);
});

test('tracer attributes CommonJS and ESM imports through a symlink', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8538-trace-'));
  const link = path.join(root, 'data', `${path.basename(dir)}.json`);
  const log = path.join(dir, 'trace.jsonl');
  const target = path.join(dir, 'shows.json');
  try {
    fs.writeFileSync(target, '{}');
    fs.symlinkSync(target, link);
    const env = { ...process.env, LIVE_DATA_READ_LOG: log };
    for (const k of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'LIVE_DATA_TEST']) delete env[k];
    for (const [name, read] of [
      ['cjs', `import { createRequire } from 'node:module'; createRequire(import.meta.url)(${JSON.stringify(link)});`],
      ['esm', `import data from ${JSON.stringify(link)} with { type: 'json' }; void data;`],
    ]) {
      const probe = path.join(dir, `${name}.test.mjs`);
      fs.writeFileSync(probe, `${read}\nimport { test } from 'node:test'; test('reads', () => {});\n`);
      fs.writeFileSync(log, '');
      const r = spawnSync(process.execPath, ['--import', path.join(root, 'scripts/lib/live-data-read-hook.mjs'), '--test', probe], { cwd: root, env, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const records = fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
      assert.ok(records.some((r) => r.path === `data/${path.basename(link)}`), `${name}: resolved symlink is traced`);
      const cliEnv = { ...env };
      delete cliEnv.LIVE_DATA_READ_LOG;
      const check = spawnSync(process.execPath, ['scripts/live-data-lane.js', '--verify-changed', '--refuse-undeclared', `--files=${path.relative(root, probe)}`], { cwd: root, env: cliEnv, encoding: 'utf8' });
      assert.equal(check.status, 1, check.stdout + check.stderr);
      assert.match(check.stdout, /1 undeclared live test/);
    }
  } finally { fs.rmSync(link, { force: true }); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('local pre-flight does not report clean when the traced test fails locally (missing core data)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8538-fail-'));
  const probe = path.join(dir, 'fails.test.mjs');
  try {
    fs.writeFileSync(probe, `import fs from 'node:fs'; import { test } from 'node:test';\ntest('reads', () => { fs.readFileSync(${JSON.stringify(path.join(root, 'data', 'bro8538-missing-core.json'))}); });\n`);
    const env = { ...process.env };
    for (const k of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'LIVE_DATA_TEST', 'LIVE_DATA_READ_LOG']) delete env[k];
    const r = spawnSync(process.execPath, ['scripts/live-data-lane.js', '--verify-changed', '--refuse-undeclared', `--files=${path.relative(root, probe)}`], { cwd: root, env, encoding: 'utf8' });
    assert.match(r.stdout, /test exit 1/, r.stdout + r.stderr);
    assert.match(r.stdout, /NOT VERIFIED locally \(reason: [^)]*test failed locally\)/, r.stdout + r.stderr);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
