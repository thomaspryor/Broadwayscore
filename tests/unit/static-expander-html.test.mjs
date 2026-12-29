// BRO-9036: cousins of BRO-8980. Folded page text on show/theater pages must be
// in the exported HTML (hidden until expanded), not mounted only after a click.
// Interactive overlays (ReviewsList tier popover, menus) stay conditional.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (f) => fs.readFileSync(new URL(`../../src/components/${f}`, import.meta.url), 'utf8');

// src/components/SortableLotteryRushTables.tsx uses each detail row as a
// disclosure target. Only count an actual hidden prop on that row, in any order.
const hiddenTicketRow = /<tr(?=\s)[^>]*\shidden=\{!isExpanded\}(?=[\s>])[^>]*>/g;

const CASES = [
  ['SeatingGuidance.tsx', /\{open\s*&&\s*[(<]/, /hidden=\{!open\}/],
  ['TheaterScorecardCard.tsx', /\{expanded\s*&&\s*[(<]/, /hidden=\{!expanded\}/],
  ['BizBuzzCard.tsx', /\{isExpanded\s*&&\s*[(<]/, /hidden=\{!isExpanded\}/],
  ['SortableLotteryRushTables.tsx', /\{isExpanded\s*&&\s*(sro\s*&&\s*)?[(<]\s*\n?\s*<tr/, hiddenTicketRow],
];

for (const [file, bad, good] of CASES) {
  test(`${file}: folded content is not mounted only while expanded`, () => {
    const src = read(file);
    assert.doesNotMatch(src, bad);
    assert.match(src, good);
  });
}

test('SortableLotteryRushTables: all 3 detail rows render hidden', () => {
  const rows = read('SortableLotteryRushTables.tsx').match(hiddenTicketRow) || [];
  assert.equal(rows.length, 3);
  for (const row of rows) assert.match(row, /\sid=\{detailsId\}(?=[\s>])/);
});

test('toggles point at their panels (aria-controls)', () => {
  assert.match(read('SeatingGuidance.tsx'), /aria-controls=\{hasExpandContent \? panelId/);
  assert.match(read('BizBuzzCard.tsx'), /aria-controls=\{detailsId\}/);
  assert.match(read('TheaterScorecardCard.tsx'), /controlsId=\{detailsId\}/);
  assert.match(read('show-cards/ShowMoreButton.tsx'), /aria-controls=\{controlsId\}/);
});

test('hidden panels carry no display class that would override [hidden]', () => {
  for (const [file] of CASES) {
    const tags = [...read(file).matchAll(/<(?:tr|div|ul) [^>]*hidden=\{[^}]*![A-Za-z]+\}[^>]*>/g)];
    assert.ok(tags.length > 0, `${file}: no hidden panels found (tag shape changed?)`);
    for (const m of tags) {
      assert.doesNotMatch(m[0], /\b(?:flex|block|grid|inline|inline-\w+|table|table-\w+|contents|flow-root)\b/, `${file}: ${m[0]}`);
    }
  }
});

test('SeatingGuidance: collapsed solid sections are rendered hidden, not dropped', () => {
  const src = read('SeatingGuidance.tsx');
  assert.doesNotMatch(src, /visibleSolids/);
  assert.match(src, /id=\{solidsId\} hidden=\{shouldCollapseSolids && !expanded\}/);
});
