// BRO-8923: scheduled board sessions must be told how to get push access to
// Broadwayscore (add_repo with access push) and to land only through land/ branches.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const doc = readFileSync(path.join(root, 'docs/cloud-routines/board-workers.md'), 'utf8');

test('board-workers doc tells sessions to attach Broadwayscore with push access', () => {
  assert.match(doc, /add_repo/);
  assert.match(doc, /repo\s+`Broadwayscore`,\s+access\s+`push`/);
});

test('push access is limited to guarded land/ branches', () => {
  assert.match(doc, /only through the guarded `land\/` branches/);
});
