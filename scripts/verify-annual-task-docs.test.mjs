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
    // The doc may SAY never to use these; it may not tell the worker to.
    const t2 = t.replace(/never use Notion, EnterWorktree or any Mac path/i, '');
    assert.doesNotMatch(t2, /notion|EnterWorktree/i);
    assert.doesNotMatch(t, /\/Users\//);
    assert.doesNotMatch(t, /push (straight )?to main|git push origin main/i);
    if (/olivier/.test(name)) assert.match(t, /update-precursor-awards\.yml -f ceremony=olivier/, 'the workflow collects and publishes Olivier data; the task never writes it');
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

  test(`${name}.md only names workflows and flags that exist`, () => {
    const t = read(name);
    for (const m of t.matchAll(/\b([\w-]+\.yml)\b/g)) {
      assert.ok(fs.existsSync(path.join(ROOT, '.github/workflows', m[1])), `${name}.md names workflow ${m[1]}, which does not exist`);
    }
    // Flags the docs rely on, checked against the script or workflow that must accept them.
    const need = [
      ['scripts/enrich-olivier-awards.js', '--dry-run', /olivier/],
      ['scripts/scrape-tony-nominees.js', '--missing', /tony/],
      ['scripts/scrape-tony-nominees.js', '--year', /tony/],
      ['scripts/cloud-dispatch.js', '--wait', /tony|pulitzer|dd-occ|olivier/],
      ['scripts/enrich-awards-with-precursors.js', '--dry-run', /pulitzer|dd-occ/],
    ];
    for (const [file, flag, applies] of need) {
      if (!applies.test(name) || !t.includes(flag)) continue;
      assert.ok(fs.readFileSync(path.join(ROOT, file), 'utf8').includes(flag), `${name}.md uses ${flag} but ${file} does not accept it`);
    }
  });
}
