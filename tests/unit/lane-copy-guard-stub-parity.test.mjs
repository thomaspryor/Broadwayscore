// LIVE-DATA-LANE: drives the lane runner / review-guards, which load data/shows.json and data/critic-registry.json (untracked core data) at module load. Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-8107).
// BRO-8904: the lane (lane-copy-guard.presentPrimaryOf) and the rebuild (review-guards.explainExclusion) must pick the
// same copy of a syndicated pair. Galileo, 2026-12-07: the lane published Chris Jones's 628-character Daily News teaser,
// the rebuild dropped it for the full Tribune copy an hour later. Real functions only; documents are in-memory/temp files.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { presentPrimaryOf } = require('../../scripts/lib/opening-night-lane/lane-copy-guard.js');
const { mergeShowRows } = require('../../scripts/lib/opening-night-lane/publish.js');
const guards = require('../../scripts/lib/review-guards.js');

const NIGHT = '2026-12-06';
const SHOW_ID = 'galileo-2026';
const SHOW = { id: SHOW_ID, category: 'broadway', openingDate: NIGHT };
const url = (o) => `https://example.com/${o}/2026/12/07/review-galileo/`;
const row = (outletId, extra = {}) => ({
  showId: SHOW_ID, outletId, outlet: outletId, criticName: 'Chris Jones', url: url(outletId), assignedScore: 80,
  contentTier: 'complete', productionVerified: 'aggregator',
  openingNightLane: { show: SHOW_ID, night: NIGHT, source: 'aggregator', seenAt: '2026-12-07T04:30:00.000Z' }, ...extra,
});
const dn = (e) => row('nydailynews', e);
const trib = (e) => row('chicagotribune', e);

// The rebuild's verdict on the same pair: which outlets survive explainExclusion (stub rule + known-syndication rule).
function rebuildSurvivors(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8904-'));
  try {
    const files = rows.map((r) => {
      const f = `${r.outletId}--chris-jones.json`;
      fs.writeFileSync(path.join(dir, f), JSON.stringify({ ...r, fullText: 'x'.repeat(2000), publishDate: '2026-12-07' }));
      return f;
    });
    return rows.filter((r, i) => guards.explainExclusion(JSON.parse(fs.readFileSync(path.join(dir, files[i]), 'utf8')), SHOW, path.join(dir, files[i])) === null).map((r) => r.outletId).sort();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
// The lane's verdict: a row survives when it is not a copy of anything present.
const laneSurvivors = (rows) => rows.filter((r) => !presentPrimaryOf(r, rows, { show: SHOW })).map((r) => r.outletId).sort();

const CASES = {
  'teaser Daily News + full Tribune': [dn({ contentTier: 'truncated' }), trib()],
  'full Daily News + full Tribune': [dn(), trib()],
  'excerpt Daily News + full Tribune': [dn({ contentTier: 'excerpt' }), trib()],
  'manual-tier teaser Daily News + full Tribune': [dn({ contentTier: 'truncated', manualContentTier: true }), trib()],
  'full Daily News + teaser Tribune': [dn(), trib({ contentTier: 'truncated' })],
  'teaser Daily News + unscored Tribune': [dn({ contentTier: 'truncated' }), trib({ assignedScore: null })],
};

for (const [name, rows] of Object.entries(CASES)) {
  test(`parity: ${name}`, () => {
    assert.deepEqual(laneSurvivors(rows), rebuildSurvivors(rows));
  });
}

test('the Galileo pair: the Tribune copy is the review, the Daily News teaser is the copy', () => {
  const rows = [dn({ contentTier: 'truncated' }), trib()];
  assert.equal(presentPrimaryOf(rows[0], rows, { show: SHOW }), 'chicagotribune');
  assert.equal(presentPrimaryOf(rows[1], rows, { show: SHOW }), null);
});

const outlets = (doc) => doc.reviews.map((r) => r.outletId).sort();
const opts = { openingDate: NIGHT, show: SHOW };

test('arrival order A: teaser first, then the full copy: the teaser only comes down once the full copy landed', () => {
  let out = mergeShowRows({ reviews: [] }, SHOW_ID, [dn({ contentTier: 'truncated' })], opts);
  assert.deepEqual(outlets(out.doc), ['nydailynews']);
  const remove = [{ criticName: 'Chris Jones', outletId: 'nydailynews', primaryOutletId: 'chicagotribune' }];
  // replacement fails to land (no score is refused up front): the teaser stays
  assert.throws(() => mergeShowRows(out.doc, SHOW_ID, [trib({ assignedScore: null })], { ...opts, remove }));
  assert.deepEqual(outlets(out.doc), ['nydailynews']);
  out = mergeShowRows(out.doc, SHOW_ID, [trib()], { ...opts, remove });
  assert.deepEqual(outlets(out.doc), ['chicagotribune']);
});

test('arrival order B: full copy first, then the teaser: the teaser is refused', () => {
  let out = mergeShowRows({ reviews: [] }, SHOW_ID, [trib()], opts);
  out = mergeShowRows(out.doc, SHOW_ID, [dn({ contentTier: 'truncated' })], opts);
  assert.deepEqual(outlets(out.doc), ['chicagotribune']);
  assert.equal(out.refusedCopies.length, 1);
});

test('a concurrent rebuild carrying the lane rows keeps the same copy the lane picked', () => {
  const rows = [dn({ contentTier: 'truncated' }), trib()];
  const kept = rows.filter((r) => !presentPrimaryOf(r, rows, { show: SHOW }));
  assert.deepEqual(kept.map((r) => r.outletId), ['chicagotribune']);
  assert.deepEqual(rebuildSurvivors(rows), ['chicagotribune']);
});

test('the broadcast never counts a copy the rebuild would drop (teaser beside its complete copy)', () => {
  // The email's filter is copiesWithPrimaryPresent over the show's rows (send-opening-night-broadcast.js).
  const { copiesWithPrimaryPresent } = require('../../scripts/lib/opening-night-lane/lane-copy-guard.js');
  const rows = [dn({ contentTier: 'truncated' }), trib(), row('variety', { criticName: 'Other Critic' })];
  const kept = rows.filter((r) => !copiesWithPrimaryPresent(rows, rows, { show: SHOW }).has(r)).map((r) => r.outletId).sort();
  assert.deepEqual(kept, ['chicagotribune', 'variety']);
  assert.match(fs.readFileSync(new URL('../../scripts/send-opening-night-broadcast.js', import.meta.url), 'utf8'), /withoutSyndicatedCopies\(reviewsArr\.filter/);
});

test('the lane driver seeds on-disk rows with their tier and score, so a teaser already on the site is seen as a teaser', () => {
  const { onDiskRowsFor } = require('../../scripts/lib/opening-night-lane/driver.js');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bro8904d-')), 'reviews.json');
  fs.writeFileSync(f, JSON.stringify({ reviews: [dn({ contentTier: 'truncated' })] }));
  const [seed] = onDiskRowsFor(f, SHOW_ID);
  assert.equal(seed.contentTier, 'truncated');
  assert.equal(seed.assignedScore, 80);
  assert.equal(presentPrimaryOf({ showId: SHOW_ID, ...seed }, [{ showId: SHOW_ID, ...trib() }], { show: SHOW }), 'chicagotribune');
});
