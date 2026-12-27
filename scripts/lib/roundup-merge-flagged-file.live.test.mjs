// LIVE-DATA-LANE: reads data/shows.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101); split out of roundup-merge-flagged-file.test.mjs by BRO-8815.
// BRO-7293 class guard: a new review from an outlet that reviewed an EARLIER production must
// not be swallowed by that outlet's flagged file (Cititour / Brian Scott Lipton, Here There Are Blueberries).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { skipUnlessData } from './core-data-present.mjs';

const require = createRequire(import.meta.url);
const { findMatchingReviewFile, isFlaggedForRoundupMerge, uniqueReviewFilename } = require('./review-file-match.js');
const { getFoundOutletIds, getFlaggedOnlyOutletIds } = require('./found-outlet-ids.js');
const { claimsOutletCoverage, addClaimedOutletIds } = require('./outlet-coverage-claim.js');
const { shouldAutoClearDatelessRevival, bwwExcerptContradictsText } = require('./wrong-production-autoclear.js');

const SHOW = 'fixture-show-2026';
const OLD = 'cititour--brian-scott-lipton.json';
const oldText = 'Lipton writes about the intimate staging now at New York Theatre Workshop. '.repeat(12);

function makeDir() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7293-'));
  fs.mkdirSync(path.join(base, SHOW));
  fs.writeFileSync(path.join(base, SHOW, OLD), JSON.stringify({
    showId: SHOW, outletId: 'cititour', outlet: 'Cititour', criticName: 'Brian Scott Lipton',
    url: 'https://cititour.com/NYC_Broadway/Show/1232', wrongProduction: true,
    wrongProductionReason: 'dateless-revival', wrongProductionNote: 'Dateless revival guard: x', fullText: oldText,
  }));
  return base;
}

test('merge-aggregator-excerpts findMatchingReviewFile skips wrongProduction/wrongShow files', { skip: skipUnlessData('data/shows.json') }, () => {
  const { findMatchingReviewFile: agg } = require('../merge-aggregator-excerpts.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7303b-'));
  const rev = { outletId: 'cititour', criticName: 'Brian Scott Lipton' };
  for (const flag of ['wrongProduction', 'wrongShow']) {
    fs.rmSync(dir, { recursive: true }); fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'cititour--brian-scott-lipton.json'), JSON.stringify({ outletId: 'cititour', criticName: 'Brian Scott Lipton', [flag]: true }));
    assert.equal(agg(dir, rev), null, `${flag} file must not match`);
    fs.writeFileSync(path.join(dir, 'cititour--brian-scott-lipton-2.json'), JSON.stringify({ outletId: 'cititour', criticName: 'Brian Scott Lipton' }));
    assert.ok(agg(dir, rev) && agg(dir, rev).filePath.endsWith('-2.json'), 'clean sibling still matches');
  }
});
