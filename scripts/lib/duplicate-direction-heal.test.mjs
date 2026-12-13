import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([])); // tests carry their own show records
const {
  hasAnchoredBand,
  isFlaggedRecord,
  shouldFlipDuplicateDirection,
  findDirectionFlips,
} = require('./duplicate-direction-heal.js');

const ANCHORED = { score: 85, band: { floor: 71, ceiling: 90, fraction: 0.8 } };
const UNANCHORED = { score: 91 };

function loser(overrides) {
  return { criticName: 'Alun Hood', llmScore: ANCHORED, fullText: 'x'.repeat(3000), ...overrides };
}
function winner(overrides) {
  return { criticName: 'Unknown', llmScore: UNANCHORED, ...overrides };
}

test('hasAnchoredBand: true only when llmScore.band.floor is numeric', () => {
  assert.equal(hasAnchoredBand({ llmScore: ANCHORED }), true);
  assert.equal(hasAnchoredBand({ llmScore: UNANCHORED }), false);
  assert.equal(hasAnchoredBand({ llmScore: { band: {} } }), false);
  assert.equal(hasAnchoredBand({}), false);
  assert.equal(hasAnchoredBand(null), false);
});

test('isFlaggedRecord: true for exclusion flags and invalid tier', () => {
  assert.equal(isFlaggedRecord({ wrongProduction: true }), true);
  assert.equal(isFlaggedRecord({ wrongShow: true }), true);
  assert.equal(isFlaggedRecord({ isNonReview: true }), true);
  assert.equal(isFlaggedRecord({ contentTier: 'invalid' }), true);
  assert.equal(isFlaggedRecord({ contentTier: 'complete' }), false);
  assert.equal(isFlaggedRecord(null), true);
});

test('isFlaggedRecord: true for an ensemble-rejected garbage_text record even when contentTier is not invalid (BRO-3821: the-lion-king-west-end-2021 guardian--lyngardner pattern)', () => {
  assert.equal(isFlaggedRecord({
    contentTier: 'truncated',
    rejectionReason: 'garbage_text',
    rejectedBy: 'ensemble-scoreability-check',
  }), true);
});

test('shouldFlipDuplicateDirection: the Death Note case — named+anchored loser under Unknown+unanchored winner flips', () => {
  assert.equal(shouldFlipDuplicateDirection(loser(), winner()), true);
});

// UNANCHORED (not undefined): this test is about the loser lacking an
// anchored BAND, not about it lacking a score. `llmScore: undefined` removed
// both at once, so once the no-score guard landed (BRO-3821 follow-up) the
// case stopped exercising the band branch at all and started asserting that
// an unscored record may displace a scored one — which is the regression the
// guard exists to stop. UNANCHORED has a score and no band, which is the
// condition the test name describes.
test('shouldFlipDuplicateDirection: named-only loser (no band) still flips', () => {
  assert.equal(shouldFlipDuplicateDirection(loser({ llmScore: UNANCHORED }), winner()), true);
});

test('shouldFlipDuplicateDirection: anchored-only loser (Unknown byline) still flips', () => {
  assert.equal(shouldFlipDuplicateDirection(loser({ criticName: 'Unknown' }), winner()), true);
});

test('shouldFlipDuplicateDirection: legitimate direction — winner already named — does not flip', () => {
  assert.equal(shouldFlipDuplicateDirection(loser(), winner({ criticName: 'Alex Wood' })), false);
});

test('shouldFlipDuplicateDirection: winner anchored but its body is SHORTER than loser\'s — still does not flip (the genuine short-stub protection)', () => {
  assert.equal(shouldFlipDuplicateDirection(
    loser({ fullText: 'x'.repeat(3000) }),
    winner({ llmScore: ANCHORED, fullText: 'x'.repeat(2000) }),
  ), false);
});

