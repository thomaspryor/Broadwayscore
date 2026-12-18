// BRO-9564: autostash restore's registry merge fallback.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { mergeFiles } = require('./autostash-registry-merge.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const dir = makeTmpDir(after, 'asrm-');
const w = (n, v) => { const f = path.join(dir, n); fs.writeFileSync(f, v === '' ? '' : JSON.stringify(v, null, 2) + '\n'); return f; };
const row = (k, t) => ({ conditionKey: k, queuedAt: `2026-12-18T00:00:0${t}Z` });

test('alert-digest-queue: union of both sides, base-present remote row we drained stays gone', () => {
  const out = mergeFiles('data/audit/alert-digest-queue.json', w('b', [row('a', 1), row('d', 1)]), w('o', [row('a', 1), row('c', 3)]), w('t', [row('a', 1), row('d', 1), row('b', 2)]));
  const keys = JSON.parse(out).map((e) => e.conditionKey).sort();
  assert.deepEqual(keys, ['a', 'b', 'c']);
});

test('empty base file means no true base (nothing drained)', () => {
  const out = mergeFiles('data/audit/alert-digest-queue.json', w('b0', ''), w('o0', [row('c', 3)]), w('t0', [row('d', 1)]));
  assert.deepEqual(JSON.parse(out).map((e) => e.conditionKey).sort(), ['c', 'd']);
});

test('single-writer path and additions-only (localReconcile) entries are refused, never wrapped', () => {
  const f = w('x', {});
  assert.equal(mergeFiles('data/audit/show-review-gap.json', f, f, f), null);
  const { CORE_DATA_MERGE_REGISTRY } = require('./core-data-merge-registry.js');
  const adds = CORE_DATA_MERGE_REGISTRY.filter((e) => e.surface === 'public-repo' && e.localReconcile && e.merge);
  assert.ok(adds.length > 0);
  for (const e of adds) assert.equal(mergeFiles(`data/${e.file}`, f, f, f), null, e.file);
});

test('upstream deletion (empty theirs) is never resurrected', () => {
  const { CORE_DATA_MERGE_REGISTRY } = require('./core-data-merge-registry.js');
  const j = CORE_DATA_MERGE_REGISTRY.find((e) => e.surface === 'public-repo' && e.format === 'jsonl' && e.merge && !e.localReconcile);
  if (!j) return;
  const f = w('xj', []);
  assert.equal(mergeFiles(`data/${j.file}`, f, f, w('empty', '')), null);
});
