// Server-rendered poster rows must keep offering the small variant (BRO-9800):
// when the lookup misses, nothing breaks, phones just download every full poster.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('tsx/cjs');

// The manifest is read from <cwd>/data when the module loads, so give it a small one.
const home = process.cwd();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srcset-'));
fs.mkdirSync(path.join(dir, 'data'));
fs.writeFileSync(path.join(dir, 'data', 'site-image-versions.json'), JSON.stringify({
  '/images/shows/a/poster.webp': '/images/shows/a/poster.webp?v=11111111',
  '/images/shows/a/sm/poster.webp.webp': '/images/shows/a/sm/poster.webp.webp?v=22222222',
  '/images/shows/b/poster.webp': '/images/shows/b/poster.webp?v=33333333',
}));
process.chdir(dir);
const { getServerImageSrcSet } = require('../../src/lib/show-image-srcset.server.ts');
process.chdir(home);
fs.rmSync(dir, { recursive: true, force: true });

test('a poster with a variant on disk offers it, each file with its own hash', () => {
  const want = '/images/shows/a/sm/poster.webp.webp?v=22222222 336w, /images/shows/a/poster.webp?v=11111111 480w';
  assert.equal(getServerImageSrcSet('/images/shows/a/poster.webp'), want);
  assert.equal(getServerImageSrcSet('/images/shows/a/poster.webp?v=11111111'), want);
});

test('a poster without a variant offers none', () => {
  assert.equal(getServerImageSrcSet('/images/shows/b/poster.webp'), '');
});
