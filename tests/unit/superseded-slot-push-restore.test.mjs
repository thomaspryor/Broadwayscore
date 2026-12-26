// LIVE-DATA-LANE: createOrMergeReviewFile reads data/shows.json + data/critic-registry.json (untracked core data), as flagged-slot-superseded.test.mjs does.
/**
 * BRO-8349: a review that replaces a retired flagged slot (BRO-4956) lands at the
 * same path, and the push-time "Protected" restore (push-review-texts action,
 * restore-protected-fields.js) read HEAD at that path, the retired record, and put
 * its wrongProduction flags back onto the clean review. Theatre and Tonic's
 * A Christmas Carol review (2026-11-25) then sat uncollected until a rebuild
 * cleared the flag. The writer now stamps _recreatedAfterDelete, which
 * committedHistoryFor honors. This test drives the real writer and then the
 * restore-source lookup (committedHistoryFor) with the retired record as HEAD.
 *
 * Run: node --test tests/unit/superseded-slot-push-restore.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createOrMergeReviewFile } = require('../../scripts/lib/review-file-writer.js');
const { committedHistoryFor } = require('../../scripts/lib/rename-identity.js');
const { resolveModifyDelete } = require('../../scripts/lib/resolve-modify-delete.js');

const SHOW = {
  id: 'a-christmas-carol-west-end-2026', title: 'A Christmas Carol', venue: 'The Old Vic',
  category: 'west-end', openingDate: '2026-11-24', previewsStartDate: '2026-11-12',
};
const FILE = 'theatreandtonic--unknown.json';
// The real retired record (review-texts _superseded-misattributed, 2026-11-25).
const RETIRED = {
  showId: SHOW.id, outletId: 'theatreandtonic', outlet: 'Theatre and Tonic', criticName: 'Unknown', url: null,
  stagedoorUrl: 'https://stagedoor.com/plays/15366-a-christmas-carol-15366/critic-reviews', publishDate: null,
  stagedoorExcerpt: 'One to look forward to every year', aggregatorStars: '5/5 stars', isFullReview: false,
  source: 'stagedoor', wrongProduction: true, wrongProductionReason: 'dateless-revival',
  wrongProductionNote: 'Dateless revival guard: no publishDate on multi-production title that has not yet opened — unverified production (show starts 2026-11-12)',
  contentTier: 'invalid', contentTierReason: 'Wrong production',
};
const NEW_URL = 'https://theatreandtonic.co.uk/blog/a-christmas-carol-the-old-vic-london-review-2026';

test('replacement of a retired flagged slot is not re-flagged by the push restore', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-8349-'));
  const showDir = path.join(root, SHOW.id);
  fs.mkdirSync(showDir, { recursive: true });
  fs.writeFileSync(path.join(showDir, FILE), JSON.stringify(RETIRED));
  try {
    const res = createOrMergeReviewFile(SHOW.id, {
      outletId: 'theatreandtonic', outlet: 'Theatre and Tonic', criticName: 'Unknown',
      url: NEW_URL, source: 'outlet-listing-poller', fields: { publishDate: '2026-11-25' },
    }, { reviewTextsDir: root, show: SHOW });
    assert.ok(res.supersededTo, `expected a supersede, got ${JSON.stringify(res)}`);
    const local = JSON.parse(fs.readFileSync(path.join(showDir, FILE), 'utf8'));
    assert.equal(local.url, NEW_URL);
    assert.notEqual(local.wrongProduction, true);
    assert.ok(local._recreatedAfterDelete, 'supersede create must carry the recreate stamp');
    // The push action and restore-protected-fields.js both take their restore
    // source from committedHistoryFor: null means nothing is copied back.
    assert.equal(committedHistoryFor(`${SHOW.id}/${FILE}`, local, () => RETIRED), null,
      'push restore would read the retired record as this file\'s history');
    // Once committed, HEAD carries the same stamp and normal protection resumes.
    assert.equal(committedHistoryFor(`${SHOW.id}/${FILE}`, local, () => ({ ...local })) !== null, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('modify/delete resolver keeps a stamp only while it is new relative to the base', () => {
  const stamp = { fixId: 'flagged-slot-superseded', at: '2026-11-25T19:19:35.000Z' };
  const rec = (extra) => JSON.stringify({ fullText: 'same text', _recreatedAfterDelete: stamp, ...extra });
  // Fresh stamp (base is the retired record): keep.
  assert.equal(resolveModifyDelete({ baseRaw: JSON.stringify(RETIRED), oursRaw: rec({}) }), 'keep');
  // Stamp already committed, workflow only touched metadata, upstream deleted: the delete wins.
  assert.equal(resolveModifyDelete({ baseRaw: rec({}), oursRaw: rec({ llmScore: 80 }) }), 'delete');
});
