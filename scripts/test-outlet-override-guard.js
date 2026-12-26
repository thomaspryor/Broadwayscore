#!/usr/bin/env node
'use strict';
require('./lib/refuse-under-bare-node-test.js'); // BRO-7984: exits 0 if the node --test runner picked this file up
// BRO-8524 class guard: ingest-urls must refuse an unregistered outlet override.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { checkOutletOverride, isRegisteredOutletId } = require('./lib/outlet-override-guard');

const reg = { outlets: { nytimes: {}, vulture: {} } };
assert.strictEqual(checkOutletOverride(undefined, 'u', reg).ok, true, 'no override is fine');
assert.strictEqual(checkOutletOverride('nytimes', 'u', reg).ok, true, 'registered id passes');
const fake = (o) => () => o;
const reg2 = { outlets: { thestage: { domain: 'thestage.co.uk' }, thestagesofmn: { domain: 'thestagesofmn.com' }, observer: {} } };
const mm = checkOutletOverride('thestage', 'https://thestagesofmn.com/a', reg2, fake({ outletId: 'thestagesofmn' }));
assert.strictEqual(mm.ok, false, 'registered override naming the wrong outlet is refused');
assert.strictEqual(checkOutletOverride('thestagesofmn', 'https://thestagesofmn.com/a', reg2, fake({ outletId: 'thestagesofmn' })).ok, true);
assert.strictEqual(checkOutletOverride('observer', 'https://www.theguardian.com/x', reg2, fake({ outletId: 'guardian' })).ok, true, 'trusted pair');
assert.strictEqual(checkOutletOverride('thestage', 'https://unknownblog.com/a', reg2, fake(null)).ok, true, 'unresolvable host is not a contradiction');
const bad = checkOutletOverride('thestagesofmn', 'https://x/y', reg);
assert.strictEqual(bad.ok, false, 'unregistered id refused');
assert.ok(/thestagesofmn/.test(bad.reason));
assert.strictEqual(isRegisteredOutletId('toString', reg), false, 'prototype keys are not outlets');

// Wiring: ingest-urls must call the guard and skip (continue) on refusal, never just warn.
const src = fs.readFileSync(path.join(__dirname, 'ingest-urls.js'), 'utf8');
const i = src.indexOf('checkOutletOverride(outletOverride');
assert.ok(i > 0, 'ingest-urls.js must call checkOutletOverride');
const block = src.slice(i, i + 500);
assert.ok(/results\.failed\+\+;\s*continue;/.test(block), 'ingest-urls.js must skip a refused override');

// Real registry + real resolver (no fake): wire copy, Guardian family, shared-domain editions, wrong claim.
const real = (o, u) => checkOutletOverride(o, u).ok;
assert.strictEqual(real('ap', 'https://www.nytimes.com/2024/a'), true, 'AP wire copy on a partner host');
assert.strictEqual(real('guardian', 'https://observer.co.uk/x'), true, 'guardian family, reverse pair');
assert.strictEqual(real('observer', 'https://www.theguardian.com/x'), true, 'observer on guardian host');
assert.strictEqual(real('timeout-london', 'https://www.timeout.com/london/x'), true, 'shared-domain edition');
assert.strictEqual(real('nytimes', 'https://www.nytimes.com/x'), true);
assert.strictEqual(real('thestage', 'https://www.thestagesofmn.com/x'), false, 'purple-rain class: override names the wrong outlet');

// Real registry: a known outlet resolves, a bogus one does not.
assert.strictEqual(isRegisteredOutletId('definitely-not-an-outlet'), false);
console.log('outlet-override-guard: all assertions passed');
