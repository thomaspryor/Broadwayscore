// BRO-8660: the Cinderella (London Palladium panto, French & Saunders) row shipped English National Ballet's
// "My First Ballet: Cinderella" art (TodayTix 45788 is Sadler's Wells East, not the Palladium). Tracked-file guard:
// the row's recorded art source and files must not be the ENB image. verify-image (venue London Palladium) rejects
// the old file as wrong_production and accepts the new one; this test needs no network or Gemini key.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ID = 'cinderella-west-end-2026';
const dir = path.join(root, 'public', 'images', 'shows', ID);
const md5 = (f) => crypto.createHash('md5').update(fs.readFileSync(f)).digest('hex');
// md5 of the English National Ballet poster.jpg / thumbnail.jpg that shipped before BRO-8660
const WRONG_PRODUCTION_HASHES = new Set(['db223429befd82abaee6221f581a7867', '4dcaafdc6b09c7badf0f3e8568df4fee']);

test('Palladium Cinderella row does not record the English National Ballet art as its source', () => {
  const src = JSON.parse(fs.readFileSync(path.join(root, 'data', 'image-sources.json'), 'utf8'))[ID];
  assert.ok(src, 'row has recorded image sources');
  for (const k of ['poster', 'thumbnail']) {
    assert.ok(src[k], `${k} source recorded`);
    assert.doesNotMatch(src[k], /My_First_Ballet/i, `${k} source is the ENB ballet art`);
    assert.match(src[k], /^https:\/\/ents24\.imgix\.net\/image\/000\/540\/871\//, `${k} source is the Palladium panto key art`);
  }
});

test('Palladium Cinderella poster and thumbnail files are not the English National Ballet art', () => {
  for (const f of ['poster.jpg', 'thumbnail.jpg']) {
    const p = path.join(dir, f);
    assert.ok(fs.existsSync(p), `${f} exists`);
    assert.ok(!WRONG_PRODUCTION_HASHES.has(md5(p)), `${f} is the wrong-production ENB image`);
  }
});

test('the ENB hashes stay in the shared rejected-images list (re-fetch choke point)', () => {
  const rej = JSON.parse(fs.readFileSync(path.join(root, 'data', 'rejected-images.json'), 'utf8')).md5;
  for (const h of WRONG_PRODUCTION_HASHES) assert.ok(rej[h], `${h} missing from data/rejected-images.json`);
});

test('no hero.webp lingers for a row with no hero (it was the ENB hero)', () => {
  assert.ok(!fs.existsSync(path.join(dir, 'hero.webp')));
});
