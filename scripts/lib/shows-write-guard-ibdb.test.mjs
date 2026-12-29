// BRO-8228: a save may not make two rows share an ibdbUrl (validate-data.js
// "Shared ibdbUrl" hard error). backfill-cast.js put three-days-of-rain-2006's
// IBDB page onto three-days-of-rain-2026 on every run (2026-12-03..12-16), failing
// test.yml "Run data validation" until a sweep nulled it again. The guard holds the
// changed row's stored url; rows the save did not change are never rewritten.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createShowsWriteGuard } = require('./shows-write-guard.js');
const { holdNewlySharedIbdbUrls, ibdbUrlHeldElsewhere, syncIbdbUrlsFromCastFiles } = require('./fix-shared-ibdb-urls.js');

const U = 'https://www.ibdb.com/broadway-production/three-days-of-rain-403589';
const FILLER = Array.from({ length: 40 }, (_, i) => ({ id: `filler-${i}`, title: `Filler ${i}`, status: 'closed', type: 'play' }));
const rain = () => [
  { id: 'three-days-of-rain-2006', title: 'Three Days of Rain', status: 'closed', type: 'play', openingDate: '2006-04-19', ibdbUrl: U },
  { id: 'three-days-of-rain-2026', title: 'Three Days of Rain', status: 'open', type: 'play', openingDate: '2026-04-01', ibdbUrl: null, isRevival: true },
];

let dir; let file;
const seed = (shows) => fs.writeFileSync(file, JSON.stringify({ _meta: {}, shows: [...shows, ...FILLER] }, null, 2) + '\n');
const onDisk = (id) => JSON.parse(fs.readFileSync(file, 'utf8')).shows.find((s) => s.id === id);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shows-guard-ibdb-'));
  file = path.join(dir, 'shows.json');
  delete process.env.SHOWS_IBDB_SHARE_GUARD_DISABLED;
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.SHOWS_IBDB_SHARE_GUARD_DISABLED;
});

test('the real incident: a writer copying the 2006 url onto the 2026 revival is held at save', () => {
  seed(rain());
  const g = createShowsWriteGuard(file);
  const data = g.loadShows();
  data.shows.find((s) => s.id === 'three-days-of-rain-2026').ibdbUrl = U;
  g.saveShows(data);
  assert.equal(onDisk('three-days-of-rain-2026').ibdbUrl, null);
  assert.equal(onDisk('three-days-of-rain-2006').ibdbUrl, U, 'the established holder is untouched');
});

test('an unchanged established holder is never rewritten, even when the changed row is the earlier production', () => {
  const shows = rain();
  shows[0].ibdbUrl = 'https://www.ibdb.com/broadway-production/old';
  shows[1].ibdbUrl = U; // the later row holds U on disk
  seed(shows);
  const g = createShowsWriteGuard(file);
  const data = g.loadShows();
  data.shows.find((s) => s.id === 'three-days-of-rain-2006').ibdbUrl = U;
  g.saveShows(data);
  assert.equal(onDisk('three-days-of-rain-2026').ibdbUrl, U);
  assert.equal(onDisk('three-days-of-rain-2006').ibdbUrl, 'https://www.ibdb.com/broadway-production/old', 'changed row keeps its stored url');
});

test('a new row arriving with a held url is written with no url', () => {
  seed(rain().slice(0, 1));
  const g = createShowsWriteGuard(file);
  const data = g.loadShows();
  data.shows.push({ ...rain()[1], ibdbUrl: U });
  g.saveShows(data);
  assert.equal(onDisk('three-days-of-rain-2026').ibdbUrl, null);
});

test('a pair already on disk is left for fix-shared-ibdb-urls.js; an unrelated save does not touch it', () => {
  const shows = rain();
  shows[1].ibdbUrl = U;
  seed(shows);
  const g = createShowsWriteGuard(file);
  const data = g.loadShows();
  data.shows.find((s) => s.id === 'filler-1').status = 'open';
  g.saveShows(data);
  assert.equal(onDisk('three-days-of-rain-2026').ibdbUrl, U);
  assert.equal(onDisk('three-days-of-rain-2006').ibdbUrl, U);
});

test('a distinct url saves normally', () => {
  seed(rain());
  const g = createShowsWriteGuard(file);
  const data = g.loadShows();
  data.shows.find((s) => s.id === 'three-days-of-rain-2026').ibdbUrl = 'https://www.ibdb.com/broadway-production/three-days-of-rain-999';
  g.saveShows(data);
  assert.match(onDisk('three-days-of-rain-2026').ibdbUrl, /-999$/);
});

test('kill switch writes the shared url (validate-data still reports it)', () => {
  process.env.SHOWS_IBDB_SHARE_GUARD_DISABLED = 'true';
  seed(rain());
  const g = createShowsWriteGuard(file);
  const data = g.loadShows();
  data.shows.find((s) => s.id === 'three-days-of-rain-2026').ibdbUrl = U;
  g.saveShows(data);
  assert.equal(onDisk('three-days-of-rain-2026').ibdbUrl, U);
});

