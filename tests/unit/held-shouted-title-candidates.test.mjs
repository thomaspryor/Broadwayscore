import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const holds = require('../../scripts/lib/shouted-title-holds.js');
const { weShoutedHolds } = require('../../scripts/report-shouted-title-holds.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'holds-'));
const cand = { title: 'HAMILTON', venue: 'Victoria Palace', source: 'discover:wet' };

test('a held candidate is saved and listed, not just logged', () => {
  const file = path.join(tmp(), 'holds.json');
  holds.save(holds.recordHolds(holds.load(file), [cand], new Date('2026-10-01T00:00:00Z')), file);
  const list = holds.listHolds(holds.load(file));
  assert.equal(list.length, 1);
  assert.equal(list[0].title, 'HAMILTON');
  assert.equal(list[0].discoveredAt, '2026-10-01T00:00:00.000Z');
});

test('seeing the same hold again keeps discoveredAt and counts the sighting', () => {
  let s = holds.recordHolds({ holds: {} }, [cand], new Date('2026-10-01T00:00:00Z'));
  s = holds.recordHolds(s, [{ ...cand, venue: 'victoria palace' }], new Date('2026-10-05T00:00:00Z'));
  const [h] = holds.listHolds(s);
  assert.equal(holds.listHolds(s).length, 1);
  assert.equal(h.discoveredAt, '2026-10-01T00:00:00.000Z');
  assert.equal(h.lastSeenAt, '2026-10-05T00:00:00.000Z');
  assert.equal(h.seenCount, 2);
});

test('a resolved hold is removed without touching the others', () => {
  const s = holds.recordHolds({ holds: {} }, [cand, { title: 'WICKED', venue: 'Apollo' }]);
  const [first] = holds.listHolds(s);
  const r = holds.resolveHold(s, first.hash);
  assert.equal(r.removed, true);
  assert.equal(holds.listHolds(r.store).length, 1);
  assert.equal(holds.resolveHold(r.store, 'nope').removed, false);
});

test('West End promoter shouted-title rejections are reported alongside', () => {
  const file = path.join(tmp(), 'we.json');
  fs.writeFileSync(file, JSON.stringify({ rejected: {
    aaa: { kind: 'skip-shouted-title', title: 'CATS', venue: 'X', firstSeen: '2026-10-02T00:00:00Z' },
    bbb: { kind: 'skip-venue', title: 'Other', venue: 'Y', firstSeen: '2026-10-02T00:00:00Z' },
  } }));
  const out = weShoutedHolds(file);
  assert.deepEqual(out.map((h) => h.title), ['CATS']);
});

test('discover-new-shows persists its holds through the shared module', () => {
  const src = fs.readFileSync(new URL('../../scripts/discover-new-shows.js', import.meta.url), 'utf8');
  assert.match(src, /shouted-title-holds/);
  assert.match(src, /pruneHolds\(holds\.recordHolds\(before, heldForTitleReview\), \{ isOnSite \}\)/);
  // BRO-9550: a shouted listing of a show already on the site is skipped before it can become a hold.
  assert.match(src, /titleFix\.manualReview && isOnSite\(show\.title, show\.category\)/);
  assert.match(src, /runningTitleMatcher\(data\.shows, titleKeyLoose\)/);
});

test('holds settle themselves: a title now on the site or unlisted for 90 days is pruned (BRO-9550)', () => {
  const now = new Date('2027-01-10T00:00:00Z');
  let store = holds.recordHolds({ holds: {} }, [cand], new Date('2026-12-30T00:00:00Z'));
  store = holds.recordHolds(store, [{ title: 'NEW SHOW', venue: 'Y' }], new Date('2026-12-30T00:00:00Z'));
  store = holds.recordHolds(store, [{ title: 'GONE SHOW', venue: 'Z' }], new Date('2026-09-01T00:00:00Z'));
  const onSite = new Set(['hamilton']);
  const { store: next, dropped } = holds.pruneHolds(store, { isOnSite: (t) => onSite.has(t.toLowerCase()), now });
  assert.deepEqual(holds.listHolds(next).map((h) => h.title), ['NEW SHOW']);
  assert.deepEqual(dropped.map((d) => `${d.title}:${d.why}`).sort(), ['GONE SHOW:expired', 'HAMILTON:on-site']);
  // A hold seen again recently is not expired, whatever its first sighting.
  const seenAgain = holds.recordHolds(store, [{ title: 'GONE SHOW', venue: 'Z' }], new Date('2027-01-05T00:00:00Z'));
  assert.ok(holds.listHolds(holds.pruneHolds(seenAgain, { now }).store).some((h) => h.title === 'GONE SHOW'));
  assert.equal(holds.HOLD_TTL_DAYS, 90);
});

test('only a running row in the same market counts as already on the site (BRO-9550 review)', () => {
  const { titleKeyLoose } = require('../../scripts/lib/theatermania-ob.js');
  const isOnSite = holds.runningTitleMatcher([
    { title: 'Oklahoma!', status: 'closed', category: 'broadway' },
    { title: 'Hamilton', status: 'open', category: 'broadway' },
    { title: 'Hamilton', status: 'open', category: 'west-end' },
    { title: 'Ragtime', status: 'previews', category: 'broadway' },
  ], titleKeyLoose);
  assert.equal(isOnSite('OKLAHOMA!', 'broadway'), false, 'a revival of a closed title is still held');
  assert.equal(isOnSite('HAMILTON', 'broadway'), true);
  assert.equal(isOnSite('HAMILTON', 'off-broadway'), false, 'another market is a different production');
  assert.equal(isOnSite('RAGTIME', null), true, 'no market given: any running row');
  assert.equal(isOnSite('NEW SHOW', 'broadway'), false);
  // A hold for a closed title survives pruning; one for a running title clears.
  let store = holds.recordHolds({ holds: {} }, [{ title: 'OKLAHOMA!', venue: 'X', category: 'broadway' }, { title: 'HAMILTON', venue: 'Y', category: 'broadway' }]);
  const { store: next } = holds.pruneHolds(store, { isOnSite });
  assert.deepEqual(holds.listHolds(next).map((h) => h.title), ['OKLAHOMA!']);
});
