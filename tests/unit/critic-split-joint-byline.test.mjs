// BRO-8217 class guard: a joint credit of known critics must never be reported as a split of either author
// (cards BRO-7222/7855/8143 each hand-patched one such pair after the live gate failed). Pure synthetic input.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildPages, findSplitPairs } = require('../../scripts/audit-critic-splits.js');

const rv = (criticName, outlet = 'The Times', n = 1) => Array.from({ length: n }, () => ({ criticName, outlet }));
const keys = (reviews) => findSplitPairs(buildPages(reviews), { distinct: new Set() }).map(p => p.key);

test('joint byline of two known critics yields no split pair', () => {
  const reviews = [...rv('Jane Edwardes', 'Sunday Times', 18), ...rv('Thomas W. Hodgkinson', 'Sunday Times', 4), ...rv('Jane Edwardes, Thomas W Hodgkinson')];
  assert.deepEqual(keys(reviews).filter(k => k.includes('hodgkinson') || k.includes('edwardes')), []);
});

test('"and" and "&" joint credits are also recognised', () => {
  const reviews = [...rv('Dan Dinero', 'X', 5), ...rv('Molly Marinik', 'X', 5), ...rv('Dan Dinero & Molly Marinik', 'X')];
  assert.deepEqual(keys(reviews), []);
});

test('garbled tail with an unknown part stays reported', () => {
  const reviews = [...rv('Rick Mauch', 'X', 20), ...rv('Rick Mauch and Photo by Matthew Murphy', 'X')];
  assert.ok(keys(reviews).length > 0);
});

test('a genuine typo still reports', () => {
  const reviews = [...rv('Marilyn Stasio', 'Variety', 20), ...rv('Marylin Stasio', 'Variety')];
  assert.ok(keys(reviews).length > 0);
});

test('slash joint credit is recognised; Anderson / "Jr." names are not split', () => {
  assert.deepEqual(keys([...rv('Sara Holdren', 'X', 5), ...rv('Jackson McHenry', 'X', 5), ...rv('Sara Holdren/Jackson McHenry', 'X')]), []);
  const { jointParts } = require('../../scripts/audit-critic-splits.js');
  assert.equal(jointParts('Jason Anderson'), null);
  assert.equal(jointParts('Peter Marks, Jr.'), null);
});

// BRO-8217 v2: the joint credits that still turned the live gate red after the rule above
// (BRO-7855 Times combined credits, BRO-9034 "Two Sues on the Aisle"). Real bylines.
test('a co-author without a page of their own still makes a joint credit (and/& only)', () => {
  assert.deepEqual(keys([...rv('Sue Weston', 'Jewish Voice', 6), ...rv('Susie Rosenbluth and Sue Weston', 'Jewish Voice')]), []);
  assert.deepEqual(keys([...rv('Sara Holdren', 'Vulture', 20), ...rv('Sara Holdren and Jesse David Fox', 'Vulture', 2)]), []);
});

test('a combined credit that is a subset of another combined credit is not a split', () => {
  const reviews = [...rv('Jane Edwardes', 'Sunday Times', 18), ...rv('Thomas W. Hodgkinson', 'Sunday Times', 4),
    ...rv('Jane Edwardes, Thomas W Hodgkinson', 'Sunday Times', 2), ...rv('David Dougill, Jane Edwardes, Thomas W Hodgkinson', 'Sunday Times')];
  assert.deepEqual(keys(reviews), []);
});

test('three-name comma credit with an unknown co-author is joint; two-part "Name, Outlet" tail is not', () => {
  assert.deepEqual(keys([...rv('Thomas W. Hodgkinson', 'Sunday Times', 4), ...rv('David Dougill, Jane Edwardes, Thomas W Hodgkinson', 'Sunday Times')]), []);
  assert.ok(keys([...rv('Leslie Katz', 'Bay City News', 6), ...rv('Leslie Katz, Bay City News', 'Bay City News', 2)]).length > 0);
});

test('fragments that are not names stay reported for a human', () => {
  assert.ok(keys([...rv('Libby Purves', 'X', 80), ...rv('Libby Purves and Friends', 'X', 6)]).length > 0, 'one-word part');
  assert.ok(keys([...rv('Sue Weston', 'X', 6), ...rv('Sue Weston and Susan', 'X')]).length > 0, 'truncated co-author');
  assert.ok(keys([...rv('Rick Mauch', 'X', 20), ...rv('Rick Mauch and Photo by Matthew Murphy and Evan Zimmerman', 'X')]).length > 0);
  // a co-author part that is an outlet name is a "Name and Outlet" tail, not a person
  assert.ok(keys([...rv('Jane Doe', 'Stage Door', 10), ...rv('Jane Doe and Stage Door', 'Stage Door')]).length > 0);
});

// BRO-8217 ship-check (Codex): the daily auto-alias step writes every 'merge' with no human.
test('a two-name comma co-credit is never a merge; "Name, Outlet" tail still is', () => {
  const pairs = (reviews) => findSplitPairs(buildPages(reviews), { distinct: new Set() });
  const co = pairs([...rv('Sara Holdren', 'Vulture', 20), ...rv('Sara Holdren, Jesse David Fox', 'Vulture')]);
  assert.ok(co.length > 0 && co.every(p => p.verdict === 'review'), JSON.stringify(co.map(p => p.verdict)));
  const tail = pairs([...rv('Leslie Katz', 'X', 20), ...rv('Leslie Katz, Bay City News', 'X')]);
  assert.ok(tail.some(p => p.verdict === 'merge'), JSON.stringify(tail.map(p => p.verdict)));
});

test('the subset rule does not swallow a combined credit with a non-name part', () => {
  const reviews = [...rv('Jane Edwardes', 'T', 5), ...rv('Jane Edwardes, Thomas W Hodgkinson', 'T', 2),
    ...rv('Jane Edwardes, Thomas W Hodgkinson, Photo by Matthew Murphy', 'T')];
  assert.ok(keys(reviews).some(k => k.includes('photo')), JSON.stringify(keys(reviews)));
});
