// Holds the site toast the owner picked (BRO-9700, 2026-12-21): a light bar with
// dark ink, the same as the iOS app. Fails if a colored pill comes back, or if a
// caller styles a link inside a toast with white text (unreadable on the bar).
// Run: node --test scripts/toast-light-bar.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const toast = readFileSync('src/components/ui/Toast.tsx', 'utf8');

test('the toast is the light bar, not colored pills', () => {
  assert.match(toast, /bg-toast text-toast-ink/);
  assert.doesNotMatch(toast, /bg-(emerald|red|blue)-\d/);
});

test('links inside a toast take the action color from Toast.tsx', () => {
  assert.match(toast, /\[&_a\]:!text-toast-action/);
});

function* walk(dir) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (/\.(tsx|ts)$/.test(f)) yield p;
  }
}

test('no toast caller uses white text classes (invisible on the light bar)', () => {
  const bad = [];
  for (const file of walk('src')) {
    const src = readFileSync(file, 'utf8');
    if (!/showToast/.test(src)) continue;
    for (const m of src.matchAll(/showToast\??\.?\(([\s\S]{0,600}?)\)\s*[;,]/g)) {
      if (/text-white/.test(m[1])) bad.push(file);
    }
  }
  assert.deepEqual([...new Set(bad)], []);
});
