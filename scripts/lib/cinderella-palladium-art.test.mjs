// LIVE-DATA-LANE: guards the live data files (image-sources, rejected-images, todaytix-ids) for this one row; a bot data commit that restores the ballet art should fail the corpus lane, not block main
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
import { createRequire } from 'node:module';

const { isPathHiddenBySparseCheckout } = createRequire(import.meta.url)('./sparse-checkout-guard.js');

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ID = 'cinderella-west-end-2026';
const dir = path.join(root, 'public', 'images', 'shows', ID);
const md5 = (f) => crypto.createHash('md5').update(fs.readFileSync(f)).digest('hex');
// md5 of the English National Ballet poster.jpg / thumbnail.jpg that shipped before BRO-8660
const WRONG_PRODUCTION_HASHES = new Set(['db223429befd82abaee6221f581a7867', '4dcaafdc6b09c7badf0f3e8568df4fee']);

const OLD_SM_HASHES = new Set(['f458f4377b690ca0723e01f5aa875fb7', '659dcdf60bdd2810b2d29262ad321a57']);

test('Palladium Cinderella row does not record the English National Ballet art as its source', () => {
  const src = JSON.parse(fs.readFileSync(path.join(root, 'data', 'image-sources.json'), 'utf8'))[ID];
  assert.ok(src, 'row has recorded image sources');
  for (const k of ['poster', 'thumbnail']) {
    assert.ok(src[k], `${k} source recorded`);
    assert.doesNotMatch(src[k], /My_First_Ballet/i, `${k} source is the ENB ballet art`);
    assert.match(src[k], /^https:\/\/ents24\.imgix\.net\/image\/000\/540\/871\//, `${k} source is the Palladium panto key art`);
    // BRO-8666: the auto image fetch once wrote Lyric Hammersmith's panto art (TodayTix 46954) here.
    assert.doesNotMatch(src[k], /LYRSep26/, `${k} source is the Lyric Hammersmith panto art`);
  }
});

test('Palladium Cinderella poster and thumbnail files are not the English National Ballet art', (t) => {
  const hidden = [];
  for (const f of ['poster.jpg', 'thumbnail.webp']) {
    const p = path.join(dir, f);
    // BRO-8815: a sparse job checkout omits public/images/shows/; absent-because-sparse proves nothing.
    if (isPathHiddenBySparseCheckout(p)) { hidden.push(f); continue; }
    assert.ok(fs.existsSync(p), `${f} exists`);
    assert.ok(!WRONG_PRODUCTION_HASHES.has(md5(p)), `${f} is the wrong-production ENB image`);
  }
  if (hidden.length) t.skip(`${hidden.join(', ')} outside this sparse checkout (git sparse-checkout disable to check)`);
});

test('the ENB hashes stay in the shared rejected-images list (re-fetch choke point)', () => {
  const rej = JSON.parse(fs.readFileSync(path.join(root, 'data', 'rejected-images.json'), 'utf8')).md5;
  for (const h of WRONG_PRODUCTION_HASHES) assert.ok(rej[h], `${h} missing from data/rejected-images.json`);
});

test('the cached TodayTix mapping does not pin the Sadler\'s Wells East ballet listing 45788', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(root, 'data', 'todaytix-ids.json'), 'utf8'));
  const map = raw.ids || raw.shows || raw;
  const hit = JSON.stringify(map[ID] || null);
  assert.doesNotMatch(hit, /45788/, 'todaytix-ids.json still maps the row to the ballet listing');
  assert.doesNotMatch(hit, /46954/, 'todaytix-ids.json maps the row to the Lyric Hammersmith panto listing 46954');
});

test('the English National Ballet list variants and hero are gone', () => {
  const hero = path.join(dir, 'hero.webp');
  assert.ok(!fs.existsSync(hero) || md5(hero) !== '80df8408b788f1a627957a53a0de19b1', 'the ENB hero is back');
  for (const f of ['poster.jpg.webp', 'thumbnail.jpg.webp']) {
    const p = path.join(dir, 'sm', f);
    if (fs.existsSync(p)) assert.ok(!OLD_SM_HASHES.has(md5(p)), `sm/${f} is the old ENB variant`);
  }
});
