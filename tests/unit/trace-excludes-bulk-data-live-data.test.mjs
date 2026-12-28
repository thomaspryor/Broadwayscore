// LIVE-DATA-LANE: sizes the real top-level data/ files, tracked and private, which bots rewrite. Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101, BRO-10111).
//
// BRO-8165: a top-level data/<file> over 10MB must be excluded from function tracing
// in next.config.js, or be a file the site reads. The rule itself is unit tested in
// trace-excludes-bulk-data.test.mjs; this file applies it to today's data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const { readTracingExcludes, topLevelDataOffenders } = createRequire(import.meta.url)('../../scripts/lib/trace-exclude-rules.js');

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LIMIT_BYTES = 10_000_000;
// Read by server functions at runtime (pending-intake.js etc.) or imported by src/.
const RUNTIME_READ_FILES = new Set(['data/shows.json', 'data/reviews.json', 'data/grosses-history.json', 'data/cast-manifest.json']);

// Tracked blobs, plus whatever is on disk: private core data is gitignored, so git
// ls-tree cannot see it.
function topLevelDataFiles() {
  const out = execFileSync('git', ['ls-tree', '-l', 'HEAD', '--', 'data/'], { cwd: ROOT, encoding: 'utf8' });
  const files = [];
  for (const line of out.split('\n')) {
    const m = line.match(/^\S+ blob \S+\s+(\d+)\t(.+)$/);
    if (m) files.push({ path: m[2], bytes: Number(m[1]) });
  }
  const dir = path.join(ROOT, 'data');
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      const st = fs.statSync(path.join(dir, name), { throwIfNoEntry: false });
      if (st && st.isFile()) files.push({ path: `data/${name}`, bytes: st.size });
    }
  }
  return files;
}

test('every top-level data/ file over 10MB is excluded from function tracing or a declared runtime read', () => {
  const files = topLevelDataFiles();
  assert.ok(files.length > 0, 'found no top-level data/ files');
  const offenders = topLevelDataOffenders(files, readTracingExcludes(ROOT), RUNTIME_READ_FILES, LIMIT_BYTES);
  assert.deepEqual(offenders, [], `add the file to outputFileTracingExcludes in next.config.js (or RUNTIME_READ_FILES if a server route reads it): ${offenders.join(', ')}`);
});
