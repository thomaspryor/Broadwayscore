#!/usr/bin/env node
'use strict';
require('./lib/refuse-under-bare-node-test.js'); // BRO-7984: exits 0 if the node --test runner picked this file up
// BRO-8524 class guard: a Show Score tile citing a review another show already holds is a miscitation.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { miscitationOwner } = require('./lib/show-score-miscitation');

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
console.log('show-score-miscitation: all assertions passed');
