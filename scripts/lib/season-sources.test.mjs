// BRO-8476: every pro theatre on a finder allowlist has a season source or an explicit opt-out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const C = createRequire(import.meta.url)('./city-finder-config.js');

test('every pro theatre has a SEASON_SOURCES entry or is in SEASON_SOURCE_OPT_OUT', () => {
  const missing = [];
  for (const [city, f] of Object.entries(C.FINDERS)) for (const t of f.theatres || []) {
    if (t.pro && !C.SEASON_SOURCES[t.name] && !C.SEASON_SOURCE_OPT_OUT.has(t.name)) missing.push(`${city}: ${t.name}`);
  }
  assert.deepEqual(missing, []);
});

test('an opt-out is never also a season source, and the Wheelock and Company Theatre pages exist', () => {
  for (const n of C.SEASON_SOURCE_OPT_OUT) assert.equal(C.SEASON_SOURCES[n], undefined, n);
  assert.deepEqual(C.SEASON_SOURCES['Wheelock Family Theatre'].pages, ['https://www.wheelockfamilytheatre.org/']);
  assert.deepEqual(C.SEASON_SOURCES['The Company Theatre'].pages, ['https://www.companytheatre.com/']);
});

test('every opt-out names a real pro theatre on a finder (no stale entries)', () => {
  const pro = new Set();
  for (const f of Object.values(C.FINDERS)) for (const t of f.theatres || []) if (t.pro) pro.add(t.name);
  const stale = [...C.SEASON_SOURCE_OPT_OUT].filter((n) => !pro.has(n));
  assert.deepEqual(stale, []);
});
