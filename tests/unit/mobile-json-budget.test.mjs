/**
 * BRO-9116: the 30 KB gzip first-load budget for the app's list-screen feeds.
 * require()s the real checker (scripts/check-mobile-json-budget.js, §15) and
 * runs it on fixture directories, so it is blocking and needs no site data.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { evaluateMobileJsonBudget, collectMobileScreens, BUDGET_GZIP_BYTES } = require('../../scripts/check-mobile-json-budget.js');

test('budget is 30 KB gzip', () => {
  assert.equal(BUDGET_GZIP_BYTES, 30720);
});

test('evaluate: at the limit passes, one byte over is oversize, null is missing (reported apart)', () => {
  const v = evaluateMobileJsonBudget([
    { screen: 'a', files: [{ path: 'a.json', gzip: 30720 }] },
    { screen: 'b', files: [{ path: 'i.json', gzip: 20000 }, { path: 'b.json', gzip: 10721 }] },
    { screen: 'c', files: [{ path: 'i.json', gzip: 20000 }, { path: 'c.json', gzip: null }] },
  ]);
  assert.equal(v.ok, false);
  assert.deepEqual(v.missing, [{ screen: 'c', path: 'c.json' }]);
  assert.deepEqual(v.oversize.map((o) => [o.screen, o.total]), [['b', 30721]]);
  assert.equal(v.worst.screen, 'b');
  assert.equal(evaluateMobileJsonBudget([{ screen: 'a', files: [{ path: 'a.json', gzip: 30720 }] }]).ok, true);
});

test('evaluate: a missing-only result is not ok and has no oversize', () => {
  const v = evaluateMobileJsonBudget([{ screen: 'x', files: [{ path: 'x.json', gzip: undefined }] }]);
  assert.equal(v.ok, false);
  assert.equal(v.oversize.length, 0);
  assert.equal(v.missing.length, 1);
});

const createdDirs = [];
after(() => { for (const d of createdDirs) fs.rmSync(d, { recursive: true, force: true }); });

function fixtureDir({ bigList = false, dropList = false, dropGoldIndex = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-budget-'));
  createdDirs.push(dir);
  const w = (rel, obj) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), typeof obj === 'string' ? obj : JSON.stringify(obj));
  };
  w('box-office-mobile.json', { v: 1 });
  w('audience-buzz-mobile.json', { v: 1 });
  w('biz/index.json', { v: 1, sections: [] });
  w('awards/index.json', { v: 1, sections: [] });
  w('critics-index/index.json', { v: 1, c: [] });
  w('cast-changes/index.json', { v: 1, sections: [] });
  w('whats-playing/index.json', { v: 1, indexes: {} });
  w('browse/index.json', { v: 1, lists: [{ slug: 'small' }, { slug: 'big' }] });
  w('browse/small.json', { v: 1, rows: [] });
  // Random hex barely compresses, so 80 KB of it is well over 30 KB gzipped.
  if (!dropList) w('browse/big.json', { v: 1, rows: bigList ? [crypto.randomBytes(40000).toString('hex')] : [] });
  if (!dropGoldIndex) w('gold/index.json', { v: 1, types: [{ type: 'critical-gold' }] });
  w('gold/critical-gold.json', { v: 1, seasons: {} });
  w('theaters/index.json', { v: 1, places: [{ slug: 'b-majestic' }] });
  w('theaters/b-majestic.json', { v: 1, rows: [] });
  w('tours/index.json', { v: 1, places: [{ slug: 'boston-ma' }] });
  w('tours/boston-ma.json', { v: 1, rows: [] });
  w('people-index/index.json', { v: 1, lists: [{ kind: 'director' }] });
  w('people-index/director.json', { v: 1, rows: [] });
  w('trip/index.json', { v: 1, cities: [{ slug: 'london' }] });
  w('trip/london.json', { v: 1, shows: [] });
  w('picks/index.json', { v: 1, cities: [{ slug: 'london' }] });
  w('picks/london.json', { v: 1, shows: [] });
  return dir;
}

test('collect: one screen per list and per gold type, each = index + its file', () => {
  const dir = fixtureDir();
  const screens = collectMobileScreens(dir);
  assert.deepEqual(screens.map((s) => s.screen), ['box-office', 'audience-buzz', 'biz', 'awards', 'critics-index', 'cast-changes', 'whats-playing', 'collection:small', 'collection:big', 'gold:critical-gold', 'theater:b-majestic', 'tour-city:boston-ma', 'people:director', 'trip:london', 'picks:london']);
  const big = screens.find((s) => s.screen === 'collection:big');
  assert.equal(big.files.length, 2);
  const indexGz = zlib.gzipSync(fs.readFileSync(path.join(dir, 'browse/index.json')), { level: 9 }).length;
  assert.equal(big.files[0].gzip, indexGz);
  assert.equal(evaluateMobileJsonBudget(screens).ok, true);
});

test('collect: an oversize list is flagged oversize, not missing', () => {
  const v = evaluateMobileJsonBudget(collectMobileScreens(fixtureDir({ bigList: true })));
  assert.deepEqual(v.oversize.map((o) => o.screen), ['collection:big']);
  assert.equal(v.missing.length, 0);
});

test('collect: a list named in the index with no file, and a missing gold index, are missing', () => {
  const v = evaluateMobileJsonBudget(collectMobileScreens(fixtureDir({ dropList: true, dropGoldIndex: true })));
  assert.deepEqual(v.missing.map((m) => m.screen).sort(), ['collection:big', 'gold:index']);
  assert.equal(v.oversize.length, 0);
});

test('collect: an index that lists nothing is missing, not silently ok', () => {
  const dir = fixtureDir();
  fs.writeFileSync(path.join(dir, 'gold/index.json'), JSON.stringify({ v: 1, types: [] }));
  const v = evaluateMobileJsonBudget(collectMobileScreens(dir));
  assert.deepEqual(v.missing.map((m) => m.screen), ['gold:index']);
});
