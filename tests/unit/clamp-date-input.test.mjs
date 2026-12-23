import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { clampDateInput } = require('../../src/lib/clamp-date-input.js');

test('a value outside min/max is held at the nearest limit', () => {
  assert.equal(clampDateInput('2027-07-10', '1950-01-01', '2026-12-23'), '2026-12-23');
  assert.equal(clampDateInput('1920-01-01', '1950-01-01', '2026-12-23'), '1950-01-01');
  assert.equal(clampDateInput('2026-12-01', '1950-01-01', '2026-12-23'), '2026-12-01');
  assert.equal(clampDateInput('', '1950-01-01', '2026-12-23'), '');
  assert.equal(clampDateInput('19:30', undefined, undefined), '19:30');
});

// iPhone Safari ignores min/max on date inputs, so every component that renders one must also bound the value.
test('every native date input bounds its value in code, not only with min/max', () => {
  const root = new URL('../../src/', import.meta.url);
  const files = readdirSync(root, { recursive: true }).filter((f) => f.endsWith('.tsx'));
  const withInput = files.filter((f) => {
    const s = readFileSync(new URL(f, root), 'utf8');
    return /type="(date|month|datetime-local)"/.test(s) || /type\?: 'date'/.test(s);
  });
  assert.ok(withInput.length >= 2, `found ${withInput.length} date inputs`);
  const unbounded = withInput.filter((f) => !/\b(clampDateInput|pickedDay)\(/.test(readFileSync(new URL(f, root), 'utf8')));
  assert.deepEqual(unbounded, []);
});
