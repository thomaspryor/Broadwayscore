// LIVE-DATA-LANE: scans every review file in data/review-texts against data/shows.json, so it runs in
// check-corpus-drift.yml, not the blocking batch. Advisory (BRO-10209, BRO-10536): it lists reviews whose quote
// is from another run of the same title, with or without their own article, and never fails; the write guard stops new ones.
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { REPO_ROOT } from './core-data-present.mjs';
const require = createRequire(import.meta.url);
const { scanStoredQuotes, readReviewDir } = require('./excerpt-other-run');
const { resolveReviewTextsDir } = require('./review-texts-dir');

test('advisory: excerpt-only reviews matched to another production', (t) => {
  const rootDir = resolveReviewTextsDir();
  const showsPath = path.join(REPO_ROOT, 'data', 'shows.json');
  if (!fs.existsSync(rootDir) || !fs.existsSync(showsPath)) { t.skip('private data not present'); return; }
  const shows = require('./shows-json-path').readShowsList(showsPath);
  const cache = new Map();
  const readDir = (dir) => cache.get(dir) || cache.set(dir, readReviewDir(dir)).get(dir);
  const { stubs, quotes } = scanStoredQuotes({ shows, rootDir, readDir });
  t.diagnostic(`${stubs.length} unflagged excerpt-only review(s) quote another run`);
  for (const x of stubs) t.diagnostic(`${x.at} <- ${x.showId}/${x.file}`);
  t.diagnostic(`${quotes.length} quote(s) from another run on reviews that stand on their own (clear the field, the review stays)`);
  for (const x of quotes) t.diagnostic(`${x.at} ${x.field} <- ${x.showId}/${x.file}`);
});
