// LIVE-DATA-LANE: reads data/shows.json (untracked core data) via data-core and data/tony-category-rulings.json. Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
/**
 * BRO-9735: committee category rulings checked against the live show list:
 * every ruled id exists, and the predictions grouping files each ruled show
 * only under its ruled category (Downstate was listed under Best Play).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const rulings = JSON.parse(readFileSync(new URL('../../data/tony-category-rulings.json', import.meta.url), 'utf8'));
const shows = JSON.parse(readFileSync(new URL('../../data/shows.json', import.meta.url), 'utf8'));
const showList: Array<{ id: string }> = Array.isArray(shows) ? shows : shows.shows;
const VALID = new Set(['new-musical', 'new-play', 'revival-musical', 'revival-play']);

test('every ruling has a valid category (or is marked uncertain) and a source', () => {
  for (const [season, bySeason] of Object.entries(rulings.seasons as Record<string, Record<string, { category?: string; uncertain?: boolean; source?: string }>>)) {
    assert.match(season, /^\d{4}-\d{2}$/);
    for (const [id, r] of Object.entries(bySeason)) {
      assert.ok(r.uncertain === true || VALID.has(r.category ?? ''), `${id}: bad category ${r.category}`);
      assert.ok(r.source?.startsWith('https://'), `${id}: ruling needs a source URL`);
    }
  }
});


test('every ruling names a real show', () => {
  const ids = new Set(showList.map(s => s.id));
  for (const [season, bySeason] of Object.entries(rulings.seasons as Record<string, Record<string, { category?: string; uncertain?: boolean; source?: string }>>)) {
    assert.match(season, /^\d{4}-\d{2}$/);
    for (const [id, r] of Object.entries(bySeason)) {
      assert.ok(ids.has(id), `${season} ruling for unknown show ${id}`);
    }
  }
});

test('the predictions grouping files every ruled show in its ruled category', async () => {
  const { getBroadwayShows } = await import('../../src/lib/data-core');
  const { getTonySeasonWindowFor, getEligibleShows, groupIntoCategories } = await import('../../src/lib/data-tony-predictions');
  const KEY: Record<string, string> = { 'new-musical': 'best-musical', 'new-play': 'best-play', 'revival-musical': 'best-revival-musical', 'revival-play': 'best-revival-play' };
  const all = getBroadwayShows();
  let checked = 0;
  for (const [season, bySeason] of Object.entries(rulings.seasons as Record<string, Record<string, { category?: string }>>)) {
    const window = getTonySeasonWindowFor(2000 + Number(season.slice(5)));
    const cats = groupIntoCategories(getEligibleShows(all, window));
    const slugOf = new Map(all.map(s => [s.id, s.slug]));
    for (const [id, r] of Object.entries(bySeason)) {
      if (!r.category) continue;
      const slug = slugOf.get(id);
      const home = cats.filter(c => [...c.shows, ...c.upcoming].some(s => s.slug === slug)).map(c => c.key);
      assert.deepEqual(home, [KEY[r.category]], `${id} should be listed only under ${KEY[r.category]}, got ${home.join(',') || 'nothing'}`);
      checked++;
    }
  }
  assert.ok(checked >= 5, `expected to check the ruled shows, checked ${checked}`);
});

