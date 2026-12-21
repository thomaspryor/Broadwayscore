/**
 * BRO-9735: Tony Administration Committee category rulings beat shows.json's
 * type/isRevival guess before nominations. Downstate (a Broadway premiere the
 * committee ruled a Best Revival of a Play on 2026-12-10) was listed under Best
 * Play because only the guess was used. These call the real functions
 * (CLAUDE.md rule 15).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyCategoryRuling, earlyContenderScore, rankEarlyContenders, groupShowsByTonyShape } from '../../src/lib/tony-season-groups';

const rulings = JSON.parse(readFileSync(new URL('../../data/tony-category-rulings.json', import.meta.url), 'utf8'));
const shows = JSON.parse(readFileSync(new URL('../../data/shows.json', import.meta.url), 'utf8'));
const showList: Array<{ id: string }> = Array.isArray(shows) ? shows : shows.shows;
const VALID = new Set(['new-musical', 'new-play', 'revival-musical', 'revival-play']);

test('a committee category ruling overrides the shows.json guess', () => {
  const downstate = { id: 'downstate-2026', type: 'play', isRevival: false };
  const ruled = applyCategoryRuling(downstate, { category: 'revival-play' });
  assert.equal(ruled.isRevival, true);
  assert.equal(ruled.type, 'play');
  assert.deepEqual(groupShowsByTonyShape([ruled]).map(g => g.key), ['revival-play']);
});

test('no ruling (or an uncertain one) leaves the show as the same object', () => {
  const s = { id: 'x', type: 'play', isRevival: false };
  assert.equal(applyCategoryRuling(s, null), s);
  assert.equal(applyCategoryRuling(s, { uncertain: true }), s);
});

test('every ruling names a real show and a valid category (or is marked uncertain)', () => {
  const ids = new Set(showList.map(s => s.id));
  for (const [season, bySeason] of Object.entries(rulings.seasons as Record<string, Record<string, { category?: string; uncertain?: boolean; source?: string }>>)) {
    assert.match(season, /^\d{4}-\d{2}$/);
    for (const [id, r] of Object.entries(bySeason)) {
      assert.ok(ids.has(id), `${season} ruling for unknown show ${id}`);
      assert.ok(r.uncertain === true || VALID.has(r.category ?? ''), `${id}: bad category ${r.category}`);
      assert.ok(r.source?.startsWith('https://'), `${id}: ruling needs a source URL`);
    }
  }
});

test('early contender score averages critic and audience, ranks highest first', () => {
  assert.equal(earlyContenderScore({ compositeScore: 80, audienceCombinedScore: 90 }), 85);
  assert.equal(earlyContenderScore({ compositeScore: null, audienceCombinedScore: 70 }), 70);
  assert.equal(earlyContenderScore({ compositeScore: null, audienceCombinedScore: null }), null);
  const ranked = rankEarlyContenders([
    { title: 'B', compositeScore: 60, audienceCombinedScore: 60 },
    { title: 'A', compositeScore: null, audienceCombinedScore: null },
    { title: 'C', compositeScore: 90, audienceCombinedScore: 80 },
  ]);
  assert.deepEqual(ranked.map(s => s.title), ['C', 'B', 'A']);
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

test('early score ignores an audience score below the full-confidence bar', () => {
  assert.equal(earlyContenderScore({ compositeScore: 70, audienceCombinedScore: 100, audienceFullConfidence: false }), 70);
  assert.equal(earlyContenderScore({ compositeScore: 70, audienceCombinedScore: 90, audienceFullConfidence: true }), 80);
  const ranked = rankEarlyContenders([
    { title: 'A', compositeScore: 70, audienceCombinedScore: 100, audienceFullConfidence: false },
    { title: 'B', compositeScore: 72, audienceCombinedScore: null },
  ]);
  assert.equal(ranked[0].title, 'B');
});
