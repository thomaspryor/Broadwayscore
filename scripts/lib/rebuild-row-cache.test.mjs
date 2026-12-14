/**
 * BRO-9291: a cold poller rebuild (global key changed by a code edit) must seed
 * the cache for the next poll; a warm one must not re-save. Uses the real
 * rebuild-row-cache save() and the real decision function.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { shouldSaveRowCache } = require('./row-cache-save-decision.js');
const lib = require('./rebuild-row-cache.js');

function tmpCache() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rc-')), 'cache.json');
}
const write = (p, o) => fs.writeFileSync(p, JSON.stringify(o));

test('cold run (bornAt just now) saves', () => {
  const p = tmpCache();
  write(p, { bornAt: Date.now() - 60_000 });
  assert.equal(shouldSaveRowCache({ cachePath: p }).save, true);
});

test('warm run (replayed entries keep the old bornAt) does not save', () => {
  const p = tmpCache();
  write(p, { bornAt: Date.now() - 3 * 3600_000 });
  assert.equal(shouldSaveRowCache({ cachePath: p }).save, false);
});

test('missing/corrupt cache or non-main ref does not save', () => {
  const p = tmpCache();
  assert.equal(shouldSaveRowCache({ cachePath: p }).save, false);
  fs.writeFileSync(p, 'not json');
  assert.equal(shouldSaveRowCache({ cachePath: p }).save, false);
  write(p, { bornAt: Date.now() });
  assert.equal(shouldSaveRowCache({ cachePath: p, ref: 'refs/heads/other' }).save, false);
});

test('real row cache: a run that replayed nothing stamps bornAt=now, so the decision saves', () => {
  const p = tmpCache();
  const rc = lib.createRowCache({ mode: 'on', cachePath: p, log: () => {} });
  assert.ok(rc.save('k'));
  assert.equal(shouldSaveRowCache({ cachePath: p }).save, true);
});
