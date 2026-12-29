// BRO-10279: each Compare value comes from its own production.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { lotteryOffer, rushOffer, lotterySentence, comparisonCopy } = require('../../scripts/lib/comparison-ticket-facts');

const show = (title, symbol, price) => ({ title, symbol, data: price == null ? undefined : { lottery: { price } } });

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

test('a special or student price is named as such, never as a plain lottery or rush', () => {
  assert.deepEqual(lotteryOffer({ specialLottery: { price: 30 } }), { price: 30, label: 'Special' });
  assert.equal(lotterySentence({ title: 'A', symbol: '$', data: { specialLottery: { price: 30 } } }, show('B', '$')), null);
  assert.deepEqual(rushOffer({ studentRush: { price: 30 } }), { price: 30, label: 'Student Rush' });
  assert.deepEqual(rushOffer({ digitalRush: { price: 40 }, studentRush: { price: 30 } }), { price: 40, label: 'Rush' });
  assert.equal(lotteryOffer(undefined), null);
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
    assert.match(page, new RegExp(`title: show${side}\\.title, symbol: currency${side}, data: lotteryRush${side}`));
    assert.match(page, new RegExp(`const currency${side} = getCurrencySymbol\\(show${side}\\.category, show${side}\\.venue\\)`));
    assert.match(page, new RegExp(`formatMoney\\(grosses${side}\\.thisWeek\\.gross, currency${side}\\)`));
    assert.match(page, new RegExp(`formatMoney\\(grosses${side}\\.allTime\\.gross, currency${side}\\)`));
  }
});
