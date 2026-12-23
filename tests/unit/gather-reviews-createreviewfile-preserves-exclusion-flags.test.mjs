// LIVE-DATA-LANE: reads data/shows.json (untracked core data); data/critic-registry.json (untracked core data); data/review-texts/__test-createreviewfile-816-9386 (untracked core data); +3 more. Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// Task #816 P1 follow-up (adversarial-review finding).
//
// createReviewFile()'s STALE-FLAG COLLISION GUARD only blocks a raw write
// when the incoming URL differs from the flagged file's URL — a same-URL
// re-ingestion, or one with no URL at all (the guard is skipped entirely
// when reviewData.url is falsy), reaches the raw fs.writeFileSync untouched
// and clobbers wrongProduction/wrongShow/duplicateOf plus the scored fields
// alongside it. This is gather-reviews.js's highest-traffic write site — the
// two BWW/LBO stub sites fixed earlier in #816 are gated by an outer
// fs.existsSync(filePath) check that makes them unreachable for this exact
// clobber shape. createReviewFile() now routes through safeWriteReview +
// preserveFlaggedFields like the rest of the #816 fix.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createReviewFile } = require('../../scripts/gather-reviews.js');

// test-data-write-guard-ok: writes a brand-new, never-colliding show dir
// (SHOW_ID below) under the real data/review-texts/ tree, not an existing
// tracked file — createReviewFile() resolves review-texts paths internally,
// so there's no injectable root to redirect to a tmp fixture. rm -rf'd in
// afterEach; the guard's true target (task #1662) is mutating EXISTING
// tracked content in place, which this pattern never does.
const REVIEW_TEXTS_DIR = path.join(process.cwd(), 'data', 'review-texts');
// process.pid-suffixed (ship-check finding, task #1662): a fixed literal
// here would let two concurrent runs of this file — parallel Claude
// sessions, or CI + a session, both exercising the real data/review-texts/
// tree — mkdir/write/rm-rf the SAME directory, which is a real race, not the
// "never-colliding" property the exemption comment above claims.
const SHOW_ID = `__test-createreviewfile-816-${process.pid}`;
const showDir = path.join(REVIEW_TEXTS_DIR, SHOW_ID);
const filePath = path.join(showDir, 'broadwayworld--some-critic.json');

function flaggedOnDisk() {
  return {
    showId: SHOW_ID,
    outletId: 'broadwayworld',
    outlet: 'BroadwayWorld',
    criticName: 'Some Critic',
    url: null,
    fullText: 'x'.repeat(2000),
    assignedScore: 60,
    contentTier: 'invalid',
    contentTierReason: 'Wrong production',
    wrongProduction: true,
    wrongProductionNote: 'Date guard: review predates this production',
  };
}

function withTempShowDir(fn) {
  fs.mkdirSync(showDir, { recursive: true });
  try {
    return fn();
  } finally {
    fs.rmSync(showDir, { recursive: true, force: true });
  }
}

test('createReviewFile does not clobber a wrongProduction-flagged file when the incoming write has no URL', () => {
  withTempShowDir(() => {
    fs.writeFileSync(filePath, JSON.stringify(flaggedOnDisk(), null, 2));

    // createReviewFile() always writes fullText:null for a fresh file by
    // design (reviewData.fullText is never read) — the protection under
    // test is safeWriteReview restoring the ON-DISK fullText because the
    // incoming write's fullText is empty, exactly as it would be for any
    // real re-ingestion through this function.
    const result = createReviewFile(SHOW_ID, {
      outletId: 'broadwayworld',
      outlet: 'BroadwayWorld',
      criticName: 'Some Critic',
      source: 'serp',
    });

    assert.equal(result, true);
    const after = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    assert.equal(after.wrongProduction, true, 'wrongProduction was dropped — the flagged review will re-enter reviews.json');
    assert.equal(after.contentTier, 'invalid', 'contentTier was downgraded away from its excluded state');
    assert.equal(after.fullText, flaggedOnDisk().fullText, 'scored fullText was lost');
  });
});

test('a brand-new file still gets created when nothing exists at the path', () => {
  withTempShowDir(() => {
    // createReviewFile() always writes fullText:null for a fresh file by
    // design ("let collect-review-texts.js scrape real fullText") — assert
    // on a field it does populate directly from reviewData.
    const result = createReviewFile(SHOW_ID, {
      outletId: 'broadwayworld',
      outlet: 'BroadwayWorld',
      criticName: 'Some Critic',
      bwwExcerpt: 'a brand new excerpt',
      source: 'serp',
    });
    assert.equal(result, true);
    const after = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    assert.equal(after.bwwExcerpt, 'a brand new excerpt');
  });
});

// BRO-9840: Show Score cited WAMC's old address under another critic (king-kong-2018).
test('createReviewFile keeps one review, and its byline, when an aggregator cites an address the outlet moved', () => {
  withTempShowDir(() => {
    const held = path.join(showDir, 'wamc--bob-goepfert.json');
    fs.writeFileSync(held, JSON.stringify({
      showId: SHOW_ID, outletId: 'wamc', outlet: 'WAMC', criticName: 'Bob Goepfert', source: 'bww-roundup', sources: ['bww-roundup'],
      url: 'https://www.wamc.org/arts-culture/2018-11-20/bob-goepfert-reviews-bro-9840-on-broadway',
      previousUrl: 'https://www.wamc.org/post/bob-goepfert-reviews-bro-9840-broadway', urlDiscoveryMethod: 'http-redirect',
    }));
    createReviewFile(SHOW_ID, {
      outletId: 'wamc', outlet: 'WAMC', criticName: 'Clive Paget', source: 'serp-discovery',
      url: 'https://www.wamc.org/post/bob-goepfert-reviews-bro-9840-broadway',
    });
    assert.deepEqual(fs.readdirSync(showDir).filter(f => f.startsWith('wamc--')), ['wamc--bob-goepfert.json']);
    assert.equal(JSON.parse(fs.readFileSync(held, 'utf8')).criticName, 'Bob Goepfert');
  });
});

test('the shared review writer keeps one review when an aggregator cites an address the outlet moved', () => {
  const { createOrMergeReviewFile } = require('../../scripts/lib/review-file-writer.js');
  withTempShowDir(() => {
    fs.writeFileSync(path.join(showDir, 'wamc--bob-goepfert.json'), JSON.stringify({
      showId: SHOW_ID, outletId: 'wamc', outlet: 'WAMC', criticName: 'Bob Goepfert', source: 'bww-roundup', sources: ['bww-roundup'],
      url: 'https://www.wamc.org/arts-culture/2018-11-20/bob-goepfert-reviews-bro-9840-on-broadway',
      previousUrl: 'https://www.wamc.org/post/bob-goepfert-reviews-bro-9840-broadway', urlDiscoveryMethod: 'http-redirect',
      fullText: 'A review of the show on Broadway. '.repeat(80), contentTier: 'complete',
    }));
    createOrMergeReviewFile(SHOW_ID, {
      outlet: 'WAMC', outletId: 'wamc', criticName: 'Clive Paget', source: 'show-score', fields: { showScoreExcerpt: 'A big puppet.' },
      url: 'https://www.wamc.org/post/bob-goepfert-reviews-bro-9840-broadway',
    }, { reviewTextsDir: REVIEW_TEXTS_DIR });
    assert.deepEqual(fs.readdirSync(showDir).filter(f => f.startsWith('wamc--')), ['wamc--bob-goepfert.json']);
  });
});
