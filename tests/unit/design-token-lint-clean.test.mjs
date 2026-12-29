// src/ passes the design-token lint (BRO-10256).
//
// The lint only ran in a test.yml job, after a change was already on main: the
// trip planner landed with a clamped-link violation and turned that job red. As
// a unit test it also runs before landing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { lintFile } = createRequire(import.meta.url)('../../scripts/lint-design-tokens.js');

test('src/ has no design-token violation', () => {
  const r = spawnSync('node', ['scripts/lint-design-tokens.js'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /scanned [1-9]\d{2,} files/);
});

test('a clamped link is flagged, and a reasoned exemption on its line clears it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'design-lint-'));
  try {
    const f = join(dir, 'a.tsx');
    writeFileSync(f, '<Link href="/x" className="line-clamp-2">T</Link>\n');
    assert.deepEqual(lintFile(f).map((v) => v.rule.id), ['clamped-link']);
    writeFileSync(f, '<Link // design-lint-ok[clamped-link]: inside a list item\n  href="/x" className="line-clamp-2">T</Link>\n');
    assert.deepEqual(lintFile(f), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