test('shouldFlipDuplicateDirection: winner anchored but its body is LONGER than a named loser\'s — flips (BRO-3821: boilerplate-contaminated Unknown scrape no longer auto-wins)', () => {
  assert.equal(shouldFlipDuplicateDirection(
    loser({ fullText: 'x'.repeat(2000) }),
    winner({ llmScore: ANCHORED, fullText: 'x'.repeat(3000) }),
  ), true);
});

test('shouldFlipDuplicateDirection: winner anchored and disproportionately longer than loser — does not flip (ship-check adversarial finding: a bare-minimum-length loser must not beat a genuinely complete, much longer anchored winner just because it has a byline)', () => {
  assert.equal(shouldFlipDuplicateDirection(
    loser({ fullText: 'x'.repeat(500) }),
    winner({ llmScore: ANCHORED, fullText: 'x'.repeat(6000) }),
  ), false);
});

test('shouldFlipDuplicateDirection: winner anchored, within the real corpus ratio (1.8x) — still flips', () => {
  assert.equal(shouldFlipDuplicateDirection(
    loser({ fullText: 'x'.repeat(3000) }),
    winner({ llmScore: ANCHORED, fullText: 'x'.repeat(5400) }),
  ), true);
});

test('shouldFlipDuplicateDirection: winner anchored, bodies tied in length — flips (attribution breaks the tie)', () => {
  assert.equal(shouldFlipDuplicateDirection(
    loser({ fullText: 'x'.repeat(3000) }),
    winner({ llmScore: ANCHORED, fullText: 'x'.repeat(3000) }),
  ), true);
});

test('shouldFlipDuplicateDirection: winner anchored, loser has neither name (anchored-only loser) — still does not flip (mutual-Unknown/anchored-only case unchanged)', () => {
  assert.equal(shouldFlipDuplicateDirection(
    loser({ criticName: 'Unknown', fullText: 'x'.repeat(1000) }),
    winner({ llmScore: ANCHORED, fullText: 'x'.repeat(3000) }),
  ), false);
});

test('shouldFlipDuplicateDirection: loser with neither name nor band — does not flip', () => {
  assert.equal(shouldFlipDuplicateDirection(loser({ criticName: 'Unknown', llmScore: undefined }), winner()), false);
});

test('shouldFlipDuplicateDirection: loser body below the substance floor — does not flip even with a real byline (BRO-3821: a-little-night-music-2009 backstage--luke-crowe pattern — empty, scoreless "loser" was about to bury a winner holding the only real content)', () => {
  assert.equal(shouldFlipDuplicateDirection(loser({ fullText: '' }), winner()), false);
  assert.equal(shouldFlipDuplicateDirection(loser({ fullText: 'x'.repeat(499) }), winner()), false);
  assert.equal(shouldFlipDuplicateDirection(loser({ fullText: 'x'.repeat(500) }), winner()), true);
});

test('shouldFlipDuplicateDirection: loser flagged wrongProduction — clean-source gate refuses', () => {
  assert.equal(shouldFlipDuplicateDirection(loser({ wrongProduction: true }), winner()), false);
});

test('shouldFlipDuplicateDirection: loser contentTier invalid — clean-source gate refuses', () => {
  assert.equal(shouldFlipDuplicateDirection(loser({ contentTier: 'invalid' }), winner()), false);
});

test('shouldFlipDuplicateDirection: missing loser/winner — false', () => {
  assert.equal(shouldFlipDuplicateDirection(null, winner()), false);
  assert.equal(shouldFlipDuplicateDirection(loser(), null), false);
});

test('findDirectionFlips: Death Note fixture — flips the alun-hood/unknown pair', () => {
  const records = [
    { file: 'whatsonstage--alun-hood.json', data: { ...loser(), duplicateOf: 'whatsonstage--unknown.json' } },
    { file: 'whatsonstage--unknown.json', data: winner() },
    { file: 'whatsonstage--alex-wood.json', data: { criticName: 'Alex Wood', llmScore: { score: 70 } } },
  ];
  const flips = findDirectionFlips(records);
  assert.deepEqual(flips.map((f) => [f.loserFile, f.winnerFile]), [
    ['whatsonstage--alun-hood.json', 'whatsonstage--unknown.json'],
  ]);
});

