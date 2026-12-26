// BRO-9527: old Safari has no ResizeObserver. Every `new ResizeObserver` in src must be guarded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

function walk(d, out = []) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(tsx?|jsx?)$/.test(e.name)) out.push(p);
  }
  return out;
}

test('every new ResizeObserver in src is guarded by a typeof check', () => {
  const bad = [];
  for (const f of walk('src')) {
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    lines.forEach((l, i) => {
      if (!/new ResizeObserver\(/.test(l) || /^\s*(\/\/|\*)/.test(l)) return;
      const ctx = lines.slice(Math.max(0, i - 6), i + 1).join('\n');
      if (!/typeof ResizeObserver\s*===?\s*'undefined'/.test(ctx)) bad.push(`${f}:${i + 1}`);
    });
  }
  assert.deepEqual(bad, []);
});
