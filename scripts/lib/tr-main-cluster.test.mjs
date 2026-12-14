/**
 * BRO-9310: Theatre Record's 2012-13 issues filed other productions' reviews
 * under 2013 West End shows. Raw and default modes read every review in the
 * whole issue and keep those that name our show, so a review of The Hothouse
 * or London Wall that mentions Passion Play in passing, thousands of lines
 * away from Passion Play's own reviews, was kept (diagnostic run 49305653709:
 * Passion Play's run sat at lines 484-1814, the strays at 2738-11699; Stephen
 * Ward's run at 11290-12326, two panto reviews at 15117-15195).
 *
 * Synthetic issue text below: outlet, date, critic, prose (no real review text).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseDefaultPdfReviews, parseRawPdfReviews, keepMainCluster } = require('./tr-pdf-parse.js');

const prose = (about) => [
  `Mike Poulton's revival of ${about} at the Duke of York's is a handsome`,
  'production that rewards patience. The cast are in fine form, the design is',
  'spare and the direction keeps the long evening moving with real confidence.',
  'It is a production that will divide opinion but it held the house tonight.',
];
const review = (outlet, date, critic, about) => [outlet, date, critic, '', ...prose(about), ''];
const filler = (n) => Array(n).fill('');

function issue() {
  return [
    ...filler(20),
    ...review('GUARDIAN', '8.5.13', 'Michael Billington', 'Passion Play'),
    ...review('DAILY TELEGRAPH', '8.5.13', 'Charles Spencer', 'Passion Play'),
    ...review('EVENING STANDARD', '8.5.13', 'Henry Hitchings', 'Passion Play'),
    ...review('OBSERVER', '12.5.13', 'Kate Kellaway', 'Passion Play'),
    ...filler(1500),
    // Another production's review that mentions ours in passing.
    ...review('SCOTSMAN', '16.5.13', 'Joyce McMillan', 'Pantani, not the Passion Play everyone saw last week,'),
    ...filler(30),
  ].join('\n');
}

test('BRO-9310: default mode drops a title-matched review far from the production run', () => {
  const out = parseDefaultPdfReviews(issue(), 'Passion Play');
  assert.deepEqual(out.map(r => r.date), ['8.5.13', '8.5.13', '8.5.13', '12.5.13']);
});

test('BRO-9310: raw mode drops the same stray review', () => {
  const out = parseRawPdfReviews(issue(), 'Passion Play');
  assert.ok(out.length >= 3, `expected the run's reviews, got ${out.length}`);
  assert.ok(!out.some(r => r.date === '16.5.13'), 'stray Scotsman review kept');
});

test('BRO-9310: keepMainCluster leaves ambiguous or small sets alone', () => {
  const r = (line, end = line + 20) => ({ line, end });
  // Fewer than 3 placed reviews: nothing to judge.
  assert.equal(keepMainCluster([r(10), r(5000)]).length, 2);
  // Two runs of equal size: cannot tell which is ours.
  assert.equal(keepMainCluster([r(10), r(40), r(70), r(5000), r(5030), r(5060)]).length, 6);
  // One run: everything kept.
  assert.equal(keepMainCluster([r(10), r(200), r(500)]).length, 3);
  // A long review's end, not its header, measures the gap to the next one.
  assert.equal(keepMainCluster([r(10, 600), r(900), r(950), r(4000)]).length, 3);
  // Reviews without a line number always pass.
  assert.equal(keepMainCluster([r(10), r(40), r(70), r(5000), { outlet: 'x' }]).length, 4);
});

test('BRO-9310: keepMainCluster never cuts a sizeable or owned second block', () => {
  const r = (line, extra = {}) => ({ line, end: line + 20, ...extra });
  // 6 here and 4 there: a production printed in two places keeps all 10.
  const split = [r(10), r(40), r(70), r(100), r(130), r(160), r(3000), r(3030), r(3060), r(3090)];
  assert.equal(keepMainCluster(split).length, 10);
  // A small block under our own production heading is kept beside a bigger stray run.
  const owned = [r(10, { owned: true }), r(5000), r(5030), r(5060), r(5090), r(5120)];
  assert.equal(keepMainCluster(owned).length, 6);
  // A lone unowned stray beside a run of 4 still goes.
  assert.equal(keepMainCluster([r(10), r(40), r(70), r(100), r(5000)]).length, 4);
});

test('BRO-9310: a cut production header does not stretch a review across the gap', () => {
  // Our last review runs into another production's info page and its long
  // cast list; the cut drops those lines, so they must not bridge to the stray.
  const castList = Array.from({ length: 600 }, (_, k) => `Actor Number${k} ........ Role ${k}`);
  const text = [
    ...review('GUARDIAN', '8.5.13', 'Michael Billington', 'Passion Play'),
    ...review('DAILY TELEGRAPH', '8.5.13', 'Charles Spencer', 'Passion Play'),
    ...review('EVENING STANDARD', '8.5.13', 'Henry Hitchings', 'Passion Play'),
    'THE HOTHOUSE',
    'Previews / Opens   Press night   Closes',
    ...castList,
    ...review('SCOTSMAN', '16.5.13', 'Joyce McMillan', 'Pantani, not the Passion Play everyone saw last week,'),
  ].join('\n');
  const out = parseRawPdfReviews(text, 'Passion Play');
  assert.ok(out.length >= 3, `expected the run's reviews, got ${out.length}`);
  assert.ok(!out.some(r => r.date === '16.5.13'), 'stray kept: the cut header bridged the gap');
});
