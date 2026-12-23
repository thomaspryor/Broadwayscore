// Small video-review covers (BRO-9800).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('tsx/cjs');
const sharp = require('sharp');
const { coverNameFor, encodeCover, syncVideoCovers, SLOT } = require('./video-cover-variants.js');
const { videoCoverUrl } = require('../../src/lib/video-cover-url.ts');
const { versionedImagePath } = require('./versioned-image-path.js');

const jpeg = (width, height, background) => sharp({ create: { width, height, channels: 3, background } }).jpeg().toBuffer();

test('covers fill a 3x slot without cropping anything the slot shows', async () => {
  const size = async (w, h) => { const m = await sharp(await encodeCover(await jpeg(w, h, '#a33'))).metadata(); return [m.width, m.height]; };
  assert.deepEqual(await size(1280, 720), [SLOT.width, SLOT.height]); // sides only
  assert.deepEqual(await size(540, 960), [384, 683]); // full height kept: the page picks top or center
  assert.deepEqual(await size(320, 180), [120, 180]); // never enlarged
});

test('a replaced video never keeps the old cover', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'covers-'));
  try {
    const noisy = (seed) => sharp(Buffer.from(Array.from({ length: 540 * 960 * 3 }, (_, i) => (i * seed) % 251)), { raw: { width: 540, height: 960, channels: 3 } }).jpeg().toBuffer();
    fs.writeFileSync(path.join(dir, 'a-show.jpg'), await noisy(7));
    assert.equal((await syncVideoCovers(dir)).written, 1);
    const [first] = fs.readdirSync(path.join(dir, 'sm'));
    assert.deepEqual(await syncVideoCovers(dir), { skipped: 1 });
    fs.writeFileSync(path.join(dir, 'a-show.jpg'), await noisy(11));
    assert.deepEqual(await syncVideoCovers(dir), { written: 1, pruned: 1 });
    const after = fs.readdirSync(path.join(dir, 'sm'));
    assert.equal(after.length, 1);
    assert.notEqual(after[0], first);
    fs.rmSync(path.join(dir, 'a-show.jpg'));
    assert.deepEqual(await syncVideoCovers(dir), { pruned: 1 });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the page asks for exactly the file the script writes, and falls back when there is none', async () => {
  const pub = fs.mkdtempSync(path.join(os.tmpdir(), 'covers-pub-'));
  try {
    const buf = await jpeg(540, 960, '#3a3');
    fs.mkdirSync(path.join(pub, 'images/video-reviews'), { recursive: true });
    fs.writeFileSync(path.join(pub, 'images/video-reviews/a-show.jpg'), buf);
    const version = (p) => versionedImagePath(p, pub);
    const src = '/images/video-reviews/a-show.jpg';
    assert.equal(videoCoverUrl(src, version, () => true), `/images/video-reviews/sm/${coverNameFor('a-show.jpg', buf)}`);
    assert.equal(videoCoverUrl(src, version, () => false), undefined);
    assert.equal(videoCoverUrl(null, version, () => true), undefined);
  } finally { fs.rmSync(pub, { recursive: true, force: true }); }
});
