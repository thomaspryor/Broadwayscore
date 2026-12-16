/**
 * Audience grade colors live in a dozen copies (site pages, emails, newsletter,
 * archives, app data). Owner (2026-12-15, BRO-9401) matched them to the critic
 * score colors by feeling: Loving green, Liking teal, Shrugging the critic Mixed
 * orange, Disliking/Loathing red. This fails when any copy drifts from
 * getAudienceGrade().
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { getAudienceGrade } from '../../src/lib/audience-grade-utils';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-var-requires
const mirror = require('../../scripts/lib/audience-grade.js');

const SCORES: Record<string, number> = { 'A+': 95, A: 89, 'A-': 85, 'B+': 80, B: 75, 'B-': 70, 'C+': 65, C: 60, 'C-': 55, D: 50, F: 30 };
const canon = Object.fromEntries(Object.entries(SCORES).map(([g, s]) => [g, getAudienceGrade(s).color.toLowerCase()]));

test('canonical grades map to the critic tier colors by feeling', () => {
  for (const [g, s] of Object.entries(SCORES)) assert.equal(getAudienceGrade(s).grade, g);
  assert.deepEqual(new Set([canon['A+'], canon.A]), new Set(['#22c55e']));
  assert.deepEqual(new Set([canon['A-'], canon['B+']]), new Set(['#14b8a6']));
  assert.deepEqual(new Set([canon.B, canon['B-']]), new Set(['#d97706']));
  assert.deepEqual(new Set([canon['C+'], canon.C, canon['C-'], canon.D, canon.F]), new Set(['#ef4444']));
});

test('scripts/lib/audience-grade.js mirror matches', () => {
  for (const [g, s] of Object.entries(SCORES)) assert.equal(mirror.getAudienceGrade(s).color.toLowerCase(), canon[g], g);
});

const COPIES = [
  'src/components/SortableAudienceBuzzTable.tsx',
  'src/app/methodology/page.tsx',
  'src/app/west-end/methodology/page.tsx',
  'src/app/audience-buzz/page.tsx',
  'src/app/west-end/audience-buzz/page.tsx',
  'scripts/generate-mobile-data.js',
  'scripts/generate-homepage-archive.js',
  'scripts/lib/generate-market-archive.js',
  'scripts/lib/email-components.js',
  'scripts/newsletter/generate.mjs',
];
const GRADE = /['"](A\+|A-|A|B\+|B-|B|C\+|C-|C|D|F)['"]/g;
const HEX = /#[0-9a-f]{6}\b/gi;

test('every hand-copied grade table uses the canonical colors', () => {
  const bad: string[] = [];
  for (const f of COPIES) {
    readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8').split('\n').forEach((line, i) => {
      const grades = [...new Set([...line.matchAll(GRADE)].map((m) => m[1]))];
      const hexes = line.match(HEX) ?? [];
      if (grades.length !== 1 || hexes.length === 0) return;
      const want = canon[grades[0]];
      // the first color on a grade line is its fill; text colors (#fff/#1a1a1a) come after
      if (hexes[0]!.toLowerCase() !== want) bad.push(`${f}:${i + 1} ${grades[0]} ${hexes[0]} (want ${want})`);
    });
  }
  assert.deepEqual(bad, []);
});

// Homepage legends put the dot on the line before its label ("B/B- Shrugging"),
// so the per-line scan above misses them. Pair each dot with the next label.
const LEGENDS = [
  'src/components/HomePageClient.tsx',
  'src/components/WestEndPageClient.tsx',
  'src/components/OffWestEndPageClient.tsx',
  'src/components/OffBroadwayPageClient.tsx',
];
const LABEL = /<span>((?:A\+|A-|A|B\+|B-|B|C\+|C-|C|D|F)(?:\/(?:A\+|A-|A|B\+|B-|B|C\+|C-|C|D|F))*) (?:Loving|Liking|Shrugging|Disliking|Loathing)/;

test('homepage audience legends use the canonical grade colors', () => {
  const bad: string[] = [];
  let seen = 0;
  for (const f of LEGENDS) {
    const lines = readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8').split('\n');
    lines.forEach((line, i) => {
      const m = line.match(LABEL);
      if (!m) return;
      const dot = (lines[i - 1] ?? '').match(HEX);
      if (!dot) return;
      seen++;
      for (const g of m[1].split('/')) if (dot[0].toLowerCase() !== canon[g]) bad.push(`${f}:${i} ${g} ${dot[0]} (want ${canon[g]})`);
    });
  }
  assert.ok(seen >= 20, `expected 5 legend rows in each of 4 files, saw ${seen}`);
  assert.deepEqual(bad, []);
});

test('getAudienceGradeClasses groups grades the same way as getAudienceGrade', async () => {
  const { getAudienceGradeClasses } = await import('../../src/lib/audience-grade-utils');
  const hue = (s: number) => getAudienceGradeClasses(s).bgClass.split('-')[1];
  const byColor = new Map<string, Set<string>>();
  for (const s of Object.values(SCORES)) {
    const c = getAudienceGrade(s).color.toLowerCase();
    if (!byColor.has(c)) byColor.set(c, new Set());
    byColor.get(c)!.add(hue(s)!);
  }
  // one Tailwind hue per canonical color, and no two colors sharing a hue
  for (const hues of byColor.values()) assert.equal(hues.size, 1);
  assert.equal(new Set([...byColor.values()].map((h) => [...h][0])).size, byColor.size);
});
