/**
 * BRO-5352: the "is there a live primary file for this critic in the show dir"
 * scan lives once, in syndication-pairs.js hasLiveSyndicationPrimary. Four
 * copies had drifted across review-guards, rebuild-all-reviews and t1-silent-gap.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([{ id: 'test-show-2026', title: 'Test Show', category: 'broadway', market: 'broadway', openingDate: '2026-12-01' }])); // BRO-8107: no live shows.json
const { hasLiveSyndicationPrimary, isPrimaryFileFor } = require('../../scripts/lib/syndication-pairs.js');
const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');

function withDir(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synd-scan-'));
  try {
    for (const [n, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), typeof body === 'string' ? body : JSON.stringify(body));
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const PRIMARIES = ['chicago-tribune'];
const CRITIC = 'Chris Jones';

test('live primary file is found; flagged, unparseable, or other-critic files are not', () => {
  withDir({ 'chicago-tribune--chris-jones.json': { wrongShow: false } }, (d) => assert.equal(hasLiveSyndicationPrimary(d, PRIMARIES, CRITIC), true));
  withDir({ 'chicago-tribune--chris-jones.json': { wrongProduction: true } }, (d) => assert.equal(hasLiveSyndicationPrimary(d, PRIMARIES, CRITIC), false));
  withDir({ 'chicago-tribune--chris-jones.json': '{ nope' }, (d) => assert.equal(hasLiveSyndicationPrimary(d, PRIMARIES, CRITIC), false));
  withDir({ 'chicago-tribune--chris-jones-smith.json': {} }, (d) => assert.equal(hasLiveSyndicationPrimary(d, PRIMARIES, CRITIC), false));
});

test('extraCheck narrows, fileNames reuses a caller listing, unreadable dir throws', () => {
  withDir({ 'chicago-tribune--chris-jones.json': { score: 0 } }, (d) => {
    assert.equal(hasLiveSyndicationPrimary(d, PRIMARIES, CRITIC, { extraCheck: (p) => p.score > 0 }), false);
    assert.equal(hasLiveSyndicationPrimary(d, PRIMARIES, CRITIC, { fileNames: [] }), false);
    assert.equal(hasLiveSyndicationPrimary(d, PRIMARIES, CRITIC, { fileNames: ['chicago-tribune--chris-jones.json'] }), true);
  });
  assert.throws(() => hasLiveSyndicationPrimary('/nonexistent-dir-bro5352', PRIMARIES, CRITIC));
  assert.equal(isPrimaryFileFor('chicago-tribune--chris-jones-2.json', PRIMARIES, CRITIC), true);
});

test('no inline copy of the sibling-primary scan remains outside syndication-pairs.js', () => {
  for (const f of ['scripts/lib/review-guards.js', 'scripts/rebuild-all-reviews.js', 'scripts/lib/t1-silent-gap.js']) {
    const src = fs.readFileSync(path.join(REPO, f), 'utf8');
    assert.doesNotMatch(src, /isPrimaryFileFor\(/, `${f} must use hasLiveSyndicationPrimary`);
    assert.doesNotMatch(src, /isLiveSyndicationPrimary\(/, `${f} must use hasLiveSyndicationPrimary`);
  }
});

// BRO-8657 (Inter Alia, 2026-12-01): the matchers knew only `-<n>`, so the lane's `--on-<night>` files never found
// their primary and a syndicated reprint went live beside the original. The names come from the real writers, so a
// future change to either naming scheme fails here instead of silently disabling the dedup.
const { laneReviewFilename } = require('../../scripts/lib/opening-night-lane/trust-model.js');
const { versionedReviewFilename } = require('../../scripts/lib/ingest-collision.js');
const { sameCriticOutletsFrom } = require('../../scripts/lib/syndication-pairs.js');

test('primary files written by the lane and by URL-hash ingest are recognised', () => {
  const night = '2026-12-01';
  const url = 'https://www.nydailynews.com/2026/12/01/inter-alia-review/';
  const lane = laneReviewFilename({ outletId: 'nydailynews', criticName: CRITIC, night, url }).filename;
  const laneHashed = laneReviewFilename({ outletId: 'nydailynews', criticName: CRITIC, night, url, existing: new Map([[lane, 'https://elsewhere.example/x']]) }).filename;
  const ingestHashed = versionedReviewFilename('nydailynews--chris-jones.json', url);
  assert.notEqual(laneHashed, lane);
  for (const f of [lane, laneHashed, ingestHashed, 'nydailynews--chris-jones.json', 'nydailynews--chris-jones-2.json']) {
    assert.equal(isPrimaryFileFor(f, ['nydailynews'], CRITIC), true, f);
  }
  assert.deepEqual(sameCriticOutletsFrom([lane, laneHashed, ingestHashed], CRITIC), ['nydailynews']);
});

test('suffix tolerance never matches a longer byline', () => {
  for (const f of ['nydailynews--chris-jones-decade.json', 'nydailynews--chris-jones-smith.json', 'nydailynews--chris-jonesy--on-2026-12-01.json', 'nydailynews--chris-jones--on-2026-12-01-extra.json']) {
    assert.equal(isPrimaryFileFor(f, ['nydailynews'], CRITIC), false, f);
  }
});

test('a lane-named primary shields its lane-named reprint (live scan)', () => {
  const body = { criticName: CRITIC, outletId: 'nydailynews', url: 'https://www.nydailynews.com/r', fullText: 'x'.repeat(3000), contentTier: 'complete', llmScore: { score: 70 } };
  withDir({ 'nydailynews--chris-jones--on-2026-12-01.json': body }, (dir) => {
    assert.equal(hasLiveSyndicationPrimary(dir, ['nydailynews'], CRITIC), true);
  });
});