test('findDirectionFlips: mutual (circular) pair is left alone — fix-circular-duplicate-pairs.js\'s job', () => {
  const records = [
    { file: 'a.json', data: { ...loser(), duplicateOf: 'b.json' } },
    { file: 'b.json', data: { ...winner(), duplicateOf: 'a.json' } },
  ];
  assert.deepEqual(findDirectionFlips(records), []);
});

test('findDirectionFlips: self-referential duplicateOf is ignored', () => {
  const records = [
    { file: 'a.json', data: { ...loser(), duplicateOf: 'a.json' } },
  ];
  assert.deepEqual(findDirectionFlips(records), []);
});

test('findDirectionFlips: sibling target missing from records — ignored (handled by other audits)', () => {
  const records = [
    { file: 'a.json', data: { ...loser(), duplicateOf: 'ghost.json' } },
  ];
  assert.deepEqual(findDirectionFlips(records), []);
});

test('findDirectionFlips: no duplicateOf at all — no flips', () => {
  const records = [
    { file: 'a.json', data: loser() },
    { file: 'b.json', data: winner() },
  ];
  assert.deepEqual(findDirectionFlips(records), []);
});

// BRO-3821 follow-up: a flip must never trade a scored record for an
// unscored one. Three real-corpus pairs regressed this way after the first
// two commits (archduke thestage 65, golden-boy standard 88, vanya
// theatermania 93 would each have been dropped from their show).
test('shouldFlipDuplicateDirection: unscored named loser does NOT displace a scored Unknown winner', () => {
  const loser = { criticName: 'Nick Curtis', fullText: 'x'.repeat(3996) };
  const winner = { criticName: 'Unknown', fullText: 'x'.repeat(4964), assignedScore: 88 };
  assert.equal(shouldFlipDuplicateDirection(loser, winner), false);
});

test('shouldFlipDuplicateDirection: loser scored only via llmScore.score still flips', () => {
  const loser = { criticName: 'Nick Curtis', fullText: 'x'.repeat(3996), llmScore: { score: 74 } };
  const winner = { criticName: 'Unknown', fullText: 'x'.repeat(4964), assignedScore: 88 };
  assert.equal(shouldFlipDuplicateDirection(loser, winner), true);
});

test('shouldFlipDuplicateDirection: both unscored still flips on byline alone', () => {
  const loser = { criticName: 'Nick Curtis', fullText: 'x'.repeat(3996) };
  const winner = { criticName: 'Unknown', fullText: 'x'.repeat(4964) };
  assert.equal(shouldFlipDuplicateDirection(loser, winner), true);
});

test('BRO-9286: a named copy hidden behind an Unknown same-URL copy is a byline-upgrade candidate until scored, then flips (Hole! NYT)', () => {
  const H = require('./duplicate-direction-heal.js');
  const url = 'https://www.nytimes.com/2026/12/08/theater/hole-review.html';
  const body = 'Hole is a strange and moving piece of theater with a fierce central performance and a design that keeps surprising. '.repeat(40);
  const winner = { criticName: 'Unknown', url, fullText: body, contentTier: 'complete', assignedScore: 87, llmScore: { score: 87 } };
  const loser = { criticName: 'Laura Collins-Hughes', url, fullText: body, contentTier: 'complete', duplicateOf: 'nytimes--unknown.json', duplicateReason: 'url-collision-detected-at-write' };
  assert.equal(H.explainFlipVeto(loser, winner), 'loser-unscored', 'the deadlock: unscored and never scored as a duplicate');
  assert.equal(H.isBylineUpgradeCandidate(loser, winner), true, 'scorer may score it');
  const scored = { ...loser, assignedScore: 86, llmScore: { score: 86 } };
  assert.equal(H.isBylineUpgradeCandidate(scored, winner), false, 'scored: no longer a candidate');
  assert.equal(H.shouldFlipDuplicateDirection(scored, winner), true, 'scored: the heal flips it');
  // Not candidates: a different URL, a flagged copy, an unnamed copy, a named winner.
  assert.equal(H.isBylineUpgradeCandidate({ ...loser, url: url.replace('hole-review', 'other-review') }, winner), false);
  assert.equal(H.isBylineUpgradeCandidate({ ...loser, wrongProduction: true }, winner), false);
  assert.equal(H.isBylineUpgradeCandidate({ ...loser, criticName: 'Unknown' }, winner), false);
  assert.equal(H.isBylineUpgradeCandidate(loser, { ...winner, criticName: 'Ben Brantley' }), false);
});

