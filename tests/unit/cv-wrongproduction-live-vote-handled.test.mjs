// BRO-9511: the lifetime cv-wrongproduction sweep kept listing reviews the live wrong-production vote
// (settle-live-wrong-production.js, BRO-9286) had already ruled on unanimously ("same production", 3 of 3), so the
// daily health row and its card came back every morning with nothing left to fix. handledReason() honours a current,
// unanimous keep verdict bound to this body; a split, a flag verdict, a stale binding or an expired recheck stay violations.
//
// Synthetic fixtures only: no review text.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { handledReason } = require('../../scripts/lib/opening-night-checks/cv-wrongproduction-unhandled.check.js');
const S = require('../../scripts/lib/live-wrong-production-settlement.js');

const SHOW = { id: 'live-vote-fixture-2026', title: 'Fixture Show', category: 'off-west-end', venue: 'Fixture Theatre', openingDate: '2026-12-10' };
const FUTURE = new Date(Date.now() + 30 * 864e5).toISOString();
const PAST = new Date(Date.now() - 864e5).toISOString();

function record(extra = {}) {
  return {
    showId: SHOW.id, outletId: 'fixture-outlet', criticName: 'Fixture Critic',
    url: 'https://example.com/fixture-show-review', publishDate: '2026-12-11',
    fullText: 'Synthetic body for the binding hash only.',
    contentVerification: { wrongProduction: true, confidence: 'low', reasoning: 'Venue not named.', issues: ['No venue named'] },
    ...extra,
  };
}
function stamped(d, stamp) {
  return { ...d, [S.STAMP]: { by: S.SETTLER, boundTo: S.binding(d), at: new Date().toISOString(), ...stamp } };
}
const reason = (d) => handledReason(d, SHOW, `/nonexistent/${SHOW.id}/fixture.json`);

describe('cv-wrongproduction-unhandled honours the live model vote (BRO-9511)', () => {
  it('unanimous keep verdict bound to this body is handled', () => {
    assert.equal(reason(stamped(record(), { verdict: 'review', votes: { review: 3 }, recheckAfter: FUTURE })), 'live-vote-kept');
  });
  it('a 2-voter unanimous keep is handled too', () => {
    assert.equal(reason(stamped(record(), { verdict: 'review', votes: { review: 2 }, recheckAfter: FUTURE })), 'live-vote-kept');
  });
  it('no vote stays a violation', () => {
    assert.equal(reason(record()), null);
  });
  it('a split stays a violation', () => {
    assert.equal(reason(stamped(record(), { verdict: 'split-kept-live', votes: { review: 1, other_production: 1 }, recheckAfter: FUTURE })), null);
  });
  it('a non-unanimous keep stays a violation', () => {
    assert.equal(reason(stamped(record(), { verdict: 'review', votes: { review: 2, other_production: 1 }, recheckAfter: FUTURE })), null);
  });
  it('a single-voter keep stays a violation', () => {
    assert.equal(reason(stamped(record(), { verdict: 'review', votes: { review: 1 }, recheckAfter: FUTURE })), null);
  });
  it('an other_production verdict stays a violation', () => {
    assert.equal(reason(stamped(record(), { verdict: 'other_production', votes: { other_production: 3 } })), null);
  });
  it('a unanimous not_review verdict stays a violation', () => {
    assert.equal(reason(stamped(record(), { verdict: 'not_review', votes: { not_review: 3 }, recheckAfter: FUTURE })), null);
  });
  it('a verdict on another body (refetched text) stays a violation', () => {
    const d = stamped(record(), { verdict: 'review', votes: { review: 3 }, recheckAfter: FUTURE });
    d.fullText = 'A different body fetched later.';
    assert.equal(reason(d), null);
  });
  it('a verdict past its recheck date stays a violation', () => {
    assert.equal(reason(stamped(record(), { verdict: 'review', votes: { review: 3 }, recheckAfter: PAST })), null);
  });
});
