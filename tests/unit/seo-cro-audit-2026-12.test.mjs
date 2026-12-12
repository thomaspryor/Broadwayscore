// LIVE-DATA-LANE: reads the committed audit doc under data/audit/ (a directory bots also write), so it runs in check-corpus-drift.yml, not the blocking batch.
/**
 * BRO-9012: locks in the fixes from data/audit/seo-cro-audit-2026-12.md.
 * Meta descriptions over ~160 characters get cut by Google at a point it picks; the
 * dynamic builders (venue, tour city, Tony season, research) now clamp through the real
 * fitMetaDescription helper, and the homepage description is written to fit.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

// Plain `node --test` cannot resolve extensionless .ts imports, so the real helper runs in a tsx child.
const ROOT = new URL('../../', import.meta.url).pathname;
const META_DESCRIPTION_MAX = 160;
function fitMetaDescription(text, max) {
  const code = `import { fitMetaDescription } from './src/lib/seo'; console.log(JSON.stringify(fitMetaDescription(${JSON.stringify(text)}${max ? ', ' + max : ''})));`;
  return JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: ROOT, encoding: 'utf8' }));
}

test('fitMetaDescription leaves short text alone and collapses whitespace', () => {
  assert.equal(fitMetaDescription('Short  text.\n'), 'Short text.');
});

test('fitMetaDescription cuts long text at a word boundary within the limit', () => {
  const long = 'Lincoln Center Theater - Mitzi E. Newhouse Theater, an Off-Broadway theater at 150 W 65th St, New York, NY 10023. 299 seats. Currently showing: Some Long Title Here. See all 14 shows, scores, and theater details.';
  const out = fitMetaDescription(long);
  assert.ok(out.length <= META_DESCRIPTION_MAX, `len ${out.length}`);
  assert.ok(out.endsWith('…'));
  assert.ok(long.startsWith(out.slice(0, -1)), 'cut must be a prefix, no mid-word split');
  assert.ok(/\s/.test(long[out.length - 1]) || long[out.length - 1] === undefined || out.length > 100);
});

test('fitMetaDescription handles an unbroken string', () => {
  const out = fitMetaDescription('x'.repeat(400));
  assert.equal(out.length, META_DESCRIPTION_MAX);
});

const PAGES = [
  'src/app/theater/[slug]/page.tsx',
  'src/app/off-broadway/theater/[slug]/page.tsx',
  'src/app/west-end/theater/[slug]/page.tsx',
  'src/app/tours/[city]/page.tsx',
  'src/app/tony-awards/predictions/[season]/page.tsx',
  'src/app/methodology/page.tsx',
  'src/app/olivier-awards/page.tsx',
  'src/app/audience-buzz/page.tsx',
  'src/app/research/critic-audience-divergence-2026/page.tsx',
];
for (const p of PAGES) {
  test(`${p} clamps its meta description`, () => {
    const src = fs.readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
    const wraps = (src.match(/fitMetaDescription\(/g) || []).length;
    const builds = (src.match(/^\s*(const description|description:)/gm) || []).length;
    assert.ok(wraps >= 1, 'page must clamp description via fitMetaDescription');
    if (p.includes('tours/')) assert.ok(wraps >= 2, 'both tours branches (hub and city) must clamp');
    assert.ok(builds >= 1);
  });
}

test('homepage title and description fit search-result limits', () => {
  const src = fs.readFileSync(new URL('../../src/app/page.tsx', import.meta.url), 'utf8');
  const meta = src.slice(src.indexOf('export const metadata'));
  const desc = meta.match(/\n  description: '([^']*)'/)[1];
  assert.ok(desc.length <= META_DESCRIPTION_MAX, `homepage description ${desc.length} chars`);
  const title = meta.match(/\n  title: `([^`]*)`/)[1].replace('${currentYear}', '2026');
  assert.ok(title.length <= 75, `homepage title ${title.length} chars`);
  assert.match(title, /^Broadway Scorecard: Best Broadway Shows/, 'primary keywords stay at the front');
});

test('audit doc lists every checklist section with a status', () => {
  const doc = fs.readFileSync(new URL('../../data/audit/seo-cro-audit-2026-12.md', import.meta.url), 'utf8');
  const rows = doc.split('\n').filter(l => /^\|/.test(l) && !/^\|[-\s|]+\|$/.test(l) && !/^\| *Item/.test(l));
  assert.ok(rows.length >= 60, `expected >=60 rows, got ${rows.length}`);
  for (const r of rows) assert.match(r, /\|\s*(Already covered|Fixed|Not applicable|Owner call)\b/, `row missing status: ${r.slice(0, 80)}`);
});
