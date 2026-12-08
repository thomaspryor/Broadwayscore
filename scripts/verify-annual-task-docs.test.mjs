// BRO-7151: the six annual awards scheduled tasks read their steps from these docs. A stale doc
// (Notion cards, EnterWorktree, a Mac path, a script that no longer exists) breaks a task once a year,
// months after anyone looks. This test fails the day a doc drifts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..');
const DOCS = [
  'annual-olivier-nominees', 'annual-olivier-winners', 'annual-tony-nominees',
  'annual-pulitzer-dl-nydccc', 'annual-dd-occ-dl', 'annual-tony-winners',
];
const read = (n) => fs.readFileSync(path.join(ROOT, 'docs/cloud-routines', `${n}.md`), 'utf8');

for (const name of DOCS) {
  test(`${name}.md exists and points the task at itself`, () => {
    const t = read(name);
    assert.ok(t.includes(`docs/cloud-routines/${name}.md`), 'doc must name its own path (the short task prompt points here)');
  });

  test(`${name}.md has no stale instructions`, () => {
    const t = read(name);
    assert.doesNotMatch(t.replace(/Notion is retired[^\n]*/g, ''), /notion/i);
    assert.doesNotMatch(t.replace(/Never use Notion, EnterWorktree[^\n]*/g, ''), /EnterWorktree/);
    assert.doesNotMatch(t, /\/Users\//);
    assert.doesNotMatch(t, /push (straight )?to main|git push origin main/i);
    assert.match(t, /land\/annual|refs\/heads\/land\//, 'must land via land/<name>');
  });

  test(`${name}.md only names repo files that exist`, () => {
    const t = read(name);
    const refs = new Set([...t.matchAll(/\b((?:scripts|memory|cloud-memory|docs|\.github)\/[\w./-]+\.(?:js|ts|mjs|md|yml))\b/g)].map((m) => m[1]));
    assert.ok(refs.size > 0);
    for (const r of refs) {
      if (/YYYY|\$\(/.test(r)) continue;
      assert.ok(fs.existsSync(path.join(ROOT, r)), `${name}.md names ${r}, which does not exist`);
    }
  });
}
