// LIVE-DATA-LANE: guards the live shows.json and diary-search output; runs in check-corpus-drift.yml so a bot data commit cannot turn test.yml red.
// BRO-9688 class guard: a 1-2 char venue (other than the real O2 arena) in shows.json or in the
// published diary files. diary-search.json rows carry `venue`; diary-lookup.json rows carry `v`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { REAL_SHORT_VENUES } = require('./diary-venue.js');
const root = path.resolve(import.meta.dirname, '..', '..');
const load = (p) => JSON.parse(fs.readFileSync(path.join(root, p), 'utf8'));
const isJunk = (v) => typeof v === 'string' && v.trim().length > 0 && v.trim().length <= 2 && !REAL_SHORT_VENUES.has(v.trim());
const rowsOf = (d) => (Array.isArray(d) ? d : d.shows || d.entries || []);

test('shows.json has no junk 1-2 char venues', (t) => {
  if (!fs.existsSync(path.join(root, 'data/shows.json'))) return t.skip('data/shows.json absent');
  const bad = rowsOf(load('data/shows.json')).filter((s) => isJunk(s.venue)).map((s) => `${s.id}:${s.venue}`);
  assert.deepEqual(bad, []);
});

for (const [file, key] of [['public/data/diary-search.json', 'venue'], ['public/data/diary-lookup.json', 'v']]) {
  test(`${file} has no junk 1-2 char venues`, (t) => {
    if (!fs.existsSync(path.join(root, file))) return t.skip(`${file} is generated, absent in this checkout`);
    const rows = rowsOf(load(file));
    // vacuity guard: the key read here must really exist on rows (it was read as the wrong key once)
    assert.ok(rows.some((r) => r && typeof r[key] === 'string' && r[key].length > 2), `rows carry a \`${key}\` field`);
    const bad = rows.filter((r) => r && isJunk(r[key])).map((r) => `${r.id}:${r[key]}`);
    assert.deepEqual(bad, []);
  });
}

test('diary-lookup.json: the venue match key vk never outlives a dropped or repaired v', (t) => {
  const file = 'public/data/diary-lookup.json';
  if (!fs.existsSync(path.join(root, file))) return t.skip(`${file} is generated, absent in this checkout`);
  const rows = rowsOf(load(file));
  // short vk values like 'wp' are normalized real venues; the invariant is vk follows the cleaned v
  const bad = rows.filter((r) => r && typeof r.vk === 'string' && (r.vk === '02' || !r.v)).map((r) => `${r.id}:v=${r.v}:vk=${r.vk}`);
  assert.deepEqual(bad, []);
});
