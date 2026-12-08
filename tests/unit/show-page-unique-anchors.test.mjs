// The show page places empty jump anchors (<div id="X" className="scroll-mt-20" />)
// in ShowPageBelowFold. A card that also sets id="X" makes the id appear twice:
// invalid HTML, and a #X link can land on the wrong element. Found 2026-12-07 on
// #discount-tickets (LotteryRushCard) and #audience (AudienceBuzzCard).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = new URL('../../', import.meta.url).pathname;
const below = fs.readFileSync(path.join(root, 'src/components/show-page/ShowPageBelowFold.tsx'), 'utf8');
const anchors = [...below.matchAll(/<div id="([\w-]+)" className="scroll-mt-20" \/>/g)].map((m) => m[1]);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.tsx')) out.push(p);
  }
  return out;
}

test('ShowPageBelowFold has jump anchors to check', () => {
  assert.ok(anchors.length >= 5, `found only ${anchors.length} anchors; the regex no longer matches the markup`);
});

test('no component re-declares a show-page jump anchor id', () => {
  const files = walk(path.join(root, 'src/components')).filter((f) => !f.endsWith('ShowPageBelowFold.tsx'));
  const clashes = [];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const id of anchors) if (new RegExp(`(?<![\\w-])id="${id}"`).test(src)) clashes.push(`${path.relative(root, f)} sets id="${id}"`);
  }
  assert.deepEqual(clashes, []);
});
