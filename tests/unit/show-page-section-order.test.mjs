// Owner-chosen section order on the show page (2026-12-09):
//   Audience > Showtimes > Awards > Profitability > Box Office > Where it ranks >
//   Theater > Seating > FAQ > Discount tickets.
// Checks both the jump anchors and the components they mark, so moving a card
// without its anchor (or the reverse) fails too. In-card "jump" links that point
// at a neighbouring section must point the right way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = new URL('../../', import.meta.url).pathname;
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const below = read('src/components/show-page/ShowPageBelowFold.tsx');
const anchors = [...below.matchAll(/<div id="([\w-]+)" className="scroll-mt-20" \/>/g)].map((m) => m[1]);

// Each section: its anchor and the component(s) that render it.
const SECTIONS = [
  ['audience', '<AudienceBuzzCard'],
  ['showtimes', '<ShowtimesCard'],
  ['awards', '<AwardsCard'],
  ['commercial', '<BizBuzzCard'],
  ['box-office', '<BoxOfficeScorecard'],
  ['where-it-ranks', '<WhereItRanks'],
  ['theater-scorecard', '<TheaterScorecardCard'],
  ['seating-scorecard', '<SeatingGuidanceCard'],
  [null, '<ShowFAQSection'],
  ['discount-tickets', null],
];

function pos(needle) {
  const i = below.indexOf(needle);
  assert.ok(i >= 0, `${needle} not found in ShowPageBelowFold.tsx`);
  assert.equal(below.indexOf(needle, i + 1), -1, `${needle} appears more than once`);
  return i;
}

test('sections render in the owner-chosen order (anchors and components)', () => {
  let last = -1;
  let lastName = '(start)';
  for (const [anchor, comp] of SECTIONS) {
    const name = anchor || comp;
    const points = [];
    if (anchor) points.push(pos(`<div id="${anchor}" className="scroll-mt-20" />`));
    if (comp) points.push(pos(comp));
    const start = Math.min(...points);
    assert.ok(start > last, `${name} should come after ${lastName}`);
    last = Math.max(...points);
    lastName = name;
  }
});

test('Showtimes is the very next section after Audience', () => {
  assert.equal(anchors.indexOf('showtimes'), anchors.indexOf('audience') + 1, anchors.join(' > '));
});

test('in-card jump links point the right way', () => {
  const box = read('src/components/BoxOfficeScorecard.tsx');
  const m = box.match(/href="#commercial"[^>]*>[^<]*?([↑↓])</);
  if (!m) return; // link removed: nothing to check
  const commercialFirst = anchors.indexOf('commercial') < anchors.indexOf('box-office');
  assert.equal(m[1], commercialFirst ? '↑' : '↓', 'Box Office → Profitability arrow must match the section order');
});
