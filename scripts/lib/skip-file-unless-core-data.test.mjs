// BRO-8824: contract for the file-level skip gate, plus a class guard: any tests/unit file that
// BRO-8824: contract for the file-level skip gate, plus a pin that the measured data-dependent tests/unit files keep it.
// at link time in a bare worktree.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT, fileSkipReason, CORE_DATA_FILES } from './core-data-present.mjs';


test('fileSkipReason: absent data skips, present data or CI runs', () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || '/tmp'), 'bro8824-'));
  try {
    assert.match(fileSkipReason({ root, env: {} }), /core data absent/);
    assert.equal(fileSkipReason({ root, env: { CI: 'true' } }), false);
    fs.mkdirSync(path.join(root, 'data'));
    for (const f of CORE_DATA_FILES) fs.writeFileSync(path.join(root, f), '{}');
    assert.equal(fileSkipReason({ root, env: {} }), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('gate in a fake repo root: no data exits 0 before a later data read; CI or present data runs it', () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || '/tmp'), 'bro8824-repo-'));
  try {
    fs.mkdirSync(path.join(root, 'scripts', 'lib'), { recursive: true });
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    const here = path.dirname(new URL(import.meta.url).pathname);
    for (const f of ['core-data-present.mjs', 'skip-file-unless-core-data.mjs']) {
      fs.copyFileSync(path.join(here, f), path.join(root, 'scripts', 'lib', f));
    }
    fs.writeFileSync(path.join(root, 'tests', 'reads-data.mjs'), `throw new Error('RAN: read absent data at import time');\n`);
    fs.writeFileSync(path.join(root, 'tests', 'probe.mjs'), `import '../scripts/lib/skip-file-unless-core-data.mjs';\nimport './reads-data.mjs';\n`);
    const run = (extra) => {
      const env = { ...process.env, ...extra }; if (!extra.CI) delete env.CI;
      return spawnSync(process.execPath, [path.join(root, 'tests', 'probe.mjs')], { env, encoding: 'utf8' });
    };
    const bare = run({});
    assert.equal(bare.status, 0, bare.stderr);
    assert.match(bare.stdout, /SKIP whole file/);
    assert.match(run({ CI: 'true' }).stderr, /RAN/, 'under CI the gate must not skip');
    fs.mkdirSync(path.join(root, 'data'));
    for (const f of CORE_DATA_FILES) fs.writeFileSync(path.join(root, f), '{}');
    assert.match(run({}).stderr, /RAN/, 'with data present the gate is a no-op');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// Measured 2026-12-07 (BRO-8824): these tests/unit files failed in a bare worktree and pass with core data.
// Pin the gate on them; a new bare-worktree failure is found by `node --test tests/unit/*.test.mjs` in
// `git worktree add --detach` (with node_modules linked) and added here with the gate.
const GATED = [
  'critic-registry-staff-outlets.test.mjs',
  'drain-unknown-outlets-live-data.test.mjs',
  'dtli-ingest-guards.test.mjs',
  'feedback-proposal-email.test.mjs',
  'hub-closing-dates-live-data.test.mjs',
  'image-presence.test.mjs',
  'london-venue-source-coverage.test.mjs',
  'market-routing-parity.test.mjs',
  'mezzanine-override-collision-auditor.test.mjs',
  'off-broadway-opera-exclusion.test.mjs',
  'opening-night-lane-flaggers.test.mjs',
  'opening-night-lane-write-guards.test.mjs',
  'opera-hub-text-expansion.test.mjs',
  'rebuild-settled-pullquote.test.mjs',
  'review-pullquotes-live-data.test.mjs',
  'review-pullquotes.test.mjs',
  'seat-notes-coverage.test.mjs',
  'sibling-misfile-cleanup.test.mjs',
  'sibling-misfile-guard.test.mjs',
  'site-image-versioning.test.mjs',
  'sound-of-music-synopsis.test.mjs',
  'tony-attribution-canary.test.mjs',
  'tour-runtime-coverage.test.mjs',
  'tour-runtime-source-agreement.test.mjs',
  'venue-complex-live-data.test.mjs',
  'west-end-opera-section.test.mjs',
  'wet-title-extraction.test.mjs',
];

test('class guard: every pinned data-dependent tests/unit file keeps the gate as its first import', () => {
  const dir = path.join(REPO_ROOT, 'tests', 'unit');
  const bad = [];
  for (const name of GATED) {
    const src = fs.readFileSync(path.join(dir, name), 'utf8');
    const first = src.split('\n').find((l) => /^\s*import\s/.test(l));
    if (!first || !first.includes('skip-file-unless-core-data.mjs')) bad.push(name);
  }
  assert.deepEqual(bad, [], `gate missing as first import:\n${bad.join('\n')}`);
});
