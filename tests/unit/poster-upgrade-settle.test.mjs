// BRO-9339 review fixes: a row settles on its poster alone, and hot rows cannot starve the rotation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { posterUpgradeReason, selectPosterUpgrades } = require('../../scripts/lib/poster-upgrade.js');

const TT = 'https://images.ctfassets.net/6pezt69ih962/abc/poster.jpg';
const base = (id, extra = {}) => ({ id, category: 'off-broadway', status: 'open', todaytixId: 1, todaytixApiArtEligible: true, ...extra });

test('poster from TodayTix with old thumbnail source is settled', () => {
  const r = posterUpgradeReason(base('a'), { a: { poster: TT, thumbnail: 'https://example.com/old.jpg' } }, { todaytixIds: {}, now: Date.now() });
  assert.equal(r, null);
});

test('stuck hot rows leave room for the rotation', () => {
  const now = Date.parse('2026-12-14T05:00:00Z');
  const open = new Date(now + 3 * 864e5).toISOString().slice(0, 10);
  const shows = [];
  for (let i = 0; i < 10; i++) shows.push(base(`hot${i}`, { openingDate: open }));
  for (let i = 0; i < 10; i++) shows.push(base(`cold${i}`));
  const picked = selectPosterUpgrades(shows, {}, { todaytixIds: {}, now, limit: 8 });
  assert.equal(picked.length, 8);
  assert.ok(picked.filter((p) => p.id.startsWith('cold')).length >= 4);
});
