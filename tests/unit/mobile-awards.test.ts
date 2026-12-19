/**
 * BRO-9116 Round 2: the app's Awards feed (src/lib/mobile-awards.ts).
 * Calls the real builder (CLAUDE.md rule 15) on fixture rows: no data files are read.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAwardsMobile, ceremonyLabel, AWARDS_LINKS, CONTENDERS_PER_CATEGORY, type AwardsRowOf } from '../../src/lib/mobile-awards';
import type { RowShow } from '../../src/lib/mobile-collections';

const rowOf: AwardsRowOf = (s, note) => [s.id, s.title, null, null, note];
const show = (id: string): RowShow => ({ id, title: id.toUpperCase(), status: 'open' } as RowShow);
const showOf = (slug: string) => (slug.startsWith('ghost') ? null : show(slug));
const season = (nominationsAnnounced: boolean) => ({ label: '2026-2027', ceremonyYear: 2027, nominationsAnnounced });

test('ceremonyLabel: season to ceremony year', () => {
  assert.equal(ceremonyLabel('2024-25'), '2025');
  assert.equal(ceremonyLabel('1999-00'), '2000', 'century rollover');
  assert.equal(ceremonyLabel('2025'), '2025');
});

test('buildAwardsMobile: contenders capped and in order, empty categories dropped, nominee notes once announced', () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ slug: `m${i}` }));
  const before = buildAwardsMobile({ generatedAt: 'G', season: season(false), categories: [{ key: 'best-musical', title: 'Best Musical', shows: many }, { key: 'best-play', title: 'Best Play', shows: [{ slug: 'ghost' }] }], winners: [], showOf, rowOf });
  assert.deepEqual(before.sections.map((s) => s.id), ['contenders-best-musical']);
  assert.equal(before.sections[0].rows.length, CONTENDERS_PER_CATEGORY);
  assert.equal(before.sections[0].rows[0][4], null);
  assert.equal(before.sections[0].title, 'Best Musical, 2027');
  const after = buildAwardsMobile({ generatedAt: 'G', season: season(true), categories: [{ key: 'best-musical', title: 'Best Musical', shows: many.slice(0, 1) }], winners: [], showOf, rowOf });
  assert.equal(after.sections[0].rows[0][4], 'Nominee');
  assert.deepEqual(after.links, AWARDS_LINKS);
});

test('buildAwardsMobile: winners grouped per category in the hub order, newest first', () => {
  const feed = buildAwardsMobile({
    generatedAt: 'G', season: season(false), categories: [], showOf, rowOf,
    winners: [
      { slug: 'p1', season: '2024-25', category: 'Best Play' },
      { slug: 'm1', season: '2023-24', category: 'Best Musical' },
      { slug: 'm2', season: '2025-26', category: 'Best Musical' },
    ],
  });
  assert.deepEqual(feed.sections.map((s) => s.title), ['Recent Best Musical winners', 'Recent Best Play winners']);
  assert.deepEqual(feed.sections[0].rows.map((r) => [r[0], r[4]]), [['m2', 'Won 2026'], ['m1', 'Won 2024']]);
});
