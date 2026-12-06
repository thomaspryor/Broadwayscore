#!/usr/bin/env node
'use strict';
require('./lib/refuse-under-bare-node-test.js'); // BRO-7984: exits 0 if the node --test runner picked this file up
// BRO-8524 class guard: the gap audit's URL identity folds slug rewrites of one Evening Standard article.
const assert = require('assert');
const { gapUrlIdentity } = require('./audit-show-review-gap');

const cited = 'https://www.standard.co.uk/culture/theatre/it-s-a-wonderful-life-at-jermyn-st-theatre-review-b1306499.html';
const held = 'https://www.standard.co.uk/culture/theatre/its-a-wonderful-life-jermyn-street-theatre-review-b1306499.html';
assert.strictEqual(gapUrlIdentity(cited), gapUrlIdentity(held), 'same Standard article id, different slug');
assert.notStrictEqual(gapUrlIdentity(cited), gapUrlIdentity(held.replace('b1306499', 'b1306500')), 'different article id stays distinct');
assert.notStrictEqual(gapUrlIdentity('https://example.com/a-b1.html'), gapUrlIdentity('https://example.com/c-b1.html'), 'other hosts untouched');
assert.strictEqual(gapUrlIdentity('http://www.Example.com/x/'), 'example.com/x', 'existing normalization kept');
console.log('gap url identity: ok');
