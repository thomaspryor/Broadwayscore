// BRO-9360: no test may read the real repo's history past HEAD (CI clones at depth 1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { findShallowHistoryUses } = require('./shallow-history-lint.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('flags HEAD~N against the repo root, not temp repos or opted-out lines', () => {
  assert.equal(findShallowHistoryUses("const r = F.selectForTree(ROOT, 'HEAD~1', 'HEAD', {});").length, 1);
  assert.equal(findShallowHistoryUses("git(['-C', process.cwd(), 'diff', 'HEAD~2']);").length, 1);
  assert.equal(findShallowHistoryUses("git(dir, 'rev-parse', 'HEAD~1');").length, 0);
  assert.equal(findShallowHistoryUses("F.selectForTree(ROOT, 'HEAD', 'HEAD');").length, 0);
  assert.equal(findShallowHistoryUses("x(ROOT, 'HEAD~1'); // shallow-ok: expects the failure").length, 0);
});

test('no tracked test file diffs the real repo past HEAD (CI checkout is depth 1)', () => {
  const ls = spawnSync('git', ['-C', ROOT, 'ls-files', '-z', '--', 'scripts', 'tests', '.claude'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(ls.status, 0, ls.stderr);
  const files = ls.stdout.split('\0').filter((f) => /\.test\.(?:mjs|cjs|js|ts)$/.test(f) && f !== 'scripts/lib/shallow-history-lint.test.mjs');
  const hits = [];
  for (const f of files) {
    let src; try { src = fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch { continue; }
    for (const h of findShallowHistoryUses(src)) hits.push(`${f}:${h.line}: ${h.text}`);
  }
  assert.deepEqual(hits, [], 'use a temp git repo or HEAD...HEAD instead (or mark `shallow-ok: <reason>`)');
});
