const test = require('node:test');
const assert = require('node:assert');
const { hasLoggedExclusion, unexplainedDrop } = require('./lib/rebuild-drop-explain');

// hells-kitchen-2024, 2026-12-21: 31 unflagged scored files on disk, 27 built, 4 skipped
// for logged reasons (syndicated, cross-outlet dupe, pre-opening, non-review).
const skipped = [
  'chicagotribune--chris-jones.json',
  'showbiz411--roger-friedman.json',
  'theater-life--samuel-l-leiter.json',
  'usatoday--david-oliver.json',
];
const byShow = { 'hells-kitchen-2024': { exclusions: skipped.map(file => ({ file, reason: 'logged' })) } };
const files = Array.from({ length: 27 }, (_, i) => `ok-${i}.json`).concat(skipped);

test("Hell's Kitchen drop is explained by the run's logged exclusions", () => {
  assert.strictEqual(unexplainedDrop({ files, newCount: 27, byShow, showId: 'hells-kitchen-2024' }), 0);
});
test('same drop with no logged exclusions reads as unexplained (guard reverted)', () => {
  assert.strictEqual(unexplainedDrop({ files, newCount: 27, byShow: {}, showId: 'hells-kitchen-2024' }), 4);
});
test('hasLoggedExclusion is false for an unknown show or file', () => {
  assert.strictEqual(hasLoggedExclusion(byShow, 'nope', 'x.json'), false);
  assert.strictEqual(hasLoggedExclusion(byShow, 'hells-kitchen-2024', 'x.json'), false);
});
