#!/usr/bin/env node
'use strict';
require('./lib/refuse-under-bare-node-test.js'); // BRO-7984: exits 0 if the node --test runner picked this file up
// BRO-8524 class guard: a Show Score tile citing a review another show already holds is a miscitation.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { miscitationOwner, articleMiscitationOwner } = require('./lib/show-score-miscitation');

const shows = new Map([
  ['the-fear-of-13-2026', { id: 'the-fear-of-13-2026', title: 'The Fear of 13' }],
  ['beaches-2026', { id: 'beaches-2026', title: 'Beaches' }],
  ['the-fear-of-13-2019', { id: 'the-fear-of-13-2019', title: 'Fear of 13' }],
]);
const me = shows.get('the-fear-of-13-2026');
assert.strictEqual(miscitationOwner(me, [{ showId: 'beaches-2026', blocking: true }], shows), 'beaches-2026', 'different-title live owner');
assert.strictEqual(miscitationOwner(me, [{ showId: 'beaches-2026', blocking: false }], shows), null, 'flagged copy is not an owner');
assert.strictEqual(miscitationOwner(me, [{ showId: 'the-fear-of-13-2019', blocking: true }], shows), null, 'same-title sibling is a prior run, not a miscitation');
assert.strictEqual(miscitationOwner(me, [{ showId: 'beaches-2026', blocking: true, splitGroup: 'g1' }], shows), null, 'split-article sibling is not a miscitation');
assert.strictEqual(miscitationOwner(me, [{ showId: 'beaches-2026', blocking: true, splitShows: ['the-fear-of-13-2026'] }], shows), null);
assert.strictEqual(miscitationOwner(me, [], shows), null);
assert.strictEqual(miscitationOwner(me, [{ showId: 'unknown', blocking: true }], shows), null);

const src = fs.readFileSync(path.join(__dirname, 'audit-show-review-gap.js'), 'utf8');
assert.ok(/miscitationOwner\(show, findCrossShowOwners\(/.test(src), 'audit must apply the miscitation rule to Show Score tiles');
assert.ok(/show-score-cited-for-other-show/.test(src), 'audit must tag the tile priorRun source');
// Article level (BRO-8524): la-cage-aux-folles-regional-2026 (San Francisco) cited the Encores!
// City Center roundup's 7 reviews as missing; all were live under the Encores row.
const arts = new Map([
  ['la-cage-sf', { id: 'la-cage-sf', title: 'La Cage aux Folles' }],
  ['encores-la-cage', { id: 'encores-la-cage', title: 'Encores! La Cage Aux Folles' }],
  ['la-cage-2010', { id: 'la-cage-2010', title: 'La Cage aux Folles' }],
  ['other', { id: 'other', title: 'Something Else' }],
]);
const sf = arts.get('la-cage-sf');
const U = ['https://a.example/r1', 'https://b.example/r2', 'https://c.example/r3', 'https://d.example/r4'];
const ownedBy = (map) => (u) => (map[u] || []).map((showId) => ({ showId, blocking: true }));
const none = () => false;
const allEncores = ownedBy(Object.fromEntries(U.map((u) => [u, ['encores-la-cage']])));
assert.deepStrictEqual(articleMiscitationOwner(sf, U, allEncores, none, arts), { ownerId: 'encores-la-cage', owned: 4, total: 4 }, 'all URLs live under one different-title show');
assert.strictEqual(articleMiscitationOwner(sf, U, ownedBy({ [U[0]]: ['encores-la-cage'] }), none, arts), null, 'one of four owned elsewhere: the rest may be real gaps');
assert.strictEqual(articleMiscitationOwner(sf, U, ownedBy({ [U[0]]: ['encores-la-cage'], [U[1]]: ['encores-la-cage'] }), none, arts), null, 'half owned is not enough: the rest may be real gaps');
assert.strictEqual(articleMiscitationOwner(sf, U.slice(0, 1), ownedBy({ [U[0]]: ['encores-la-cage'] }), none, arts), null, 'a single cited URL is too thin to call the article another show\'s');
assert.strictEqual(articleMiscitationOwner(sf, U, ownedBy(Object.fromEntries(U.map((u) => [u, ['encores-la-cage', 'other']]))), none, arts), null, 'every URL held live by two different-title shows: contested, keep');
assert.strictEqual(articleMiscitationOwner(sf, U, allEncores, (u) => u === U[3], arts), null, 'this show already holds one of its URLs: the article is ours');
assert.strictEqual(articleMiscitationOwner(sf, U, ownedBy({ [U[0]]: ['encores-la-cage'], [U[1]]: ['encores-la-cage'], [U[2]]: ['other'] }), none, arts), null, 'two competing owners: undecided, keep');
assert.strictEqual(articleMiscitationOwner(sf, U, ownedBy(Object.fromEntries(U.map((u) => [u, ['la-cage-2010']]))), none, arts), null, 'same-title row is a prior run, judged by the date guards instead');
assert.strictEqual(articleMiscitationOwner(sf, U, (u) => [{ showId: 'encores-la-cage', blocking: false }], none, arts), null, 'flagged copies do not own');
assert.strictEqual(articleMiscitationOwner(sf, [], allEncores, none, arts), null, 'empty article');
assert.ok(/articleMiscitationOwner\(show, extracted\.urls/.test(src), 'audit must apply the article-level miscitation rule to aggregator articles');
assert.ok(/'live-under-other-show'/.test(src), 'SERP census must reject URLs live under a different-title show');
console.log('show-score-miscitation: all assertions passed');
