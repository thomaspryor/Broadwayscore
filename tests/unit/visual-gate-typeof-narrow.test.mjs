import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { classifyFile } = require('../../scripts/lib/visual-design-diff.js');
const design = (a, b) => classifyFile({ file: 'src/example.tsx', oldSource: a, newSource: b }).design;
const effect = (body) => `function X(){ useEffect(() => { ${body} }, []); return <div className="row"/>; }`;
const prop = (expr) => `function X(){ return <List onRenderItem={(v) => ${expr}}/>; }`;

test('a changed type name stays design (render prop, effect setState)', () => {
  assert.equal(design(prop("typeof v === 'string' ? <b/> : <i/>"), prop("typeof v === 'number' ? <b/> : <i/>")), true);
  assert.equal(design(effect("if (typeof x === 'string') set('a');"), effect("if (typeof x === 'number') set('a');")), true);
});

test("a new 'undefined' guard that can change what shows stays design", () => {
  assert.equal(design(effect('setOpen(true);'), effect("if (typeof window === 'undefined') setOpen(true);")), true);
  assert.equal(design(effect('setOpen(true);'), effect("if (typeof window !== 'undefined') return; setOpen(true);")), true);
  assert.equal(design(prop('<B/>'), prop("typeof window === 'undefined' && <B/>")), true);
});

test('only a crash guard around the same constructor is fix-only', () => {
  const old = effect('const ro = new ResizeObserver(update);');
  assert.equal(design(old, effect("const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);")), false);
  assert.equal(design(old, effect("const ro = typeof MutationObserver === 'undefined' ? null : new ResizeObserver(update);")), true);
  assert.equal(design(old, effect("const ro = typeof ResizeObserver !== 'undefined' ? null : new ResizeObserver(update);")), true);
  assert.equal(design(old, effect("const ro = typeof ResizeObserver === 'undefined' ? fallback : new ResizeObserver(update);")), true);
});

test('a guard inside try stays design: it can skip a catch fallback', () => {
  const old = effect('try { const o = new ResizeObserver(cb); } catch { setV(true); }');
  assert.equal(design(old, old.replace('new ResizeObserver(cb)', "typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(cb)")), true);
});
