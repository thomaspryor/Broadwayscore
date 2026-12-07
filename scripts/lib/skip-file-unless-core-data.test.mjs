// BRO-8824: contract for the file-level skip gate, plus a class guard: any tests/unit file that
// statically imports private core data (data/<name>.json) must import the gate first, otherwise
// it dies at link time in a bare worktree.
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

test('a test file that imports the gate first exits 0 before a later import that reads absent data', () => {
  const dir = fs.mkdtempSync(path.join(REPO_ROOT, 'scripts', 'lib', '.bro8824-'));
  try {
    const f = path.join(dir, 'probe.mjs');
    fs.writeFileSync(path.join(dir, 'reads-data.mjs'), `throw new Error('RAN: read absent data at import time');\n`);
    fs.writeFileSync(f, `import '../skip-file-unless-core-data.mjs';\nimport './reads-data.mjs';\n`);
    const env = { ...process.env }; delete env.CI;
    const r = spawnSync(process.execPath, [f], { env, encoding: 'utf8' });
    if (CORE_DATA_FILES.every((p) => fs.existsSync(path.join(REPO_ROOT, p)))) return; // data present: gate is a no-op by design
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /RAN/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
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