test('holdNewlySharedIbdbUrls: two new rows sharing a url both lose it', () => {
  const shows = [{ id: 'a', ibdbUrl: U }, { id: 'b', ibdbUrl: U }];
  const held = holdNewlySharedIbdbUrls(shows, () => [], { env: {} });
  assert.deepEqual(held.map((h) => h.id).sort(), ['a', 'b']);
  assert.equal(shows[0].ibdbUrl, null);
  assert.equal(shows[1].ibdbUrl, null);
});

test('ibdbUrlHeldElsewhere names the other holder, ignores the row itself and empty urls', () => {
  const shows = rain();
  assert.equal(ibdbUrlHeldElsewhere(shows, 'three-days-of-rain-2026', U), 'three-days-of-rain-2006');
  assert.equal(ibdbUrlHeldElsewhere(shows, 'three-days-of-rain-2006', U), null);
  assert.equal(ibdbUrlHeldElsewhere(shows, 'x', null), null);
});

test('dry-run reports the hold it would make, and writes nothing', () => {
  seed(rain());
  const g = createShowsWriteGuard(file, { dryRun: true });
  const data = g.loadShows();
  data.shows.find((s) => s.id === 'three-days-of-rain-2026').ibdbUrl = U;
  const r = g.saveShows(data);
  assert.equal(r.wrote, false);
  assert.deepEqual(r.ibdbUrlHolds.map((h) => [h.id, h.heldBy]), [['three-days-of-rain-2026', 'three-days-of-rain-2006']]);
  assert.equal(data.shows.find((s) => s.id === 'three-days-of-rain-2026').ibdbUrl, U, "caller's data is not mutated");
  assert.equal(onDisk('three-days-of-rain-2026').ibdbUrl, null);
});

test('backfill-cast sync: the real tombstone (2006 page in the 2026 cast file) is not copied; a free url is', () => {
  const shows = rain();
  shows.push({ id: 'other-2026', title: 'Other', ibdbUrl: null });
  const cast = {
    'three-days-of-rain-2026': { showId: 'three-days-of-rain-2026', ibdbUrl: U, openingNightCast: [] },
    'other-2026': { showId: 'other-2026', ibdbUrl: 'https://www.ibdb.com/broadway-production/other-1', openingNightCast: [{ name: 'A' }] },
  };
  const r = syncIbdbUrlsFromCastFiles(shows, (id) => cast[id] || null);
  assert.deepEqual(r.synced, ['other-2026']);
  assert.deepEqual(r.skipped, [{ id: 'three-days-of-rain-2026', ibdbUrl: U, holder: 'three-days-of-rain-2006' }]);
  assert.equal(shows[1].ibdbUrl, null);
  assert.match(shows[2].ibdbUrl, /other-1$/);
});

test('backfill-cast.js routes its sync through syncIbdbUrlsFromCastFiles and guards the tombstone stamp', () => {
  const src = fs.readFileSync(new URL('../backfill-cast.js', import.meta.url), 'utf8');
  assert.match(src, /syncIbdbUrlsFromCastFiles\(showsData\.shows/);
  assert.doesNotMatch(src, /show\.ibdbUrl = castData\.ibdbUrl/, 'no unguarded inline copy left');
  assert.match(src, /u !== show\.ibdbUrl && ibdbUrlHeldElsewhere\(allShows, show\.id, u\)/);
});

test('a restored url taken by another row in the same save falls back to null (no new collision)', () => {
  const V = 'https://www.ibdb.com/broadway-production/v';
  const before = [{ id: 'a', ibdbUrl: U }, { id: 'b', ibdbUrl: V }, { id: 'c', ibdbUrl: null }];
  const shows = [{ id: 'a', ibdbUrl: V }, { id: 'b', ibdbUrl: V }, { id: 'c', ibdbUrl: U }];
  const held = holdNewlySharedIbdbUrls(shows, () => before, { env: {} });
  assert.deepEqual(held.map((h) => [h.id, h.heldBy, h.kept]), [['a', 'b', null]]);
  const urls = shows.map((s) => s.ibdbUrl).filter(Boolean);
  assert.equal(new Set(urls).size, urls.length, 'no url shared after the hold');
  assert.equal(shows[2].ibdbUrl, U);
});

test("backfill-cast sync never overwrites a show's own link with an older cast file's (BRO-10182)", () => {
  const V = 'https://www.ibdb.com/broadway-production/v';
  const shows = [{ id: 'a', ibdbUrl: V }, { id: 'b', ibdbUrl: null }];
  const cast = { a: { ibdbUrl: U }, b: { ibdbUrl: U } };
  const r = syncIbdbUrlsFromCastFiles(shows, (id) => cast[id]);
  assert.deepEqual(r.synced, ['b']);
  assert.deepEqual(shows.map((s) => s.ibdbUrl), [V, U]);
});

test('backfill-cast sync honours the kill switch', () => {
  process.env.SHOWS_IBDB_SHARE_GUARD_DISABLED = 'true';
  const shows = rain();
  const r = syncIbdbUrlsFromCastFiles(shows, (id) => (id === 'three-days-of-rain-2026' ? { ibdbUrl: U } : null));
  assert.deepEqual(r.synced, ['three-days-of-rain-2026']);
});
