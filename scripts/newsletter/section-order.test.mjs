// Pins owner-chosen section placement in the Broadway edition. Reads the real
// sectionOrder array out of generate.mjs (no copied logic) and checks the
// relative order of slot names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'generate.mjs'), 'utf8');
const start = src.indexOf('const sectionOrder = IS_WE ? [');
const bwStart = src.indexOf('].filter(Boolean) : [', start);
const bwEnd = src.indexOf('].filter(Boolean);', bwStart);
const bwSlots = [...src.slice(bwStart, bwEnd).matchAll(/_slot\('([^']+)'/g)].map(m => m[1]);

test('found the Broadway section order', () => {
  assert.ok(bwSlots.length > 10, `parsed ${bwSlots.length} slots`);
});

test('Newly Scored Tours comes right after Out of Town (owner, 2026-11-02)', () => {
  const oot = bwSlots.indexOf('out-of-town-openings');
  assert.ok(oot >= 0);
  assert.equal(bwSlots[oot + 1], 'new-tour-scores');
  assert.equal(bwSlots.filter(s => s === 'new-tour-scores').length, 1, 'tours renders once');
});

test('London openings stay after the closings block (owner, 2026-07-12)', () => {
  assert.ok(bwSlots.indexOf('london-openings') > bwSlots.indexOf('announced-closings'));
});

// NYC first, then a "Beyond NYC" band (owner, 2026-12-14).
const NYC = ['broadway-openings', 'offbroadway-openings', 'upcoming-openings', 'biggest-movers',
  'closing-this-week', 'rave-pan-of-the-week', 'most-read-pages', 'box-office'];
const BEYOND = ['out-of-town-openings', 'new-tour-scores', 'london-openings', 'opera-openings-beyond'];

test('NYC sections run in the owner order: Coming Up, Movers, Closing, Rave & Pan, Trending, Box Office', () => {
  const idx = NYC.map(n => bwSlots.indexOf(n));
  idx.forEach((i, k) => assert.ok(i >= 0, `${NYC[k]} present`));
  for (let k = 1; k < idx.length; k++) assert.ok(idx[k] > idx[k - 1], `${NYC[k]} after ${NYC[k - 1]}`);
  assert.equal(bwSlots.filter(s => s === 'upcoming-openings').length, 1, 'Coming Up has one home');
});

test('every out-of-town / tour / London / opera section comes after every NYC section', () => {
  const lastNyc = Math.max(...bwSlots.filter(s => !BEYOND.includes(s)).map(s => bwSlots.lastIndexOf(s)));
  for (const b of BEYOND) assert.ok(bwSlots.indexOf(b) > lastNyc, `${b} after the NYC block`);
});

test('NYC opera (the Met) stays in the NYC block; only non-NYC opera goes in the band', () => {
  assert.ok(bwSlots.indexOf('opera-openings') >= 0 && bwSlots.indexOf('opera-openings') < bwSlots.indexOf('out-of-town-openings'));
  assert.match(src, /operaOpeningsSection\(IS_WE \? undefined : 'nyc'\)/);
  assert.match(src, /market === 'nyc' \? isNycShow\(s\) : market === 'beyond' \? !isNycShow\(s\)/);
});

test('the out-of-town sections render inside the Beyond NYC band', () => {
  const bw = src.slice(bwStart, bwEnd);
  assert.ok(bw.includes('beyondNycBlock(['), 'Broadway order wraps them in beyondNycBlock');
  const block = bw.slice(bw.indexOf('beyondNycBlock(['));
  for (const b of BEYOND) assert.ok(block.includes(`_slot('${b}'`), `${b} inside the band`);
});

// West End edition: opera is not West End theatre (owner, 2026-11-08: ENO's
// Iphigenie en Tauride led the WE subject line and hero card). It gets its own
// Opera Openings section, below the West End and Broadway theatre sections.
const weSlots = [...src.slice(start, bwStart).matchAll(/_slot\('([^']+)'/g)].map(m => m[1]);

test('WE edition has an Opera Openings section below the theatre sections', () => {
  const op = weSlots.indexOf('opera-openings');
  assert.ok(op >= 0, 'opera-openings slot present in WE order');
  assert.ok(op > weSlots.indexOf('london-openings'));
  assert.ok(op > weSlots.indexOf('broadway-we'));
});

test('WE openings + lead stories exclude opera', () => {
  const fnBody = (name) => {
    const i = src.indexOf(`function ${name}(`);
    assert.ok(i >= 0, name);
    return src.slice(i, src.indexOf('\n}\n', i));
  };
  for (const fn of ['londonSection', 'weOpeningStories']) {
    assert.match(fnBody(fn), /!isOperaShow\(s\)/, `${fn} must filter out opera`);
  }
});

// Beyond NYC cap (owner, 2026-12-14, BRO-9314): Out of Town, Tours, London
// (Broadway edition) and non-NYC opera list at most BEYOND_NYC_MAX shows.
test('Beyond NYC sections are capped at 5 with a See more link', () => {
  assert.match(src, /const BEYOND_NYC_MAX = 5;/);
  const fnBody = (name) => { const i = src.indexOf(`function ${name}(`); return src.slice(i, src.indexOf('\n}\n', i)); };
  assert.match(fnBody('outOfTownOpenings'), /withScore\.slice\(0, BEYOND_NYC_MAX\)/);
  assert.match(fnBody('outOfTownOpenings'), /See \$\{extra\} more out-of-town opening/);
  assert.match(fnBody('newTourScoresSection'), /withScore\.slice\(0, BEYOND_NYC_MAX\)/);
  const lon = fnBody('londonSection');
  assert.match(lon, /!IS_WE && withScore\.length > BEYOND_NYC_MAX/);
  assert.match(lon, /i < BEYOND_NYC_MAX \|\| ledeIds\.has\(x\.s\.id\)/, 'shows the lede can name survive the cap');
  assert.ok(lon.indexOf('withScore.splice(0, withScore.length, ...kept)') < lon.indexOf('markFeatured('), 'cap before marking featured');
  assert.match(fnBody('operaOpeningsSection'), /market === 'beyond' && withScore\.length > BEYOND_NYC_MAX/);
});

test('the written email goes through compactEmailHtml (Gmail clip, BRO-9314)', () => {
  assert.match(src, /fs\.writeFileSync\(`\$\{outDir\}\/\$\{slug\}\.html`, compactEmailHtml\(/);
});
