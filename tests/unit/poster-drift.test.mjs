/**
 * BRO-9583: TodayTix replaced Oh, Mary!'s key art (Jinkx Monsoon -> Bowen Yang) and the pipeline kept the old
 * poster, because it only fetches art for shows missing it. Drifted rows must enter the daily rotation.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { posterHasDrifted, assetFileName } = require('../../scripts/lib/poster-drift.js');
const { posterUpgradeReason, selectPosterUpgrades } = require('../../scripts/lib/poster-upgrade.js');

const NOW = Date.parse('2026-12-19T12:00:00Z');
const OLD = 'https://images.ctfassets.net/6pezt69ih962/a/b/OM_JinkxKeyArt_v01_480x720.jpg?fm=webp&q=90';
const NEW = 'https://images.ctfassets.net/6pezt69ih962/c/d/OM_BOWEN_YANG_TodayTix_480x720.jpg';
const show = (id, extra = {}) => ({ id, status: 'open', category: 'off-broadway', todaytixId: 37743, openingDate: '2024-04-01', ...extra });
const sources = { om: { poster: OLD, thumbnail: OLD } };

describe('posterHasDrifted', () => {
  test('different file name is drift; query string and case are ignored', () => {
    assert.equal(posterHasDrifted(OLD, NEW), true);
    assert.equal(posterHasDrifted(OLD, OLD.split('?')[0].replace('OM_', 'om_')), false);
  });
  test('missing live poster, or non-TodayTix recorded source, is not drift', () => {
    assert.equal(posterHasDrifted(OLD, undefined), false);
    assert.equal(posterHasDrifted('https://example.com/p.jpg', NEW), false);
    assert.equal(assetFileName(null), '');
  });
});

describe('open show with TodayTix art that changed', () => {
  test('is selected with a reason (fails without the livePosters wiring)', () => {
    const live = { 37743: NEW };
    assert.equal(posterUpgradeReason(show('om'), sources, { now: NOW, livePosters: live }), 'TodayTix key art changed');
    assert.deepEqual(selectPosterUpgrades([show('om')], sources, { now: NOW, livePosters: live }), [{ id: 'om', reason: 'TodayTix key art changed' }]);
  });
  test('unchanged art stays settled; a hand-set poster is never replaced', () => {
    assert.equal(posterUpgradeReason(show('om'), sources, { now: NOW, livePosters: { 37743: OLD } }), null);
    assert.equal(posterUpgradeReason(show('om'), { om: { poster: 'manual:owner', thumbnail: OLD } }, { now: NOW, livePosters: { 37743: NEW } }), null);
  });
  test('a closed show is never refreshed', () => {
    assert.equal(posterUpgradeReason(show('om', { status: 'closed' }), sources, { now: NOW, livePosters: { 37743: NEW } }), null);
  });
});

const { fetchLivePosters } = require('../../scripts/lib/poster-drift.js');
const page = (data) => ({ ok: true, json: async () => ({ data }) });
const entry = (id, url) => ({ id, images: { productMedia: { posterImage: { file: { url } } } } });

describe('fetchLivePosters', () => {
  test('parses protocol-relative urls, skips empty ones, keeps market 1 when market 2 fails', async () => {
    const fetchImpl = async (u) => u.includes('location=1')
      ? page([entry(1, '//images.ctfassets.net/x/a/b/p.jpg'), entry(2, ''), entry(3, undefined)])
      : { ok: false, status: 503 };
    const r = await fetchLivePosters({ fetchImpl });
    assert.deepEqual(r.posters, { 1: 'https://images.ctfassets.net/x/a/b/p.jpg' });
    assert.match(r.errors[0], /location 2: HTTP 503/);
  });
  test('a response without a data array is an error, not an empty market', async () => {
    const r = await fetchLivePosters({ fetchImpl: async () => ({ ok: true, json: async () => ({}) }), locations: [1] });
    assert.equal(r.errors.length, 1);
  });
  test('paginates until a short page', async () => {
    const seen = [];
    const fetchImpl = async (u) => { seen.push(u); return page(u.includes('offset=0') ? Array.from({ length: 100 }, (_, i) => entry(i, '//h/a/b/p.jpg')) : [entry(500, '//h/c/d/q.jpg')]); };
    const r = await fetchLivePosters({ fetchImpl, locations: [1] });
    assert.equal(seen.length, 2);
    assert.equal(Object.keys(r.posters).length, 101);
  });
});

test('same file name under a new asset id is drift (re-upload)', () => {
  assert.equal(posterHasDrifted('https://images.ctfassets.net/6pezt69ih962/A1/h1/p_480x720.jpg?fm=webp', 'https://images.ctfassets.net/6pezt69ih962/A2/h2/p_480x720.jpg'), true);
  assert.equal(posterHasDrifted('https://images.ctfassets.net/6pezt69ih962/A1/h1/p_480x720.jpg?fm=webp', '//images.ctfassets.net/6pezt69ih962/A1/h1/p_480x720.jpg'.replace('//', 'https://')), false);
});

test('a rejected TodayTix listing id is never treated as drift', () => {
  const s = show('om', { todaytixRejectedIds: [37743] });
  assert.equal(posterUpgradeReason(s, sources, { now: NOW, livePosters: { 37743: NEW } }), null);
});

const { pinLapsesForKeyArtChange } = require('../../scripts/lib/poster-drift.js');
describe('pinLapsesForKeyArtChange (pinned oh-mary-2024 stayed frozen)', () => {
  test('lapses when the recorded TodayTix poster differs from the catalogue poster', () => {
    assert.equal(pinLapsesForKeyArtChange({ poster: OLD, thumbnail: OLD }, { poster: NEW }), true);
  });
  test('holds for unchanged art, a missing catalogue entry, or any hand note', () => {
    assert.equal(pinLapsesForKeyArtChange({ poster: OLD }, { poster: OLD }), false);
    assert.equal(pinLapsesForKeyArtChange({ poster: OLD }, null), false);
    assert.equal(pinLapsesForKeyArtChange({ poster: OLD, thumbnail: 'manual:owner' }, { poster: NEW }), false);
  });
  test('the fetcher consults it before honouring the pin', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync(new URL('../../scripts/fetch-show-images-auto.js', import.meta.url), 'utf8');
    assert.match(src, /pinLapsesForKeyArtChange\(sources, apiEntry\)/);
  });
});
