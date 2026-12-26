import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { classifyFile } = require('../../scripts/lib/visual-design-diff.js');
const classify = (before, after) => classifyFile({ file: 'src/example.tsx', oldSource: `function View(){return ${before}}`, newSource: `function View(){return ${after}}` }).design;

test('adding a loading identifier to an existing disabled OR condition is fix-only', () => {
  assert.equal(classify('<button disabled={!date || dark || saving}/>', '<button disabled={!date || dark || saving || scheduleLoading}/>'), false);
  assert.equal(classify('<button disabled={disabled || dark}/>', '<button disabled={disabled || dark || scheduleLoading}/>'), false);
});

test('other disabled and visual changes still require approval', () => {
  for (const [before, after] of [
    ['<button/>', '<button disabled={loading}/>'],
    ['<button disabled={saving}/>', '<button disabled={loading}/>'],
    ['<button disabled={saving || loading}/>', '<button disabled={saving}/>'],
    ['<button disabled={saving}/>', '<button disabled={saving || getLoading()}/>'],
    ['<button disabled={saving}/>', '<button disabled={saving && loading}/>'],
    ['<button className={saving}/>', '<button className={saving || loading}/>'],
  ]) assert.equal(classify(before, after), true, `${before} -> ${after}`);
});

test('the logic exemption can be disabled', () => {
  const oldSource = 'function View(){return <button disabled={saving}/>}';
  const newSource = 'function View(){return <button disabled={saving || loading}/>}';
  assert.equal(classifyFile({ file: 'src/example.tsx', oldSource, newSource, env: { VISUAL_LOGIC_ONLY_DISABLED: '1' } }).design, true);
});
