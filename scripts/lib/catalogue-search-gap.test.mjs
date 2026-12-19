// BRO-9624 class guard: every data/shows.json production must be findable in the
// app picker, i.e. in mobile-shows.json or diary-search.json. Fails with the
// generator change reverted (the 1,263-show gap comes back).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const { catalogueGapShows, titleVenueKey, toSearchEntry, toLookupEntry } = require('./catalogue-search-gap.js');

// Productions allowed to be unsearchable. Add only with a reason.
const ALLOWLIST = {
  // id: 'reason',
};

test('catalogueGapShows keeps only shows missing from feed and diary', () => {
  const shows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'w', title: 'Waitress', venue: 'Ethel Barrymore Theatre' }];
  const diary = [{ id: 'b' }, { id: 'mz1', title: 'Waitress', venue: 'Ethel Barrymore Theatre' }];
  assert.deepEqual(catalogueGapShows(shows, ['a'], diary).map(s => s.id), ['c']);
});

test('rows carry the fields the picker and diary page read', () => {
  const show = { id: 'x-2025', title: 'X', slug: 'x-2025', venue: 'Palace Theatre', status: 'closed',
    category: 'west-end', openingDate: '2025-01-02', images: { poster: '/images/shows/x-2025/poster.webp' } };
  assert.deepEqual(toSearchEntry(show), { id: 'x-2025', title: 'X', slug: 'x-2025', status: 'closed', dy: true,
    venue: 'Palace Theatre', od: '2025-01-02', category: 'west-end' });
  const l = toLookupEntry(show);
  assert.equal(l.t, 'X'); assert.equal(l.dy, 1);
  assert.equal(l.p, 'https://broadwayscorecard.com/images/shows/x-2025/poster.webp');
});

const showsPath = path.join(root, 'data/shows.json');
const feedPath = path.join(root, 'public/data/mobile-shows.json');

test('generated diary-search covers every catalogue show missing from the feed',
  { skip: !fs.existsSync(showsPath) || !fs.existsSync(feedPath) }, () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'diary-gap-'));
    const r = spawnSync('node', [path.join(root, 'scripts/generate-diary-data.js')],
      { env: { ...process.env, DIARY_OUTPUT_DIR: out }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const rows = JSON.parse(fs.readFileSync(path.join(out, 'diary-search.json'), 'utf8'));
    const search = new Set(rows.map(e => e.id));
    const keys = new Set(rows.map(titleVenueKey));
    const lookup = new Set(JSON.parse(fs.readFileSync(path.join(out, 'diary-lookup.json'), 'utf8')).map(e => e.id));
    const feed = new Set(JSON.parse(fs.readFileSync(feedPath, 'utf8')).shows.map(s => s.id));
    const missing = JSON.parse(fs.readFileSync(showsPath, 'utf8')).shows
      .filter(s => !feed.has(s.id) && !search.has(s.id) && !keys.has(titleVenueKey(s)) && !(s.id in ALLOWLIST)).map(s => s.id);
    assert.deepEqual(missing.slice(0, 10), [], `${missing.length} productions are in neither mobile-shows.json nor diary-search.json`);
    const lookupMissing = [...search].filter(id => !lookup.has(id));
    assert.equal(lookupMissing.length, 0, 'diary-lookup lacks rows for diary-search ids');
  });
