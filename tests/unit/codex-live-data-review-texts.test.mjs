// BRO-9776 / RULE21: Codex removes review-texts before its land checks. A
// missing corpus must still be traced when a guard skips the subsequent read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { classify, check } = require('../../scripts/live-data-lane.js');

function trace(body, { library = false, linked = false, enabled = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-review-texts-trace-'));
  const root = path.join(dir, 'checkout');
  try {
    fs.mkdirSync(path.join(root, 'scripts/lib'), { recursive: true });
    fs.mkdirSync(path.join(root, 'tests/unit'), { recursive: true });
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    // Run the actual hook in a disposable checkout with no private-data link.
    for (const file of ['live-data-read-hook.mjs', 'live-data-read-loader.mjs', 'live-data-paths.js']) {
      fs.copyFileSync(path.join(ROOT, 'scripts/lib', file), path.join(root, 'scripts/lib', file));
    }
    if (linked) {
      fs.mkdirSync(path.join(dir, 'private-corpus'));
      fs.writeFileSync(path.join(dir, 'private-corpus/review.json'), '{}');
      fs.symlinkSync(path.join(dir, 'private-corpus'), path.join(root, 'data/review-texts'));
    }
    const prelude = `import fs, { existsSync } from 'node:fs';
import { stat, access, lstat } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
const corpus = path.resolve('data/review-texts');
const review = path.join(corpus, 'review.json');
`;
    const target = library ? 'scripts/lib/probe.mjs' : 'tests/unit/probe.test.mjs';
    fs.writeFileSync(path.join(root, target), prelude + body);
    if (library) {
      fs.writeFileSync(path.join(root, 'tests/unit/probe.test.mjs'),
        "import { execFileSync } from 'node:child_process';\nexecFileSync(process.execPath, ['scripts/lib/probe.mjs']);\n");
    }
    const log = path.join(dir, 'trace.jsonl');
    const env = { ...process.env };
    for (const key of ['NODE_OPTIONS', 'NODE_TEST_CONTEXT', 'LIVE_DATA_TEST', 'LIVE_DATA_READ_LOG']) delete env[key];
    if (enabled) env.LIVE_DATA_READ_LOG = log;
    const result = spawnSync(process.execPath,
      ['--import', './scripts/lib/live-data-read-hook.mjs', '--test', 'tests/unit/probe.test.mjs'],
      { cwd: root, env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const records = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    return { records, verdict: check(classify(records, { tracked: new Set(), trackedDirs: new Set() }), () => false) };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function assertLive(result, expectedPath, direct = true) {
  assert.ok(result.records.some(r => r.path === expectedPath && r.direct === direct), JSON.stringify(result.records));
  assert.equal(result.verdict.undeclared.length, 1, 'the real lane checker must refuse the undeclared test');
  assert.equal(result.verdict.undeclared[0].test, 'tests/unit/probe.test.mjs');
}

test('failed reads and directory listings are traced before ENOENT', () => {
  const result = trace(`
assert.throws(() => fs.readFileSync(review), { code: 'ENOENT' });
assert.throws(() => fs.readdirSync(corpus), { code: 'ENOENT' });
`);
  assertLive(result, 'data/review-texts/review.json');
  assertLive(result, 'data/review-texts');
});

test('existsSync guard cannot hide a missing corpus or a missing review', () => {
  const result = trace(`
assert.equal(existsSync(corpus), false);
if (existsSync(corpus)) fs.readdirSync(corpus);
assert.equal(existsSync(pathToFileURL(review)), false);
assert.equal(existsSync(Buffer.from(review)), false);
`);
  assertLive(result, 'data/review-texts');
  assertLive(result, 'data/review-texts/review.json');
  assert.equal(result.records.length, 2, 'repeated probes are deduplicated');
});

for (const method of ['statSync', 'lstatSync', 'accessSync']) {
  test(`${method} guard traces missing review-texts and preserves ENOENT`, () => {
    assertLive(trace(`assert.throws(() => fs.${method}(review), { code: 'ENOENT' });`), 'data/review-texts/review.json');
  });
}

for (const method of ['stat', 'lstat', 'access']) {
  test(`callback ${method} guard traces missing review-texts`, () => {
    assertLive(trace(`await new Promise(resolve => fs.${method}(review, error => {
  assert.equal(error.code, 'ENOENT'); resolve();
}));`), 'data/review-texts/review.json');
  });
  test(`promises ${method} guard traces missing review-texts`, () => {
    assertLive(trace(`await assert.rejects(${method}(review), { code: 'ENOENT' });`), 'data/review-texts/review.json');
  });
}

test('callback exists guard traces missing review-texts', () => {
  assertLive(trace(`await new Promise(resolve => fs.exists(corpus, exists => {
  assert.equal(exists, false); resolve();
}));`), 'data/review-texts');
});

test('library guards in a spawned process remain charged to their test', () => {
  assertLive(trace('if (fs.existsSync(corpus)) fs.readdirSync(corpus);', { library: true }), 'data/review-texts', false);
});

test('linked review-texts probes, including resolved paths, are live too', () => {
  const result = trace(`
assert.equal(fs.existsSync(corpus), true);
assert.equal(fs.statSync(fs.realpathSync(review)).isFile(), true);
`, { linked: true });
  assertLive(result, 'data/review-texts');
  assertLive(result, 'data/review-texts/review.json');
});

test('ordinary metadata probes and external fixtures keep their existing lane', () => {
  const result = trace(`
for (const p of ['data', 'data/shows.json', 'data/review-texts-backup/review.json', '../fixture/data/review-texts/review.json']) {
  fs.existsSync(p);
  try { fs.statSync(p); } catch {}
  try { await access(p); } catch {}
}
`);
  assert.deepEqual(result.records, []);
  assert.deepEqual(result.verdict.undeclared, []);
});

test('metadata tracing is inert without a trace log', () => {
  assert.deepEqual(trace('assert.equal(fs.existsSync(corpus), false);', { enabled: false }).records, []);
});
