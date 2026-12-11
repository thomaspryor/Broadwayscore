// The owner has banned the theater masks emoji site-wide (BRO-8203, Dec 2026).
// Ratchet: the count of existing uses may only go down, and pages already cleaned stay clean.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const MASKS = '\u{1F3AD}';
// Lower this as the remaining uses are replaced. Never raise it.
const BASELINE = 72;
const CLEAN_FILES = ['src/app/my-shows/MyShowsClient.tsx'];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(tsx?|jsx?|css|md|json)$/.test(name)) out.push(p);
  }
  return out;
}

test('cleaned files contain no theater masks emoji', () => {
  for (const f of CLEAN_FILES) {
    assert.ok(!readFileSync(f, 'utf8').includes(MASKS), `${f} uses the banned theater masks emoji`);
  }
});

test('theater masks emoji count under src/ never grows', () => {
  const count = walk('src').reduce((n, f) => n + readFileSync(f, 'utf8').split(MASKS).length - 1, 0);
  assert.ok(count <= BASELINE, `Found ${count} uses of the banned theater masks emoji (baseline ${BASELINE}). Use an SVG icon instead.`);
});
