#!/usr/bin/env node
'use strict';
require('./lib/refuse-under-bare-node-test.js'); // BRO-7984: exits 0 if the node --test runner picked this file up
// BRO-8524 class guard: a BWW roundup URL is stored on one show, in its own market.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { roundupUrlConflict, auditRoundupOwners } = require('./lib/bww-roundup-owner-guard');
const { aggregatorArticleConflict } = require('./lib/bww-roundup-owner-guard');
const { persistBwwRoundupUrlIfMissing } = require('./lib/bww-roundup-persistence');

const BWAY = 'https://www.broadwayworld.com/article/Review-Roundup-ITS-A-WONDERFUL-LIFE-A-LIVE-RADIO-PLAY-on-Broadway-20261123';
const shows = () => [
  { id: 'wl-bway', category: 'broadway', bwwRoundupUrl: BWAY },
  { id: 'wl-london', category: 'off-west-end', market: 'west-end' },
  { id: 'other-ny', category: 'off-broadway' },
];
assert.strictEqual(roundupUrlConflict('wl-london', BWAY.toLowerCase(), shows()), 'held-by:wl-bway', 'URL held by another show (case-insensitive)');
assert.ok(/^market-mismatch/.test(roundupUrlConflict('wl-london', 'https://www.broadwayworld.com/article/Review-Roundup-X-on-Broadway-1', [{ id: 'wl-london', category: 'off-west-end' }])), 'Broadway URL on a London show');
assert.ok(/^market-mismatch/.test(roundupUrlConflict('other-ny', 'https://www.broadwayworld.com/article/Review-Roundup-X-in-London-1', shows())), 'London URL on a New York show');
assert.strictEqual(roundupUrlConflict('other-ny', 'https://www.broadwayworld.com/article/Review-Roundup-Y-off-Broadway-2', shows()), null, 'a clean write passes');
assert.strictEqual(roundupUrlConflict('wl-bway', BWAY, shows()), null, 'the owner keeps its own URL');

// The write path: persistBwwRoundupUrlIfMissing must refuse and not save.
let saved = 0;
const data = { shows: shows() };
const wrote = persistBwwRoundupUrlIfMissing('wl-london', BWAY, { loadShows: () => data, saveShows: () => { saved++; } });
assert.strictEqual(wrote, false, 'persist refuses a roundup another show holds');
assert.strictEqual(saved, 0);
assert.strictEqual(data.shows[1].bwwRoundupUrl, undefined);
const ok = persistBwwRoundupUrlIfMissing('other-ny', 'https://www.broadwayworld.com/article/Review-Roundup-Y-off-Broadway-2', { loadShows: () => data, saveShows: () => { saved++; } });
assert.strictEqual(ok, true, 'a legitimate write still lands');

// Real data (core data present): no roundup is stored on two shows or in the wrong market.
const sp = path.join(__dirname, '..', 'data', 'shows.json');
if (fs.existsSync(sp)) {
  const raw = JSON.parse(fs.readFileSync(sp, 'utf8'));
  const hits = auditRoundupOwners(Array.isArray(raw) ? raw : raw.shows);
  console.log(`real data: ${hits.length} misplaced bwwRoundupUrl(s)`);
  for (const h of hits) console.log(`  ${h.showId}: ${h.why}`);
  if (process.env.BWW_ROUNDUP_OWNER_STRICT === '1') assert.strictEqual(hits.length, 0, 'misplaced bwwRoundupUrl in shows.json');
}
console.log('bww roundup owner guard: ok');

// Gap-audit article discovery: Playbill Verdict is US-only, and a roundup slug names its market.
const PV = 'https://playbill.com/article/read-the-reviews-for-its-a-wonderful-life-on-broadway';
assert.strictEqual(aggregatorArticleConflict({ id: 'wl-london', category: 'off-west-end' }, PV), 'playbill-verdict-is-us-only', 'Broadway Verdict on a London show');
assert.strictEqual(aggregatorArticleConflict({ id: 'wl-bway', category: 'broadway' }, PV), null, 'Broadway show keeps its Verdict');
assert.ok(/^market-mismatch/.test(aggregatorArticleConflict({ id: 'wl-london', category: 'west-end' }, BWAY)), 'Broadway roundup on a London show');
assert.strictEqual(aggregatorArticleConflict({ id: 'x', category: 'west-end' }, 'https://www.broadwayworld.com/article/Review-Roundup-X-in-London-1'), null, 'London roundup on a London show');
// Review warnings (BRO-8524): only Verdict slugs are dropped for UK shows, and a title ending in "west-end" is not a market suffix.
assert.strictEqual(aggregatorArticleConflict({ id: 'x', category: 'west-end' }, 'https://playbill.com/article/news-about-a-london-transfer'), null, 'a non-Verdict Playbill article is not dropped');
assert.strictEqual(require('./lib/bww-roundup-owner-guard').urlMarket('https://www.broadwayworld.com/article/Review-Roundup-Tales-of-the-West-End'), null, 'bare west-end title is not a market');
assert.strictEqual(require('./lib/bww-roundup-owner-guard').urlMarket('https://www.broadwayworld.com/article/Review-Roundup-X-in-the-West-End-1'), 'uk', 'real UK suffix still read');
console.log('aggregator article market guard ok');
