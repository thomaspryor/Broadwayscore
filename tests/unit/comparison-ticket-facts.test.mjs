// BRO-10279: each Compare value comes from its own production.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { rushOffer, lotterySentence, comparisonCopy, offerText, closingRowLabel, comparisonListLinks, isGenreTag } = require('../../scripts/lib/comparison-ticket-facts');

const show = (title, symbol, price) => ({ title, symbol, price });

test('unequal prices are each quoted against their own show, in both orders', () => {
  const h = show('Hamilton', '$', 10);
  const l = show('The Lion King', '$', 60);
  assert.match(lotterySentence(h, l), /^Hamilton has a \$10 lottery and The Lion King has a \$60 lottery\./);
  assert.match(lotterySentence(l, h), /^The Lion King has a \$60 lottery and Hamilton has a \$10 lottery\./);
});

test('equal, one-sided and missing', () => {
  assert.match(lotterySentence(show('A', '$', 10), show('B', '$', 10)), /^Both shows offer \$10/);
  assert.equal(lotterySentence(show('A', '$', 10), show('B', '$')), 'A has a $10 lottery for discounted tickets.');
  assert.equal(lotterySentence(show('A', '$'), show('B', '£', 25)), 'B has a £25 lottery for discounted tickets.');
  assert.equal(lotterySentence(show('A', '$'), show('B', '$')), null);
});

test('the same number in two currencies is not the same price', () => {
  const uk = show('Into the Woods', '£', 10);
  const us = show('Hamilton', '$', 10);
  assert.doesNotMatch(lotterySentence(uk, us), /Both shows offer/);
  assert.match(lotterySentence(us, uk), /Hamilton has a \$10 lottery and Into the Woods has a £10/);
});

test('a student price is named as such, never as a plain rush', () => {
  assert.deepEqual(rushOffer({ studentRush: { price: 30 } }), { price: 30, label: 'Student Rush' });
  assert.deepEqual(rushOffer({ digitalRush: { price: 40 }, studentRush: { price: 30 } }), { price: 40, label: 'Rush' });
  assert.equal(rushOffer(undefined), null);
});

test('copy names a market only when both shows share it', () => {
  assert.equal(comparisonCopy('A', 'B', 'Broadway', 'Broadway').title, 'A vs B: Which Broadway Show Is Better?');
  assert.match(comparisonCopy('A', 'B', 'West End', 'West End').description, /A and B in the West End\./);
  assert.match(comparisonCopy('A', 'B', 'Off-Broadway', 'Off-Broadway').intro, /^Which Off-Broadway show/);
  const mixed = comparisonCopy('A', 'B', 'West End', 'Broadway');
  for (const line of Object.values(mixed)) assert.doesNotMatch(line, /Broadway|West End/);
});

test('the route takes every value from these helpers and its own show', () => {
  const page = readFileSync(new URL('../../src/app/compare/[shows]/page.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(page, /const currency = currencyA|\{currency\}\{Math|, currency\)\}/);
  assert.doesNotMatch(page, /Which Broadway|on Broadway\. See|Broadway Show Comparison/);
  for (const side of ['A', 'B']) {
    assert.match(page, new RegExp(`<LotteryPill data=\\{lotteryRush${side}\\}[^/]*currency=\\{currency${side}\\}`));
    assert.match(page, new RegExp(`<RushPill data=\\{lotteryRush${side}\\}[^/]*currency=\\{currency${side}\\}`));
  }
  assert.match(page, /lotterySentence\(/);
});

test('each side of the route is paired with its own currency', () => {
  const page = readFileSync(new URL('../../src/app/compare/[shows]/page.tsx', import.meta.url), 'utf8');
  for (const side of ['A', 'B']) {
    assert.match(page, new RegExp(`title: show${side}\\.title, symbol: currency${side}, price: openLotteryPrice\\(lotteryRush${side}\\)`));
    assert.match(page, new RegExp(`const currency${side} = getCurrencySymbol\\(show${side}\\.category, show${side}\\.venue\\)`));
    assert.match(page, new RegExp(`formatMoney\\(grosses${side}\\.thisWeek\\.gross, currency${side}\\)`));
    assert.match(page, new RegExp(`formatMoney\\(grosses${side}\\.allTime\\.gross, currency${side}\\)`));
  }
});

test('an offer without a price never prints a bare currency sign (BRO-10287)', () => {
  assert.equal(offerText('$', 30, 'Student Rush'), '$30 Student Rush');
  for (const none of [undefined, null, NaN]) assert.equal(offerText('$', none, 'Student Rush'), 'Student Rush');
  const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
  assert.doesNotMatch(read('src/app/compare/[shows]/page.tsx'), /\{currency\w*\}\{(rush|sortedLinks)/);
  assert.doesNotMatch(read('src/components/LotteryRushCard.tsx'), /price=\{`/);
});

test('a closing date still ahead is not labelled Closed (BRO-10287)', () => {
  const s = (closingDate) => ({ closingDate, today: '2026-12-30' });
  assert.equal(closingRowLabel([s('2026-06-21'), s(null)]), 'Closed');
  assert.equal(closingRowLabel([s('2027-01-03'), s(null)]), 'Closes');
  assert.equal(closingRowLabel([s('2026-12-30'), s('2027-01-03')]), 'Closes');
  assert.equal(closingRowLabel([s('2026-06-21'), s('2027-01-03')]), 'Closing');
});

test('list links follow the pair market and point at real browse pages (BRO-10287)', () => {
  assert.deepEqual(comparisonListLinks('West End', 'West End').map((l) => l.label), ['West End Shows', 'Best West End Musicals']);
  assert.equal(comparisonListLinks('Broadway', 'Broadway')[0].label, 'Best Broadway Shows');
  assert.equal(comparisonListLinks('West End', 'Broadway')[0].label, 'Best Broadway Shows');
  const config = readFileSync(new URL('../../src/config/browse-pages.ts', import.meta.url), 'utf8');
  for (const m of ['Broadway', 'West End', 'Off-West End', 'Off-Broadway']) {
    for (const { href } of comparisonListLinks(m, m)) {
      if (href.startsWith('/browse/')) assert.ok(config.includes(`slug: '${href.slice(8)}'`), href);
    }
  }
});

test('the Genre row holds genres, not deals, awards or status (BRO-10287)', () => {
  const tags = ['Musical', 'lottery', 'rush', 'tony-winner', 'accessible', 'iconic', 'upcoming', '2023-2024-season', 'fantasy', 'hip-hop'];
  assert.deepEqual(tags.filter(isGenreTag), ['fantasy', 'hip-hop']);
});
