// BRO-9511: the lifetime cv-wrongproduction sweep kept listing reviews the live wrong-production vote
// (settle-live-wrong-production.js, BRO-9286) had already ruled on unanimously ("same production", 3 of 3), so the
// daily health row and its card came back every morning with nothing left to fix. handledReason() honours a current,
// unanimous keep verdict bound to this body; a split, a flag verdict, a stale binding or an expired recheck stay violations.
//
// Synthetic fixtures only: no review text.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const check = require('../../scripts/lib/opening-night-checks/cv-wrongproduction-unhandled.check.js');
const { handledReason } = check;
const S = require('../../scripts/lib/live-wrong-production-settlement.js');

const SHOW = { id: 'live-vote-fixture-2026', title: 'Fixture Show', category: 'off-west-end', venue: 'Fixture Theatre', openingDate: '2026-12-10' };
const FUTURE = new Date(Date.now() + 30 * 864e5).toISOString();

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
const late = (d) => handledReason(d, SHOW, `/nonexistent/${SHOW.id}/fixture.json`, { now: S.SECOND_ROUND_FROM + 20 * 864e5 });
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
  it('a first-round split from before the second round waits for it, for the vote\'s own hours, then alarms', () => {
    const d = stamped(record({ firstSeenAt: '2026-11-01T00:00:00Z' }), { verdict: 'split-kept-live', votes: { review: 1, other_production: 1 }, recheckAfter: FUTURE });
    const at = (h) => handledReason(d, SHOW, `/nonexistent/${SHOW.id}/fixture.json`, { now: S.SECOND_ROUND_FROM + h * 3600000 });
    assert.equal(at(10), 'awaiting-live-vote');
    assert.equal(at(40), null);
  });
  it('what stood after the second round is settled (BRO-9988)', () => {
    for (const s of [{ verdict: 'split-kept-live', votes: { review: 1, other_production: 2 } }, { verdict: 'review', votes: { review: 2, other_production: 1 }, recheckAfter: FUTURE }]) {
      assert.equal(reason(stamped(record(), { ...s, round: 2 })), 'live-vote-kept');
    }
  });
  it('a first-round split the vote no longer reads is a violation', () => {
    assert.equal(late(stamped(record(), { verdict: 'split-kept-live', votes: { review: 1, other_production: 1 }, recheckAfter: FUTURE })), null);
  });
  it('a first-round keep that was not unanimous is not a ruling', () => {
    assert.equal(late(stamped(record(), { verdict: 'review', votes: { review: 2, other_production: 1 }, recheckAfter: FUTURE })), null);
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
  it('a verdict past its recheck date gets the vote\'s hours again, then alarms (BRO-9988)', () => {
    // It used to alarm the same morning, so every kept review came back as a "new" row 45 days later.
    const day = 864e5;
    const due = (ago) => reason(stamped(record({ firstSeenAt: '2026-11-01T00:00:00Z' }), { verdict: 'review', votes: { review: 3 }, recheckAfter: new Date(Date.now() - ago).toISOString() }));
    assert.equal(due(day), 'awaiting-live-vote');
    assert.equal(due(3 * day), null);
  });
});

// BRO-9768: the opening-night checklist kept asking a person about reviews the vote had already kept.
describe('the opening-night checklist honours the live model vote (BRO-9768)', () => {
  const checklist = (d) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-checklist-'));
    try {
      fs.mkdirSync(path.join(root, SHOW.id));
      fs.writeFileSync(path.join(root, SHOW.id, 'fixture.json'), JSON.stringify(d));
      const row = { showId: SHOW.id, url: d.url, outletId: d.outletId, criticName: d.criticName };
      return check.run(SHOW, { reviewTextsRoot: root, reviewsDoc: { [SHOW.id]: [row] } });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  };
  it('a unanimous keep raises no alert', () => {
    const r = checklist(stamped(record(), { verdict: 'review', votes: { review: 3 }, recheckAfter: FUTURE }));
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(r.details.handledCounts, { 'live-vote-kept': 1 });
  });
  it('unvoted, split, contrary and stale-body reviews still raise it', () => {
    const moved = stamped(record(), { verdict: 'review', votes: { review: 3 }, recheckAfter: FUTURE });
    moved.fullText = 'A different body fetched later.';
    for (const d of [record(), moved,
      stamped(record(), { verdict: 'review', votes: { review: 2, other_production: 1 }, recheckAfter: FUTURE }),
      stamped(record(), { verdict: 'other_production', votes: { other_production: 3 } })]) {
      const r = checklist(d);
      assert.equal(r.ok, false);
      assert.equal(r.details.remediation.kind, 'alert');
    }
  });
});