test('BRO-9286: the scorer scores byline-upgrade candidates as if canonical (else the pair never flips)', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../llm-scoring/index.ts', import.meta.url), 'utf8');
  assert.match(src, /isBylineUpgradeCandidateFile\(f\.path, d\)/);
  assert.match(src, /isScoreable\(bylineUpgrade \? \{ \.\.\.d, duplicateOf: null \} : d/);
});

test('BRO-9286: the default scoring queue keeps a byline-upgrade candidate (shared predicate, not only index.ts)', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { unscoredSkipReason, UNSCORED_SKIP } = require('./scoring-queue-counts.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'byline-upgrade-'));
  const url = 'https://www.nytimes.com/2026/12/08/theater/hole-review.html';
  const body = 'Hole is a strange and moving piece of theater with a fierce central performance and a design that keeps surprising. '.repeat(40);
  const winner = { showId: 'hole-2026', outletId: 'nytimes', criticName: 'Unknown', url, fullText: body, contentTier: 'complete', assignedScore: 87, llmScore: { score: 87 } };
  const loser = { showId: 'hole-2026', outletId: 'nytimes', criticName: 'Laura Collins-Hughes', url, fullText: body, contentTier: 'complete', duplicateOf: 'nytimes--unknown.json', duplicateReason: 'url-collision-detected-at-write' };
  fs.writeFileSync(path.join(dir, 'nytimes--unknown.json'), JSON.stringify(winner));
  const filePath = path.join(dir, 'nytimes--laura-collins-hughes.json');
  fs.writeFileSync(filePath, JSON.stringify(loser));
  const ctx = { filePath, showTitle: 'Hole', show: { id: 'hole-2026', title: 'Hole', category: 'broadway', status: 'open', openingDate: '2026-12-08' } };
  assert.equal(unscoredSkipReason(loser, ctx), null, 'candidate is actionable work');
  fs.writeFileSync(path.join(dir, 'nytimes--unknown.json'), JSON.stringify({ ...winner, criticName: 'Ben Brantley' }));
  assert.equal(unscoredSkipReason(loser, ctx), UNSCORED_SKIP.NOT_SCOREABLE, 'an ordinary duplicate stays out');
});

test('BRO-9286: the unattended sweep (sameUrlOnly) never reverses a pointer between different URLs or a chain', () => {
  const H = require('./duplicate-direction-heal.js');
  const url = 'https://example.com/review';
  const loserData = { criticName: 'Nick Curtis', url, fullText: 'x'.repeat(3996), duplicateOf: 'b.json' };
  const winnerData = { criticName: 'Unknown', url, fullText: 'x'.repeat(4964) };
  const run = (w, l = loserData) => H.findDirectionFlips([{ file: 'a.json', data: l }, { file: 'b.json', data: w }], { sameUrlOnly: true }).length;
  assert.equal(run(winnerData), 1, 'same URL pair flips');
  assert.equal(run({ ...winnerData, url: 'https://example.com/other' }), 0, 'different URL: left for a person');
  assert.equal(run({ ...winnerData, duplicateOf: 'c.json' }), 0, 'chain: left alone');
  assert.equal(H.findDirectionFlips([{ file: 'a.json', data: loserData }, { file: 'b.json', data: { ...winnerData, url: 'https://example.com/other' } }]).length, 1, 'the hand-run audit still reports it');
});
