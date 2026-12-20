// LIVE-DATA-LANE: reads the real data/shows.json and the committed feed; runs in check-corpus-drift.yml, not the blocking batch.
// BRO-9624 class guard: every data/shows.json production must be findable in the
// app picker (mobile-shows.json or diary-search.json, by id or title+venue).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const { titleVenueKey } = require('./catalogue-search-gap.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');

// Productions allowed to be unsearchable. Add only with a reason.
const ALLOWLIST = {
  // id: 'reason',
};

const showsPath = path.join(root, 'data/shows.json');
const feedPath = path.join(root, 'public/data/mobile-shows.json');

test('generated diary-search covers every catalogue show missing from the feed',
  { skip: !fs.existsSync(showsPath) || !fs.existsSync(feedPath) }, () => {
    const out = makeTmpDir(after, 'diary-gap-');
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
