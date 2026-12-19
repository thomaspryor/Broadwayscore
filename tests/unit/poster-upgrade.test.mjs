/**
 * BRO-9339 (from BRO-9320): Spring Awakening served another August production's art for months because the
 * scraped image had no recorded source and nothing re-checked it once TodayTix posted official art.
 * posterUpgradeReason / selectPosterUpgrades pick which rows get a single-show TodayTix re-check.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { posterSourceKind, posterUpgradeReason, selectPosterUpgrades } = require('../../scripts/lib/poster-upgrade.js');

const NOW = Date.parse('2026-12-14T12:00:00Z');
const TT = 'https://images.ctfassets.net/6pezt69ih962/abc/def/SA_480x720.png';
const OTHER = 'https://www.example.com/poster.jpg';
const show = (id, extra = {}) => ({ id, status: 'previews', category: 'off-broadway', todaytixId: 14428, openingDate: '2026-12-13', ...extra });
const opts = { now: NOW };

describe('posterSourceKind', () => {
  test('classifies recorded sources', () => {
    assert.equal(posterSourceKind(undefined), 'none');
    assert.equal(posterSourceKind(''), 'none');
    assert.equal(posterSourceKind('manual:owner pick'), 'manual');
    assert.equal(posterSourceKind(TT), 'todaytix');
    assert.equal(posterSourceKind(OTHER), 'other');
  });
});

describe('posterUpgradeReason', () => {
  test('no recorded source is a candidate (the Spring Awakening case)', () => {
    assert.equal(posterUpgradeReason(show('a'), {}, opts), 'no recorded source');
  });
  test('non-TodayTix source is a candidate', () => {
    assert.match(posterUpgradeReason(show('a'), { a: { poster: OTHER, thumbnail: OTHER } }, opts), /not TodayTix/);
  });
  test('TodayTix art in both formats is settled', () => {
    assert.equal(posterUpgradeReason(show('a'), { a: { poster: TT, thumbnail: TT } }, opts), null);
  });
  test('a hand-set source is never overwritten', () => {
    assert.equal(posterUpgradeReason(show('a'), { a: { poster: 'manual:owner', thumbnail: OTHER } }, opts), null);
  });
  test('rows without a TodayTix id, closed, tour or regional rows are skipped', () => {
    assert.equal(posterUpgradeReason(show('a', { todaytixId: undefined }), {}, opts), null);
    assert.equal(posterUpgradeReason(show('a', { status: 'closed', closingDate: '2020-01-01' }), {}, opts), null);
    assert.equal(posterUpgradeReason(show('a', { category: 'regional' }), {}, opts), null);
    assert.equal(posterUpgradeReason(show('a', { category: 'tour' }), {}, opts), null);
  });
  test('id from todaytix-ids.json counts', () => {
    assert.equal(posterUpgradeReason(show('a', { todaytixId: undefined }), {}, { now: NOW, todaytixIds: { a: { id: 5 } } }), 'no recorded source');
  });
});

describe('selectPosterUpgrades', () => {
  const many = Array.from({ length: 30 }, (_, i) => show(`s${String(i).padStart(2, '0')}`, { openingDate: '2027-06-01' }));
  test('respects the limit', () => {
    assert.equal(selectPosterUpgrades(many, {}, { now: NOW, limit: 8 }).length, 8);
  });
  test('a show opening soon is always picked first', () => {
    const list = [...many, show('hot', { openingDate: '2026-12-17' })];
    for (let d = 0; d < 5; d++) {
      const ids = selectPosterUpgrades(list, {}, { now: NOW + d * 86400000, limit: 4 }).map((p) => p.id);
      assert.equal(ids[0], 'hot');
    }
  });
  test('rotation covers every candidate within ceil(n/limit) days', () => {
    const seen = new Set();
    for (let d = 0; d < 4; d++) selectPosterUpgrades(many, {}, { now: NOW + d * 86400000, limit: 8 }).forEach((p) => seen.add(p.id));
    assert.equal(seen.size, 30);
  });
  test('settled shows never appear', () => {
    const sources = Object.fromEntries(many.map((s) => [s.id, { poster: TT, thumbnail: TT }]));
    assert.deepEqual(selectPosterUpgrades(many, sources, { now: NOW }), []);
  });
});
