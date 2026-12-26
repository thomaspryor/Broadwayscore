// BRO-4919: rows the rebuild adds after its per-file loop (inherited, lease carry-over, lane floor,
// url-wipe hold, hand rows) get the loop's cancelled-show and other-production-url gates too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([]));
const { postLoopRowExclusion, screenPostLoopRows, sourceRecordOf, OTHER_PRODUCTION_STAT_KEY } = require('../../scripts/lib/post-loop-row-guard.js');

const show = { id: 'patriots-2026', title: 'Patriots', category: 'broadway', venue: 'Booth Theatre', previewsStartDate: '2026-04-01', openingDate: '2026-04-22' };
const OLD_URL = 'https://www.theguardian.com/stage/2022/jul/13/patriots-review';
const OWN_URL = 'https://www.theguardian.com/stage/2026/apr/23/patriots-review';
const row = (over = {}) => ({ showId: show.id, outletId: 'guardian', criticName: 'A Critic', url: OLD_URL, publishDate: '2026-04-23', assignedScore: 80, ...over });
const keyOf = (r) => r && r.statKey;

test('a production cancelled before it opened keeps no row, whatever added it', () => {
  const cancelled = { ...show, cancelledBeforeOpening: true };
  const own = row({ url: OWN_URL });
  for (const r of [own, { ...own, manualEntry: true, manualEntryReason: 'typed in by a person' }, { ...own, inheritedFromShowId: 'patriots-2024' }]) {
    assert.equal(keyOf(postLoopRowExclusion(r, cancelled)), 'skippedCancelledBeforeOpening');
    assert.equal(postLoopRowExclusion(r, show, { sibling: { ...show, id: 'patriots-2024' } }), null);
  }
});

test('a row whose url proves another production is refused; its own url is kept', () => {
  assert.equal(keyOf(postLoopRowExclusion(row(), show)), OTHER_PRODUCTION_STAT_KEY);
  assert.equal(keyOf(postLoopRowExclusion(row({ manualEntry: true }), show)), OTHER_PRODUCTION_STAT_KEY);
  assert.equal(postLoopRowExclusion(row({ url: OWN_URL }), show), null);
});

test('the stand-downs of the per-file loop hold here too', () => {
  for (const clear of [{ humanReviewedWrongProduction: false }, { wrongProductionManualClear: true }, { wrongProductionOverride: true },
    { wrongProductionCleared: true }, { allowEarlyDate: true }, { routedFromShowId: 'x' }]) {
    assert.equal(postLoopRowExclusion(row(), show, { record: { url: OLD_URL, ...clear } }), null, JSON.stringify(clear));
  }
  assert.equal(postLoopRowExclusion(row(), show, { urlGuardApplies: false }), null, 'long runner');
  assert.equal(postLoopRowExclusion(row({ laneSource: 'aggregator' }), show), null, 'verified lane row');
  assert.equal(keyOf(postLoopRowExclusion(row({ laneSource: 'manual' }), show)), OTHER_PRODUCTION_STAT_KEY, 'manual-inbox lane row');
  assert.equal(postLoopRowExclusion(row({ manualEntry: true, manualEntryReason: 'same staging, checked' }), show), null);
});

test('a url the file moved away from never refuses a row, but still finds its file', () => {
  const record = { url: OWN_URL, previousUrl: OLD_URL, urlCorrectedFrom: OLD_URL, outletId: 'guardian' };
  assert.equal(postLoopRowExclusion(row({ url: OWN_URL }), show, { record }), null);
  assert.equal(sourceRecordOf(row(), [{ url: 'https://x.test/a' }, record], (u) => u), record);
  const invariantOnly = { url: OWN_URL, _urlChangedClear: { from: OLD_URL }, outletId: 'guardian' };
  assert.equal(sourceRecordOf(row(), [invariantOnly], (u) => u), invariantOnly);
});

test("an excluded copy of the same url under another critic never drops the real critic's row", () => {
  // aint-no-mo-2022: Bart Greenberg's textless web-search copy sits beside Michael Sommers's real file.
  const copy = { url: OWN_URL, outletId: 'guardian', criticName: 'Wrong Critic', source: 'web-search' };
  const real = { url: OWN_URL, outletId: 'guardian', criticName: 'A. Critic', source: 'bww-roundup' };
  const r = row({ url: OWN_URL, criticName: 'A Critic' });
  assert.equal(sourceRecordOf(r, [copy, real], (u) => u), real);
  assert.equal(postLoopRowExclusion(r, show, { record: copy }), null);
  assert.equal(keyOf(postLoopRowExclusion({ ...r, criticName: 'Wrong Critic' }, show, { record: copy })), 'skippedUnverifiableWebSearchRow');
});

test('an inherited row is judged against the earlier run it reviews', () => {
  const sibling = { ...show, id: 'patriots-2022', previewsStartDate: '2022-06-20', openingDate: '2022-07-12', closingDate: '2022-08-20' };
  const inherited = row({ inheritedFromShowId: sibling.id, publishDate: '2022-07-13' });
  assert.equal(postLoopRowExclusion(inherited, show, { sibling }), null);
  // The earlier entry trips on it as well: its file was cleared there, so the clear carries.
  assert.equal(postLoopRowExclusion({ ...inherited, url: OLD_URL.replace('2022', '2012') }, show, { sibling }), null);
});

test('screenPostLoopRows splits rows, reading each folder once and an inherited row from the earlier entry', () => {
  const reads = [];
  const { kept, refused } = screenPostLoopRows([row(), row({ url: OWN_URL }), row({ url: OWN_URL, inheritedFromShowId: 'patriots-2024' })], {
    showById: { [show.id]: show }, canonicalizeUrl: (u) => u, loadRecords: (id) => { reads.push(id); return []; },
  });
  assert.equal(kept.length, 2);
  assert.deepEqual(refused.map((r) => r.statKey), [OTHER_PRODUCTION_STAT_KEY]);
  assert.deepEqual(reads, [show.id, 'patriots-2024']);
});

test('every row source added after the per-file loop goes through the gate in rebuild-all-reviews.js', () => {
  const src = fs.readFileSync(new URL('../../scripts/rebuild-all-reviews.js', import.meta.url), 'utf8');
  for (const label of ['prior-run inherit', 'lease carry-over', 'lane row floor', 'url-wipe hold', 'hand row', 'held hand row']) {
    assert.match(src, new RegExp(`admitPostLoopRows\\([^\\n]*'${label}'\\)`), label);
  }
  // A new source must be gated: pin every push into allReviews after the loop to a screened list or a dedup rewrite.
  const tail = src.slice(src.indexOf('function admitPostLoopRows('));
  const pushed = [...tail.matchAll(/for \(const r of ([\w.]+)\)[^\n]*allReviews\.push\(r\)/g)].map((m) => m[1]);
  assert.deepEqual(pushed, ['admitted', 'kept', 'held']);
  assert.equal([...tail.matchAll(/allReviews\.push\(/g)].length, 8, 'new allReviews.push after the loop: screen its rows with admitPostLoopRows, then update this count');
});
