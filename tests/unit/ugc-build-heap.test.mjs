// BRO-9572: test-ugc.yml's `npm run build` OOMed at package.json's 6144MB heap.
// The workflow must set a larger heap via NODE_OPTIONS (last flag wins).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const wf = fs.readFileSync('.github/workflows/test-ugc.yml', 'utf8');

test('test-ugc build heap exceeds package.json build heap', () => {
  const base = Number(/max-old-space-size=(\d+)/.exec(pkg.scripts.build)[1]);
  const step = wf.slice(wf.indexOf('name: Build with userAccounts flag'));
  const m = /NODE_OPTIONS:\s*"[^"]*--max-old-space-size=(\d+)/.exec(step);
  assert.ok(m, 'build step must set NODE_OPTIONS --max-old-space-size');
  assert.ok(Number(m[1]) > base, `${m[1]} must exceed ${base}`);
});
