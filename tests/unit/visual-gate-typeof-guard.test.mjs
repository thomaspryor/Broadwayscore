import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { classifyFile } = require('../../scripts/lib/visual-design-diff.js');
const classify = (oldSource, newSource) => classifyFile({ file: 'src/example.tsx', oldSource, newSource });
const component = (body) => `function X(){ ${body}; return <div className="row"/>; }`;

test('BRO-9527 ResizeObserver guards inside effects are fix-only', () => {
  for (const hook of ['useEffect', 'useLayoutEffect']) {
    const oldSource = component(`${hook}(() => { const ro = new ResizeObserver(update); ro?.observe(el); return () => ro?.disconnect(); }, [])`);
    const newSource = oldSource.replace('new ResizeObserver(update)', "typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)");
    assert.equal(classify(oldSource, newSource).design, false, hook);
  }
});

test('typeof comparisons support reversed operands and parentheses', () => {
  const oldSource = component('useEffect(() => { run(); }, [])');
  for (const condition of ["'undefined' !== (typeof window)", "(typeof window) == ('object')", "typeof window != `undefined`"]) {
    assert.equal(classify(oldSource, component(`useEffect(() => { if (${condition}) run(); }, [])`)).design, false, condition);
  }
});

test('visible changes and non-typeof strings still require approval', () => {
  const oldSource = component('useEffect(() => { run(); }, [])');
  for (const body of [
    `useEffect(() => { if (value === 'undefined') run(); }, [])`,
    `useEffect(() => { if (typeof window === 'undefined') el.className = 'hidden'; }, [])`,
    `useEffect(() => { setMode(typeof window === 'undefined' ? 'a' : 'b'); }, [])`,
  ]) assert.equal(classify(oldSource, component(body)).design, true, body);
  assert.equal(classify(component(''), `function X(){ return <div className={typeof window === 'undefined' ? 'a' : 'b'}/>; }`).design, true);
});
