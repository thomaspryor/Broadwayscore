// BRO-8701: writeArt (city-season-sync.js, also used by bww-regional-add-plan.js) refuses art whose rendered bytes an
// unrelated show already serves: a theatre's site-wide banner fetched on two different days reached two shows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const sharp = require('sharp');
const { writeArt } = require('./city-season-sync.js');
const { makeTmpDir } = require('./lib/tmpdir-for-tests.js');

const banner = () => sharp({ create: { width: 900, height: 600, channels: 3, background: { r: 200, g: 30, b: 60 } } }).png().toBuffer();
const other = () => sharp({ create: { width: 900, height: 600, channels: 3, background: { r: 10, g: 120, b: 200 } } }).png().toBuffer();
const show = (id, title) => ({ id, title, venue: 'San Diego Musical Theatre, San Diego, CA', images: { poster: `/images/shows/${id}/poster.webp`, thumbnail: `/images/shows/${id}/thumbnail.webp` } });


test('second unrelated show fetching the same banner gets no art and no files', async (t) => {
  const publicDir = makeTmpDir(t, 'bro8701-');
  const first = await writeArt('a-christmas-story-regional-2026', await banner(), { shows: [], publicDir, log: () => {} });
  assert.ok(first, 'first show gets the art');
  const shows = [show('a-christmas-story-regional-2026', 'A Christmas Story')];
  const why = [];
  const second = await writeArt('jesus-christ-superstar-regional-2027', await banner(), { shows, publicDir, log: (w) => why.push(w) });
  assert.equal(second, null);
  assert.match(why[0], /byte-identical to a-christmas-story-regional-2026/);
  assert.equal(fs.existsSync(path.join(publicDir, 'images/shows/jesus-christ-superstar-regional-2027')), false);
});

test('distinct art for an unrelated show is written', async (t) => {
  const publicDir = makeTmpDir(t, 'bro8701-');
  await writeArt('a-christmas-story-regional-2026', await banner(), { shows: [], publicDir, log: () => {} });
  const shows = [show('a-christmas-story-regional-2026', 'A Christmas Story')];
  const res = await writeArt('jesus-christ-superstar-regional-2027', await other(), { shows, publicDir, log: () => {} });
  assert.deepEqual(res, { poster: '/images/shows/jesus-christ-superstar-regional-2027/poster.webp', thumbnail: '/images/shows/jesus-christ-superstar-regional-2027/thumbnail.webp' });
  assert.ok(fs.statSync(path.join(publicDir, res.poster)).size > 0);
});

test('re-writing the same show its own art is not a refusal', async (t) => {
  const publicDir = makeTmpDir(t, 'bro8701-');
  await writeArt('a-christmas-story-regional-2026', await banner(), { shows: [], publicDir, log: () => {} });
  const shows = [show('a-christmas-story-regional-2026', 'A Christmas Story')];
  assert.ok(await writeArt('a-christmas-story-regional-2026', await banner(), { shows, publicDir, log: () => {} }));
});

test('a same-title production may share art (related, not a banner)', async (t) => {
  const publicDir = makeTmpDir(t, 'bro8701-');
  await writeArt('a-christmas-story-regional-2026', await banner(), { shows: [], publicDir, log: () => {} });
  const shows = [show('a-christmas-story-regional-2026', 'A Christmas Story')];
  const res = await writeArt('a-christmas-story-regional-2027', await banner(), { shows, show: { title: 'A Christmas Story' }, publicDir, log: () => {} });
  assert.ok(res, 'same-title production keeps the art');
});

test('a refusal removes leftover art an earlier run left under the new id', async (t) => {
  const publicDir = makeTmpDir(t, 'bro8701-');
  await writeArt('a-christmas-story-regional-2026', await banner(), { shows: [], publicDir, log: () => {} });
  const stale = path.join(publicDir, 'images/shows/jesus-christ-superstar-regional-2027');
  fs.mkdirSync(path.join(stale, 'sm'), { recursive: true });
  for (const f of ['poster.webp', 'thumbnail.webp', 'sm/poster.webp.webp']) fs.writeFileSync(path.join(stale, f), 'old');
  const shows = [show('a-christmas-story-regional-2026', 'A Christmas Story')];
  assert.equal(await writeArt('jesus-christ-superstar-regional-2027', await banner(), { shows, show: { title: 'Jesus Christ Superstar' }, publicDir, log: () => {} }), null);
  for (const f of ['poster.webp', 'thumbnail.webp', 'sm/poster.webp.webp']) assert.equal(fs.existsSync(path.join(stale, f)), false, f);
});
