// BRO-10527: a Rebuild Reviews push put the verdict it had checked out back over a newer recheck.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { mergeReviewJson } = require('../../scripts/lib/review-json-three-way-merge.js');
const { reconcileProtectedFields } = require('../../scripts/lib/restore-protected-fields.js');

const OLD = { articleType: 'other', contentHash: 'a', firstCheck: { reasoning: 'sign-up box' } };
const NEW = { isValid: true, articleType: 'review', contentHash: 'b', verifiedAt: '2027-01-01T20:42:56Z' };
const review = (over = {}) => ({
  showId: 'six-tour-2022', outletId: 'channel3000', url: 'https://example.com/r',
  fullText: 'x'.repeat(500), contentTierReason: 'Short text (68 words)', contentVerification: OLD, ...over,
});

test('merge: a stale side that only re-tiered the file keeps the recheck (the channel3000 run)', () => {
  const upstream = review({ contentVerification: NEW });
  const workflow = review({ contentTierReason: 'Full review text' });
  const { merged } = mergeReviewJson(review(), upstream, workflow, { tie: 'workflow' });
  assert.deepEqual(merged.contentVerification, NEW);
  assert.equal(merged.contentTierReason, 'Full review text');
});

test('merge: both sides rewrote the verdict, the later verifiedAt wins either way round', () => {
  const older = { ...NEW, articleType: 'other', verifiedAt: '2026-12-01T00:00:00Z' };
  for (const [u, w] of [[NEW, older], [older, NEW]]) {
    const { merged } = mergeReviewJson(review(), review({ contentVerification: u }), review({ contentVerification: w }));
    assert.deepEqual(merged.contentVerification, NEW);
  }
});

test('merge: a deliberate undated strip on this side is not overridden by a dated verdict', () => {
  const stripped = { contentHash: 'a' };
  const { merged } = mergeReviewJson(review(), review({ contentVerification: NEW }), review({ contentVerification: stripped }), { tie: 'workflow' });
  assert.deepEqual(merged.contentVerification, stripped);
});

test('merge: a different body still carries its own verdict with the text group', () => {
  const upstream = review({ fullText: 'y'.repeat(900), contentVerification: NEW });
  const workflow = review({ contentTierReason: 'Full review text' });
  const { merged } = mergeReviewJson(review(), upstream, workflow);
  assert.equal(merged.fullText, upstream.fullText);
  assert.deepEqual(merged.contentVerification, NEW);
});

const reconcile = (local, remote, base) =>
  reconcileProtectedFields(local, remote, null, { staleCheckoutGuard: true, base }).modified;

test('restore: a verdict this side never changed gives way to the remote recheck', () => {
  const local = review();
  assert.equal(reconcile(local, review({ contentVerification: NEW }), review()), true);
  assert.deepEqual(local.contentVerification, NEW);
});

test('restore: this side\'s own verdict edit, a changed body, or no base are all left alone', () => {
  const remote = review({ contentVerification: NEW });
  const edited = { contentHash: 'a' };
  for (const [local, base] of [
    [review({ contentVerification: edited }), review()],
    [review({ fullText: 'z'.repeat(900) }), review()],
    [review(), null],
  ]) {
    const before = local.contentVerification;
    reconcile(local, remote, base);
    assert.deepEqual(local.contentVerification, before);
  }
});

test('restore: a human wrong-production clear is not undone by a newer flagging verdict', () => {
  const local = review({ wrongProduction: false, humanReviewedWrongProduction: false });
  reconcile(local, review({ contentVerification: { ...NEW, wrongProduction: true } }), review());
  assert.deepEqual(local.contentVerification, OLD);
});

test('merge: a clear that keeps the old verifiedAt is not outvoted by timestamps', () => {
  const dated = (verifiedAt, wrongProduction) => review({ contentVerification: { ...NEW, verifiedAt, wrongProduction } });
  const { merged } = mergeReviewJson(dated('2026-01-01T00:00:00Z', true), dated('2026-12-01T00:00:00Z', true),
    dated('2026-01-01T00:00:00Z', false), { tie: 'workflow' });
  assert.equal(merged.contentVerification.wrongProduction, false);
});

test('merge: a recheck does not count as a text-state change that drags the other side\'s re-tier', () => {
  const upstream = review({ contentTierReason: 'Full review text' });
  const workflow = review({ contentVerification: NEW });
  const { merged } = mergeReviewJson(review(), upstream, workflow, { tie: 'workflow' });
  assert.equal(merged.contentTierReason, 'Full review text');
  assert.deepEqual(merged.contentVerification, NEW);
});

test('restore: flags the remote recheck dropped are not back-filled from the pre-rebase copy', () => {
  const flagged = { ...OLD, wrongProduction: true };
  const local = review({ contentVerification: flagged });
  reconcileProtectedFields(local, review({ contentVerification: NEW }), review({ contentVerification: flagged }),
    { staleCheckoutGuard: true, base: review({ contentVerification: flagged }) });
  assert.deepEqual(local.contentVerification, NEW);
});

test('restore: a first verdict origin added is kept; one this side deleted stays deleted', () => {
  const none = () => review({ contentVerification: undefined });
  const fresh = none();
  reconcile(fresh, review({ contentVerification: NEW }), none());
  assert.deepEqual(fresh.contentVerification, NEW);
  const deleted = none();
  reconcile(deleted, review({ contentVerification: NEW }), review());
  assert.notDeepEqual(deleted.contentVerification, NEW);
});

test('merge: with different bodies the verdict follows the text winner, not the later timestamp', () => {
  const upstream = review({ fullText: 'y'.repeat(900), contentVerification: { ...NEW, verifiedAt: '2026-01-01T00:00:00Z' } });
  const workflow = review({ contentVerification: NEW });
  const { merged } = mergeReviewJson(review(), upstream, workflow);
  assert.deepEqual(merged.contentVerification, upstream.contentVerification);
});
