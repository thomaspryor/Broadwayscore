// BRO-10351: no image fetcher may save TodayTix's generated purple title card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const SCRIPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const BASE = 'https://images.ctfassets.net/6pezt69ih962/a/b';
const CARD = `${BASE}/46741_poster_480x720.png`;
const HERO_CARD = `${BASE}/46741_hero_1440x580.png`;
const REAL = `${BASE}/Show-poster-480x720.jpg`;
const bare = (u) => u.replace(/^https:/, '');

test('protocol-relative API URLs are recognised as the card', () => {
  const { isTodayTixPlaceholder } = require('../lib/image-source-match');
  assert.equal(isTodayTixPlaceholder(bare(CARD)), true);
  assert.equal(isTodayTixPlaceholder(bare(REAL)), false);
});

test('fetch-all-image-formats skips the card in page HTML', () => {
  const { extractAllImageFormats } = require('../fetch-all-image-formats');
  const images = extractAllImageFormats(`<img src="${REAL}"><img src="${CARD}"><img src="${HERO_CARD}">`);
  assert.deepEqual(images, { square: null, portrait: REAL, landscape: null });
});

test('enrich-west-end-shows falls through to real art, or takes nothing', () => {
  const { pickImageUrls } = require('../enrich-west-end-shows');
  const file = (url) => ({ file: { url } });
  const picked = pickImageUrls({
    images: { productMedia: { posterImage: file(bare(CARD)), appHeroImage: file(HERO_CARD) }, posterImage: file(REAL) },
  });
  assert.deepEqual(picked, { posterUrl: REAL, heroUrl: undefined, thumbUrl: undefined });
});

test('fetch-images skips the card in page HTML and API data', () => {
  const { extractImageFromHtml, formatImageUrls } = require('../fetch-images');
  assert.equal(extractImageFromHtml(`<img src="${CARD}"><img src="${REAL}">`), REAL);
  assert.equal(formatImageUrls({ poster: CARD, hero: HERO_CARD }), null);
});

// Class guard: a script that reads TodayTix art and writes show images must
// filter placeholders, itself or through a helper that does.
test('every script that takes TodayTix art filters the card', () => {
  const readsTodayTix = /ctfassets|api\.todaytix\.com|todaytix\.com\/|\btodaytix['"`]?\s*(show poster)?/i;
  const writesImages = /images\??\.(poster|hero|thumbnail)\s*=[^=]|\.images\s*=[^=]|\bimages\s*=\s*\{|images:\s*imageResult/;
  const filters = /isTodayTixPlaceholder|isRejectedImage|dropPlaceholderSlots|refusedSourceReason|fetchTodayTixApiImages|tourImageProblems|isPlaceholderUrl/;
  // Read TodayTix only as a word, or only clear images.
  const exempt = new Set([
    'apply-image-cleanup.js', // nulls images
    'cleanup-bad-images.js', // removes wrong TodayTix files
    'fetch-images-fallback.js', // fetches Broadway Direct and Playbill only
    'fix-contaminated-images.js', // re-points rows at files already on disk
  ]);
  const missing = fs.readdirSync(SCRIPTS)
    .filter((f) => f.endsWith('.js') && !exempt.has(f))
    .filter((f) => {
      const src = fs.readFileSync(path.join(SCRIPTS, f), 'utf8');
      return readsTodayTix.test(src) && writesImages.test(src) && !filters.test(src);
    });
  assert.deepEqual(missing, []);
});
