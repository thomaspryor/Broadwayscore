// BRO-8678: the audit counts too-long rejects that shipped no LLM quote, and refuses to pass without data.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
const require = createRequire(import.meta.url);
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const { countTooLongWithoutQuote } = require('../../scripts/audit-pull-quote-too-long.js');

test('counts only too-long rejects with no llmPullQuote', () => {
  const root = makeTmpDir(after, 'ptl-');
  fs.mkdirSync(path.join(root, 'show-a'));
  const w = (f, o) => fs.writeFileSync(path.join(root, 'show-a', f), JSON.stringify(o));
  w('a.json', { llmPullQuoteRejectReason: 'too-long' });
  w('b.json', { llmPullQuoteRejectReason: 'too-long', llmPullQuote: 'A fine quote.' });
  w('c.json', { llmPullQuoteRejectReason: 'too-short' });
  w('d.json', {});
  fs.writeFileSync(path.join(root, 'show-a', 'broken.json'), '{nope');
  const { n, files } = countTooLongWithoutQuote(root);
  assert.equal(n, 1);
  assert.deepEqual(files, ['show-a/a.json']);
});

test('CLI exits 3 (cannot verify), never 0, when review-texts is absent', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
  if (fs.existsSync(path.join(root, 'data', 'review-texts'))) return;
  const r = spawnSync('node', ['scripts/audit-pull-quote-too-long.js'], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 3);
});
