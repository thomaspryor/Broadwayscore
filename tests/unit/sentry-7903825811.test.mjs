import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { observeResize } = require('../../src/lib/observe-resize.js');

test('missing ResizeObserver falls back to window resize and cleans up', () => {
  const original = globalThis.window;
  const listeners = new Map();
  globalThis.window = { addEventListener: (type, fn) => listeners.set(type, fn), removeEventListener: (type, fn) => { if (listeners.get(type) === fn) listeners.delete(type); } };
  try {
    let calls = 0;
    const stop = observeResize([{}, {}, {}], () => calls++);
    listeners.get('resize')();
    assert.equal(calls, 1);
    stop();
    assert.equal(listeners.has('resize'), false);
  } finally { globalThis.window = original; }
});

test('native observer watches every element and disconnects', () => {
  const original = globalThis.ResizeObserver;
  const seen = [];
  let disconnected = false;
  globalThis.ResizeObserver = class { constructor(callback) { this.callback = callback; } observe(el) { seen.push(el); } disconnect() { disconnected = true; } };
  try {
    const elements = [{}, {}, {}];
    const stop = observeResize(elements, () => {});
    assert.deepEqual(seen, elements);
    stop();
    assert.equal(disconnected, true);
  } finally { globalThis.ResizeObserver = original; }
});

test('both resize consumers use the guarded observer', () => {
  for (const file of ['../../src/components/ScrollRow.tsx', '../../src/app/admin/traffic/Dashboard.tsx']) {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.match(src, /observeResize\(/, file);
    assert.doesNotMatch(src, /new ResizeObserver\(/, file);
  }
});
