// LIVE-DATA-LANE: guards the live shows.json and diary-search output; runs in check-corpus-drift.yml so a bot data commit cannot turn test.yml red.
// BRO-9688 class guard: a 1-2 char venue in shows.json leaks into diary-search
// (public/data/diary-search.json `v`). Fails if any such venue reappears.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..', '..');
const load = (p) => JSON.parse(fs.readFileSync(path.join(root, p), 'utf8'));
const isJunk = (v) => typeof v === 'string' && v.trim().length > 0 && v.trim().length <= 2;

test('shows.json has no 1-2 char venues', (t) => {
  const f = path.join(root, 'data/shows.json');
  if (!fs.existsSync(f)) return t.skip('data/shows.json absent');
  const d = load('data/shows.json');
  const shows = Array.isArray(d) ? d : d.shows;
  const bad = shows.filter((s) => isJunk(s.venue)).map((s) => `${s.id}:${s.venue}`);
  assert.deepEqual(bad, []);
});

test('diary-search.json has no 1-2 char venues', (t) => {
  const f = path.join(root, 'public/data/diary-search.json');
  if (!fs.existsSync(f)) return t.skip('diary-search.json absent');
  const d = load('public/data/diary-search.json');
  const rows = Array.isArray(d) ? d : d.shows || d.entries || [];
  const bad = rows.filter((r) => r && isJunk(r.v)).map((r) => `${r.id}:${r.v}`);
  assert.deepEqual(bad, []);
});
