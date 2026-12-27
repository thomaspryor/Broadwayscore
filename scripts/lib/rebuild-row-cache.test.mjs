/**
 * BRO-9291: a cold poller rebuild (global key changed by a code edit) must seed
 * the cache for the next poll; a warm one must not re-save. Uses the real
 * rebuild-row-cache save() and the real decision function.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { shouldSaveRowCache, readBornAt } = require('./row-cache-save-decision.js');
const lib = require('./rebuild-row-cache.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');

function tmpCache(t) {
  return path.join(makeTmpDir(t, 'bro9291-rc-'), 'cache.json');
}
const write = (p, o) => fs.writeFileSync(p, JSON.stringify(o));

const MAIN = 'refs/heads/main';

test('cold run (bornAt differs from the restored one, or nothing restored) saves', (t) => {
  const p = tmpCache(t);
  write(p, { bornAt: 2000 });
  assert.equal(shouldSaveRowCache({ cachePath: p, bornBefore: 1000, ref: MAIN }).save, true);
  assert.equal(shouldSaveRowCache({ cachePath: p, bornBefore: null, ref: MAIN }).save, true);
});

test('warm run keeps the restored bornAt, even a minutes-old one: no re-save', (t) => {
  const p = tmpCache(t);
  const fresh = Date.now() - 60_000; // cache a few minutes old: the case an age window got wrong
  write(p, { bornAt: fresh });
  assert.equal(shouldSaveRowCache({ cachePath: p, bornBefore: fresh, ref: MAIN }).save, false);
});

test('missing/corrupt cache, non-main ref, or unset ref does not save', (t) => {
  const p = tmpCache(t);
  assert.equal(shouldSaveRowCache({ cachePath: p, ref: MAIN }).save, false);
  fs.writeFileSync(p, 'not json');
  assert.equal(shouldSaveRowCache({ cachePath: p, ref: MAIN }).save, false);
  write(p, { bornAt: Date.now() });
  assert.equal(shouldSaveRowCache({ cachePath: p, ref: 'refs/heads/other' }).save, false);
  assert.equal(shouldSaveRowCache({ cachePath: p }).save, false);
});

test('real row cache: a run that replayed nothing stamps bornAt=now, so the decision saves', (t) => {
  const p = tmpCache(t);
  const rc = lib.createRowCache({ mode: 'on', cachePath: p, log: () => {} });
  assert.ok(rc.save('k'));
  assert.equal(shouldSaveRowCache({ cachePath: p, bornBefore: readBornAt(p) - 1, ref: MAIN }).save, true);
  // second run restores that file, replays nothing new it needs... same file => warm
  assert.equal(shouldSaveRowCache({ cachePath: p, bornBefore: readBornAt(p), ref: MAIN }).save, false);
});
