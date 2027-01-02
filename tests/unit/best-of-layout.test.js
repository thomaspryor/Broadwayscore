// Owner feedback 2026-12-11 on /best-of-2026: guards the layout fixes so they cannot quietly come back.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../../src/components/best-of/BestOfYear.tsx'), 'utf8');

test('nav pills center their text vertically', () => {
  const pill = src.match(/const pill = '([^']+)'/);
  assert.ok(pill, 'pill class constant exists');
  for (const cls of ['inline-flex', 'items-center', 'leading-none', 'h-8', 'px-2', 'min-[380px]:px-3']) assert.ok(pill[1].split(/\s+/).includes(cls), `pill has ${cls}`);
});

test('no generated editorial line about shows on all lists', () => {
  assert.ok(!/all three lists/.test(src), 'editorial "all three lists" line removed');
});

test('eligibility fine print sits below the lists, not in the header', () => {
  const lastList = src.lastIndexOf('<ListSection key=');
  const footer = src.indexOf('<footer');
  const asOfUse = src.indexOf('{AS_OF}');
  assert.ok(lastList > 0 && footer > lastList, 'footer follows the lists');
  assert.ok(asOfUse > footer, 'the cutoff date is first shown in the footer');
});

test('critics cards do not repeat the badge score as text', () => {
  assert.ok(!/Critic Score \$\{/.test(src), 'no "Critic Score N" text');
  assert.ok(/if \(mode !== 'overall'\) return null;/.test(src), 'rankedBy returns nothing for critics or audience cards');
  // Audience tiles show only a letter grade and several shows share A+, so the exact number sits
  // on a tab under the tile (Tom, Dec 15, BRO-9406) instead of in the row text.
  assert.ok(/mode === 'audiences' && entry\.audienceScore != null[\s\S]{0,400}entry\.audienceScore\.toFixed\(1\)/.test(src), 'audience cards show the exact score on the tile tab');
  assert.ok(!/Audience score \$\{/.test(src), 'the number is not repeated in the row text');
});

test('ranks are plain numbers, not gold vs gray circles (BRO-9406)', () => {
  assert.ok(/<RankBadge rank=\{entry\.rank\} plain \/>/.test(src), 'Best of lists use the plain rank');
});

test('every list heading carries the year and has a share button and its own route (BRO-9211)', () => {
  assert.ok(/const listHeading = \(mode: BestOfMode\) => `\$\{MODES\[mode\]\.heading\} of \$\{YEAR\}`/.test(src), 'headings read "... of 2026"');
  assert.ok(/heading=\{listHeading\(m\)\}/.test(src), 'ListSection receives the year heading');
  assert.ok(/<ShareButton path=\{listPath\(market, mode\)\}/.test(src), 'each list header shares its own path');
  const sitemap = fs.readFileSync(path.join(__dirname, '../../src/app/sitemap.ts'), 'utf8');
  for (const base of ['best-of-2026', 'best-of-2026/off-broadway', 'best-of-2026/west-end']) for (const l of ['critics', 'audiences', 'overall']) {
    for (const f of ['page.tsx', 'opengraph-image.tsx']) assert.ok(fs.existsSync(path.join(__dirname, '../../src/app', base, l, f)), `${base}/${l}/${f} exists`);
  }
  assert.ok(/best-of-2026\$\{market\}\/\$\{list\}/.test(sitemap), 'sitemap lists the per-list routes');
});

test('rankBy: exact ties share a rank, then the next rank skips (1,1,3)', () => {
  const { rankBy } = require('../../scripts/lib/year-top-ten');
  const pool = [
    { id: 'c', title: 'C', s: 85 },
    { id: 'b', title: 'B', s: 90 },
    { id: 'a', title: 'A', s: 90 },
    { id: 'd', title: 'D', s: 80.5 },
  ];
  const out = rankBy(pool, 's', 5);
  assert.deepStrictEqual(out.map(r => [r.id, r.rank]), [['a', 1], ['b', 1], ['c', 3], ['d', 4]]);
  // Unrounded scores that round alike are NOT ties.
  const near = rankBy([{ id: 'x', title: 'X', s: 90.2 }, { id: 'y', title: 'Y', s: 89.6 }], 's', 5);
  assert.deepStrictEqual(near.map(r => r.rank), [1, 2]);
});

test('OG card: per-list routes pass their mode, the hub passes none', () => {
  const og = fs.readFileSync(path.join(__dirname, '../../src/components/best-of/bestOfOgImage.tsx'), 'utf8');
  assert.match(og, /mode\?: BestOfMode/);
  assert.doesNotMatch(og, /mode: BestOfMode = 'overall'/);
  assert.match(og, /listMode === 'audiences' \? null : getScoreTier/);
});
