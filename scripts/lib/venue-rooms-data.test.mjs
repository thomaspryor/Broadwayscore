// LIVE-DATA-LANE: reads curated data/venue-rooms.json, which hand data edits change, so it runs in the drift lane, not the blocking batch
// BRO-9121: guards for data/venue-rooms.json (curated per-room seat counts). Static file, no live data.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'venue-rooms.json');
const { rooms } = JSON.parse(fs.readFileSync(file, 'utf8'));

test('every room entry has a seat count, a name, the venue\'s own https page and a check date', () => {
  for (const [key, r] of Object.entries(rooms)) {
    assert.match(key, /^[a-z0-9]+(-[a-z0-9]+)*$/, `${key}: key must be slugify(show.venue)`);
    assert.ok(Number.isInteger(r.capacity) && r.capacity > 0 && r.capacity < 1000, `${key}: capacity`);
    assert.ok(typeof r.room === 'string' && r.room.length > 0, `${key}: room name`);
    assert.match(String(r.source), /^https:\/\//, `${key}: source must be the venue's own page`);
    assert.match(String(r.checkedAt), /^\d{4}-\d{2}-\d{2}$/, `${key}: checkedAt`);
  }
});
