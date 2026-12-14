/**
 * Tests for scripts/lib/duplicate-images.js (BRO-4393)
 * Run: node --test scripts/lib/duplicate-images.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const {
  DUPLICATE_IMAGE_ALLOWLIST, titleKey, findDuplicateImageGroups, hashShowImageFiles, auditDuplicateImages,
  findLookalikeImageGroups, signatureShowImageFiles, LOOKALIKE_MIN_SIMILARITY,
  makeRelated, crossProductionPairs, productionYear,
} = require('./duplicate-images.js');
const imagePhash = require('./image-phash.js');

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const f = (showId, hash, key = 'thumbnail') => ({ showId, key, path: `/images/shows/${showId}/${key}.jpg`, hash });

test('flags byte-identical art on unrelated shows (the Illinoise / Hell\'s Kitchen case)', () => {
  const shows = [{ id: 'illinoise-2024', title: 'Illinoise' }, { id: 'hells-kitchen-2024', title: "Hell's Kitchen" }];
  const groups = findDuplicateImageGroups([f('illinoise-2024', 'h1'), f('hells-kitchen-2024', 'h1'), f('illinoise-2024', 'h2', 'poster')], shows, { allowlist: [], sharedAllowlist: {} });
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].ids, ['hells-kitchen-2024', 'illinoise-2024']);
  assert.equal(groups[0].hash, 'h1');
  assert.equal(groups[0].files.length, 2);
});

test('same title ignoring accents, case, punctuation and "(YYYY)" is one show', () => {
  assert.equal(titleKey('Les Misérables'), titleKey('Les Miserables'));
  assert.equal(titleKey('Cabaret (2024)'), titleKey('cabaret'));
  const shows = [{ id: 'les-miserables-2014', title: 'Les Misérables' }, { id: 'les-miserables-1987', title: 'Les Miserables' }];
  assert.deepEqual(findDuplicateImageGroups([f('les-miserables-2014', 'h'), f('les-miserables-1987', 'h')], shows, { allowlist: [], sharedAllowlist: {} }), []);
});

test('lineage links, priorRuns ids and allowlists make shows related; unrelated third show still flagged', () => {
  const shows = [
    { id: 'a-2026', title: 'A' },
    { id: 'a-tour', title: 'A: The Tour', tourOf: 'a-2026' },
    { id: 'b-2026', title: 'B One Part', priorRuns: [{ id: 'b-2016' }] },
    { id: 'b-2016', title: 'B Both Parts' },
    { id: 'c', title: 'C' },
    { id: 'd', title: 'D' },
    { id: 'z', title: 'Z' },
  ];
  const opts = { allowlist: [{ ids: ['c', 'd'], reason: 'test' }], sharedAllowlist: {} };
  assert.deepEqual(findDuplicateImageGroups([f('a-2026', 'h'), f('a-tour', 'h')], shows, opts), []);
  assert.deepEqual(findDuplicateImageGroups([f('b-2026', 'h'), f('b-2016', 'h')], shows, opts), []);
  assert.deepEqual(findDuplicateImageGroups([f('c', 'h'), f('d', 'h')], shows, opts), []);
  const g = findDuplicateImageGroups([f('c', 'h'), f('d', 'h'), f('z', 'h')], shows, opts);
  assert.deepEqual(g.map((x) => x.ids), [['c', 'd', 'z']]);
});

test('ALLOWED_SHARED_IMAGES pairs count in either direction', () => {
  const shows = [{ id: 'x', title: 'X' }, { id: 'y', title: 'Y' }];
  assert.deepEqual(findDuplicateImageGroups([f('x', 'h'), f('y', 'h')], shows, { allowlist: [], sharedAllowlist: { y: { owner: 'x' } } }), []);
});

test('hashShowImageFiles hashes only same-size candidates and reports missing files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dup-img-'));
  try {
    for (const id of ['p', 'q', 'r']) fs.mkdirSync(path.join(dir, 'images', 'shows', id), { recursive: true });
    fs.writeFileSync(path.join(dir, 'images/shows/p/thumbnail.jpg'), 'same-bytes');
    fs.writeFileSync(path.join(dir, 'images/shows/q/thumbnail.jpg'), 'same-bytes');
    fs.writeFileSync(path.join(dir, 'images/shows/r/thumbnail.jpg'), 'a much longer unique file');
    const shows = ['p', 'q', 'r'].map((id) => ({ id, title: id.toUpperCase(), images: { thumbnail: `/images/shows/${id}/thumbnail.jpg`, poster: `/images/shows/${id}/poster.jpg`, hero: 'https://cdn.example/x.jpg', _tmp: `/images/shows/p/thumbnail.jpg` } }));
    const { files, missing } = hashShowImageFiles(shows, dir);
    assert.deepEqual(files.map((x) => x.showId).sort(), ['p', 'q']);
    assert.equal(missing.length, 3);
    const { groups } = auditDuplicateImages(shows, dir, { allowlist: [], sharedAllowlist: {} });
    assert.deepEqual(groups.map((g) => g.ids), [['p', 'q']]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('every allowlist entry names 2+ ids and a reason', () => {
  for (const e of DUPLICATE_IMAGE_ALLOWLIST) {
    assert.ok(Array.isArray(e.ids) && e.ids.length >= 2, JSON.stringify(e));
    assert.ok(typeof e.reason === 'string' && e.reason.length > 20, JSON.stringify(e));
  }
});


// ---- lookalike (perceptual) groups, BRO-6995 ----
function art(seed, w = 64, h = 96) {
  let st = seed >>> 0;
  const rnd = () => { st = (Math.imul(st, 1664525) + 1013904223) >>> 0; return st / 4294967296; };
  const blobs = Array.from({ length: 8 }, () => ({ x: rnd() * w, y: rnd() * h, r: 8 + rnd() * 18, v: 70 + rnd() * 185 }));
  const data = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = 20;
    for (const b of blobs) { const d = Math.hypot(x - b.x, y - b.y); if (d < b.r) v = Math.max(v, b.v * (1 - d / b.r / 1.6)); }
    data[y * w + x] = Math.round(v);
  }
  return imagePhash.signatureFromGray({ data, width: w, height: h });
}
const e = (showId, sig, key = 'poster') => ({ showId, key, path: `/images/shows/${showId}/${key}.jpg`, sig });

test('lookalike: the same picture under two unrelated shows is flagged once per show pair', () => {
  const shows = [{ id: 'rope-2026', title: 'Rope' }, { id: 'lost-boys-2026', title: 'The Lost Boys' }];
  const sig = art(3);
  const groups = findLookalikeImageGroups(
    [e('rope-2026', sig), e('rope-2026', sig, 'thumbnail'), e('lost-boys-2026', sig)], shows, { allowlist: [], sharedAllowlist: {} });
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].ids, ['lost-boys-2026', 'rope-2026']);
  assert.ok(groups[0].similarity >= LOOKALIKE_MIN_SIMILARITY);
});

test('lookalike: different pictures, related shows, and unusable signatures are not flagged', () => {
  const shows = [
    { id: 'a-2026', title: 'A' }, { id: 'b-2026', title: 'B' },
    { id: 'c-2026', title: 'C' }, { id: 'c-tour', title: 'C: The Tour', tourOf: 'c-2026' },
  ];
  const opts = { allowlist: [], sharedAllowlist: {} };
  assert.deepEqual(findLookalikeImageGroups([e('a-2026', art(3)), e('b-2026', art(77))], shows, opts), []);
  assert.deepEqual(findLookalikeImageGroups([e('c-2026', art(3)), e('c-tour', art(3))], shows, opts), []);
  assert.deepEqual(findLookalikeImageGroups([e('a-2026', null), e('b-2026', null)], shows, opts), []);
  assert.deepEqual(findLookalikeImageGroups([e('a-2026', art(3)), e('a-2026', art(3), 'thumbnail')], shows, opts), []);
  assert.deepEqual(findLookalikeImageGroups(null, shows, opts), []);
});

test('lookalike: minSimilarity is respected', () => {
  const shows = [{ id: 'a-2026', title: 'A' }, { id: 'b-2026', title: 'B' }];
  const opts = { allowlist: [], sharedAllowlist: {}, minSimilarity: 1.01 };
  assert.deepEqual(findLookalikeImageGroups([e('a-2026', art(3)), e('b-2026', art(3))], shows, opts), []);
});

test('signatureShowImageFiles signatures real files once, skips non-/images/ paths, reports missing', async () => {
  const sharp = require('sharp');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lookalike-'));
  try {
    fs.mkdirSync(path.join(dir, 'images/shows/x'), { recursive: true });
    const raw = Buffer.alloc(64 * 64);
    for (let i = 0; i < raw.length; i++) raw[i] = (i % 64) * 3 + Math.floor(i / 64) % 7;
    await sharp(raw, { raw: { width: 64, height: 64, channels: 1 } }).jpeg().toFile(path.join(dir, 'images/shows/x/poster.jpg'));
    const shows = [{ id: 'x', images: { poster: '/images/shows/x/poster.jpg', thumbnail: '/images/shows/x/gone.jpg', hero: 'https://example.com/h.jpg' } }];
    const { entries, missing } = await signatureShowImageFiles(shows, dir);
    assert.equal(entries.length, 1);
    assert.ok(entries[0].sig && entries[0].sig.sq);
    assert.deepEqual(missing.map((m) => m.key), ['thumbnail']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// BRO-7390: write-time guard. The live-data test kept going red because the fetcher only audited after the write.
test('findContentOwner refuses bytes an unrelated show already serves, allows related/same-title/different bytes', () => {
  const { findContentOwner } = require('./duplicate-images.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7390-'));
  const put = (id, bytes) => {
    fs.mkdirSync(path.join(dir, 'images', 'shows', id), { recursive: true });
    fs.writeFileSync(path.join(dir, 'images', 'shows', id, 'poster.webp'), bytes);
    return `/images/shows/${id}/poster.webp`;
  };
  const venuePhoto = Buffer.from('venue-building-photo-bytes');
  const shows = [
    { id: 'hangman-regional-2026', title: 'Hangman', images: { poster: put('hangman-regional-2026', venuePhoto) } },
    { id: 'other-show-2026', title: 'Other Show', images: { poster: put('other-show-2026', Buffer.from('different-art')) } },
    { id: 'hangman-2025', title: 'Hangman (2025)', images: {} },
    { id: 'dolls-house-2026', title: "A Doll's House", images: {} },
  ];
  const opts = { allowlist: [], sharedAllowlist: {} };
  assert.equal(findContentOwner('dolls-house-2026', venuePhoto, shows, dir, opts), 'hangman-regional-2026');
  assert.equal(findContentOwner('hangman-2025', venuePhoto, shows, dir, opts), null, 'same title within 3 years is one show');
  assert.equal(findContentOwner('dolls-house-2026', Buffer.from('fresh-art'), shows, dir, opts), null);
  assert.equal(findContentOwner('hangman-regional-2026', venuePhoto, shows, dir, opts), null, 'own file is not a conflict');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- BRO-7390: the class guard. The live-data duplicate-art test went red four times
// (BRO-6892/7020/7070, BRO-8635) because the byte check lived only in the writer that
// had last failed. Every writer of show art now refuses through sharedArtRefusal.

test('sharedArtRefusal: refuses an unrelated show\'s bytes (buffer or staged path), allows related and fresh art', () => {
  const { sharedArtRefusal } = require('./duplicate-images.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-7390-'));
  try {
    const banner = Buffer.from('SDMT site-wide banner bytes');
    fs.mkdirSync(path.join(dir, 'images', 'shows', 'a-christmas-story-regional-2026'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'images', 'shows', 'a-christmas-story-regional-2026', 'poster.webp'), banner);
    const shows = [
      { id: 'a-christmas-story-regional-2026', title: 'A Christmas Story', images: { poster: '/images/shows/a-christmas-story-regional-2026/poster.webp' } },
      { id: 'jesus-christ-superstar-regional-2027', title: 'Jesus Christ Superstar' },
      { id: 'a-christmas-story-2025', title: 'A Christmas Story' },
    ];
    const opts = { shows, publicDir: dir, allowlist: [], sharedAllowlist: {} };
    assert.match(sharedArtRefusal('jesus-christ-superstar-regional-2027', banner, opts), /a-christmas-story-regional-2026/);
    const staged = path.join(dir, 'staged.incoming');
    fs.writeFileSync(staged, banner);
    assert.match(sharedArtRefusal('jesus-christ-superstar-regional-2027', [Buffer.from('fresh'), staged], opts), /byte-identical/);
    assert.equal(sharedArtRefusal('a-christmas-story-2025', banner, opts), null, 'same title within 3 years is one show');
    assert.equal(sharedArtRefusal('jesus-christ-superstar-regional-2027', Buffer.from('fresh art'), opts), null);
    assert.equal(sharedArtRefusal('jesus-christ-superstar-regional-2027', path.join(dir, 'missing.webp'), opts), null);
    // A staged row not in the list yet still counts as the same show when its title matches.
    assert.equal(sharedArtRefusal('a-christmas-story-chicago-2027', banner, { ...opts, candidate: { id: 'a-christmas-story-chicago-2027', title: 'A Christmas Story' } }), null);
    assert.match(sharedArtRefusal('a-christmas-story-chicago-2027', banner, opts), /a-christmas-story-regional-2026/, 'without the row, relatedness is unknown');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('writeRegionalFormats writes nothing when the rendered art is an unrelated show\'s (venue photo case)', async () => {
  const sharp = require('sharp');
  const { writeRegionalFormats } = require('./regional-key-art.js');
  const pub = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-7390-'));
  try {
    const venuePhoto = await sharp({ create: { width: 900, height: 600, channels: 3, background: '#556677' } }).png().toBuffer();
    const shows = [
      { id: 'hangman-regional-2026', title: 'Hangman', images: { poster: '/images/shows/hangman-regional-2026/poster.webp', thumbnail: '/images/shows/hangman-regional-2026/thumbnail.webp', hero: '/images/shows/hangman-regional-2026/hero.webp' } },
      { id: 'a-dolls-house-part-2-regional-2026', title: "A Doll's House, Part 2" },
    ];
    const opts = { shows, publicDir: pub, allowlist: [], sharedAllowlist: {} };
    const first = path.join(pub, 'images', 'shows', 'hangman-regional-2026');
    assert.equal(await writeRegionalFormats(sharp, venuePhoto, first, undefined, undefined, opts), null);
    const second = path.join(pub, 'images', 'shows', 'a-dolls-house-part-2-regional-2026');
    assert.match(await writeRegionalFormats(sharp, venuePhoto, second, undefined, undefined, opts), /hangman-regional-2026/);
    assert.equal(fs.existsSync(second), false, 'refused art leaves no files behind');
    const third = path.join(pub, 'images', 'shows', 'a-dolls-house-part-2-regional-2026');
    assert.match(await writeRegionalFormats(sharp, venuePhoto, third, undefined, undefined, { ...opts, dryRun: true }), /hangman/, '--dry-run reports the refusal');
    const fresh = await sharp({ create: { width: 900, height: 600, channels: 3, background: '#aa2211' } }).png().toBuffer();
    assert.equal(await writeRegionalFormats(sharp, fresh, third, undefined, undefined, { ...opts, dryRun: true }), null);
    assert.equal(fs.existsSync(third), false, '--dry-run writes nothing');
  } finally { fs.rmSync(pub, { recursive: true, force: true }); }
});

test('coverage: every script that writes into public/images/shows refuses shared art or says why it need not', () => {
  // A new art writer without the check is how this class came back each time. Writers that
  // re-encode a show's own bytes, delete, archive, or write JSON carry a marker with a reason.
  const ART_DIR = /images\/shows|['"]images['"]\s*,\s*['"]shows['"]/;
  const WRITES = /writeFileSync\(|\.toFile\(|copyFileSync\(|cpSync\(|renameSync\(|\brename\(|createWriteStream\(|writeFile\(/;
  const GUARDED = /sharedArtRefusal\(|findContentOwner\(|writeRegionalFormats\(|shared-art-guard-ok: \S/;
  const walk = (d, out = []) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, out);
      else if (/\.(c?js|mjs|ts)$/.test(e.name) && !/\.(test|spec)\./.test(e.name)) out.push(p);
    }
    return out;
  };
  const writers = walk(path.join(ROOT, 'scripts')).filter((p) => { const s = fs.readFileSync(p, 'utf8'); return ART_DIR.test(s) && WRITES.test(s); });
  assert.ok(writers.length >= 10, `scan found only ${writers.length} art-dir writers; the patterns no longer match the code`);
  const unguarded = writers.filter((p) => !GUARDED.test(fs.readFileSync(p, 'utf8'))).map((p) => path.relative(ROOT, p));
  assert.deepEqual(unguarded, [], 'call sharedArtRefusal() (scripts/lib/duplicate-images.js) before writing show art, or add `// shared-art-guard-ok: <reason>` if the file never writes new art');
});

// BRO-9300: A View from the Bridge (La MaMa 2026) carried the 2015 Young Vic
// poster. The same-title rule related the two shows, so no audit saw it.
test('titleRelated:false stops same-title shows being related; default unchanged', () => {
  const shows = [
    { id: 'avftb-off-broadway-2026', title: 'A View from the Bridge', openingDate: '2026-12-13' },
    { id: 'avftb-west-end-2015', title: 'A View From the Bridge', openingDate: '2015-02-16' },
  ];
  const opts = { allowlist: [], sharedAllowlist: {} };
  assert.equal(makeRelated(shows, opts)(shows[0].id, shows[1].id), true);
  assert.equal(makeRelated(shows, { ...opts, titleRelated: false })(shows[0].id, shows[1].id), false);
  const entries = [e(shows[0].id, art(3)), e(shows[1].id, art(3))];
  assert.deepEqual(findLookalikeImageGroups(entries, shows, opts), []);
  assert.equal(findLookalikeImageGroups(entries, shows, { ...opts, titleRelated: false }).length, 1);
});

test('crossProductionPairs: same title 3+ years apart flagged, transfer, other titles and unknown years handled', () => {
  const shows = [
    { id: 'avftb-2026', title: 'A View from the Bridge', openingDate: '2026-12-13' },
    { id: 'avftb-west-end-2015', title: 'A View from the Bridge', openingDate: '2015-02-16' },
    { id: 'avftb-2015', title: 'A View from the Bridge', previewsStartDate: '2015-10-21' },
    { id: 'avftb-regional', title: 'A View from the Bridge' },
    { id: 'rope-2026', title: 'Rope', openingDate: '2026-01-01' },
    { id: 'lost-boys-2026', title: 'The Lost Boys', openingDate: '2026-04-01' },
  ];
  const row = (a, b) => ({ ids: [a, b], similarity: 0.99, files: [] });
  const { flagged, unknownYear } = crossProductionPairs([
    row('avftb-2026', 'avftb-west-end-2015'), // 11 years: wrong revival art
    row('avftb-2015', 'avftb-west-end-2015'), // same year: a transfer
    row('avftb-2026', 'avftb-regional'), // no year known
    row('lost-boys-2026', 'rope-2026'), // different titles: not this audit's class
  ], shows);
  assert.deepEqual(flagged.map((r) => r.ids), [['avftb-2026', 'avftb-west-end-2015']]);
  assert.deepEqual(flagged[0].years, [2026, 2015]);
  assert.deepEqual(unknownYear.map((r) => r.ids), [['avftb-2026', 'avftb-regional']]);
  assert.equal(crossProductionPairs([row('avftb-2026', 'avftb-west-end-2015')], shows, { minYearGap: 20 }).flagged.length, 0);
});

test('productionYear: openingDate, then previews, then id suffix', () => {
  assert.equal(productionYear({ id: 'x-1999', openingDate: '2001-03-01', previewsStartDate: '2000-01-01' }), 2001);
  assert.equal(productionYear({ id: 'x-1999', previewsStartDate: '2000-01-01' }), 2000);
  assert.equal(productionYear({ id: 'x-1999' }), 1999);
  assert.equal(productionYear({ id: 'x-tour' }), null);
});

// ---- BRO-9304: a revival must not take an older production's poster. findContentOwner used
// the same-title rule alone, so byte-identical art from a same-title production 3+ years
// earlier was never refused at fetch time (29 such pairs reached the site).
test('findContentOwner refuses same-title art from a production 3+ years apart, allows closer years, links and unknown years', () => {
  const { findContentOwner, sharedArtRefusal } = require('./duplicate-images.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-9304-'));
  try {
    const art = Buffer.from('2015 young vic poster bytes');
    const put = (id) => {
      fs.mkdirSync(path.join(dir, 'images', 'shows', id), { recursive: true });
      fs.writeFileSync(path.join(dir, 'images', 'shows', id, 'poster.jpg'), art);
      return `/images/shows/${id}/poster.jpg`;
    };
    const shows = [
      { id: 'bridge-2015', title: 'A View from the Bridge', openingDate: '2015-02-12', images: { poster: put('bridge-2015') } },
      { id: 'bridge-2026', title: 'A View from the Bridge', openingDate: '2026-03-01', images: {} },
      { id: 'bridge-2016', title: 'A View from the Bridge', openingDate: '2016-02-24', images: {} },
      { id: 'bridge-linked-2026', title: 'A View from the Bridge', openingDate: '2026-09-01', priorRuns: [{ id: 'bridge-2015' }], images: {} },
      { id: 'bridge-undated', title: 'A View from the Bridge', images: {} },
    ];
    const opts = { allowlist: [], sharedAllowlist: {} };
    assert.equal(findContentOwner('bridge-2026', art, shows, dir, opts), 'bridge-2015', '2015 vs 2026 refused');
    assert.match(sharedArtRefusal('bridge-2026', art, { shows, publicDir: dir, ...opts }), /bridge-2015/);
    assert.equal(findContentOwner('bridge-2016', art, shows, dir, opts), null, 'a one-year transfer is one production');
    assert.equal(findContentOwner('bridge-linked-2026', art, shows, dir, opts), null, 'priorRuns link relates them');
    assert.equal(findContentOwner('bridge-undated', art, shows, dir, opts), null, 'unknown year stays related');
    assert.equal(findContentOwner('bridge-2026', art, shows, dir, { ...opts, allowlist: [{ ids: ['bridge-2015', 'bridge-2026'], reason: 'test' }] }), null, 'allowlist relates them');
    assert.equal(findContentOwner('bridge-2026', art, shows, dir, { ...opts, minTitleYearGap: null }), null, 'null disables the gap rule');
    assert.equal(findContentOwner('bridge-2026', art, shows, dir, { ...opts, minTitleYearGap: 0 }), null, '0 disables the gap rule');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('makeRelated keeps the same-title rule for the audits (no minTitleYearGap)', () => {
  const shows = [
    { id: 'x-2015', title: 'X', openingDate: '2015-01-01' },
    { id: 'x-2026', title: 'X', openingDate: '2026-01-01' },
  ];
  assert.equal(makeRelated(shows, { allowlist: [], sharedAllowlist: {} })('x-2015', 'x-2026'), true);
  assert.equal(makeRelated(shows, { allowlist: [], sharedAllowlist: {}, minTitleYearGap: 3 })('x-2015', 'x-2026'), false);
});
