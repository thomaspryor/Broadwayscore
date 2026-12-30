/**
 * BRO-10271: every audit that can rewrite its baseline must also be able to say
 * which entries are stale, or a fixed violation stays excused and can come back.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const DIR = new URL('../', import.meta.url);

// Name → why it needs no stale modes.
const EXEMPT = {
  'audit-safe-form-allowlist.js': 'only mentions --update-baseline in a comment about other audits',
};

// The older audits handle --check-stale by hand rather than through runStaleModes.
const handlesStale = (src) => /runStaleModes\s*\(/.test(src) || /(includes|===|has)\(?\s*['"]--check-stale['"]/.test(src);

const audits = fs.readdirSync(DIR).filter((f) => /^audit-.*\.js$/.test(f))
  .filter((f) => fs.readFileSync(new URL(f, DIR), 'utf8').includes('--update-baseline'));

test('the scan finds the baseline audits', () => {
  assert.ok(audits.length >= 15, `only ${audits.length} found`);
});

test('every baseline audit has a stale check or a named exemption', () => {
  const missing = audits.filter((f) => !EXEMPT[f] && !handlesStale(fs.readFileSync(new URL(f, DIR), 'utf8')));
  assert.deepEqual(missing, [], 'add --check-stale/--prune-stale with scripts/lib/stale-baseline.js runStaleModes()');
});

test('no exemption is unused', () => {
  assert.deepEqual(Object.keys(EXEMPT).filter((f) => !audits.includes(f)), []);
});
