import './shows-json-empty-fixture.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { mergeTheatreRecordIntoExisting, isRunOnTailCut } = require('./review-text-identity.js');
const { isIntentionalClear, safeWriteReview } = require('./review-write-guard.js');
const { isOrphanedWrongProdProvenance } = require('./orphaned-wrongprod-provenance.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');

// Invented prose: a review of this production that runs on into the next one's pages.
const own = 'This production of the play is taut and finely judged, with a lead performance of rare control. '.repeat(5).trim();
const tail = '\n\nANOTHER SHOW\nA different company opens a different play at a different theatre, and its cast list follows here at length. '.repeat(3);
const rejected = (reason, extra = {}) => ({
  source: 'theatre-record', fullText: own + tail, contentTier: 'invalid', contentTierReason: 'Wrong show',
  rejectedBy: 'ensemble-scoreability-check', rejectionReason: reason, rejectionReasoning: 'x', rejectedAt: '2026-12-01T00:00:00Z',
  llmPullQuote: 'q', ...(reason === 'wrong_show' ? { wrongShow: true } : { wrongProduction: true }), ...extra,
});
const fresh = (t) => ({ fullText: t, contentTier: 'complete', contentTierReason: 'Full review text from Theatre Record' });

for (const reason of ['wrong_show', 'wrong_production']) {
  test(`BRO-9484 ${reason} run-on TR text takes the cut text, lifts the rejection and requeues`, () => {
    const input = rejected(reason, { trNoRecordForProduction: { reason: 'r', at: '2026-12-01T00:00:00Z' } });
    const out = mergeTheatreRecordIntoExisting(input, fresh(own));
    assert.equal(out.fullText, own);
    for (const k of ['wrongShow', 'wrongProduction', 'rejectedBy', 'rejectionReason', 'rejectionReasoning', 'rejectedAt', 'llmPullQuote', 'trNoRecordForProduction']) assert.equal(out[k], undefined, k);
    assert.equal(out.contentTier, 'complete');
    assert.equal(out.needsRescore, true);
    assert.match(out.fullTextTrimmed.reason, /BRO-9484/);
    assert.equal(out.fullTextTrimmed.fromLength, input.fullText.length);
    // The push restore must honor the shorter text and the lifted flags.
    for (const f of ['fullText', 'rejectedBy', 'rejectionReason', reason === 'wrong_show' ? 'wrongShow' : 'wrongProduction']) {
      assert.equal(isIntentionalClear(f, out, input), true, f);
    }
    assert.equal(input.rejectedBy, 'ensemble-scoreability-check', 'input not mutated');
  });
}

test('BRO-9484 last-line rewrap at the cut still counts as the same review', () => {
  const rewrapped = own.slice(0, -30) + ' differently wrapped end.';
  assert.equal(isRunOnTailCut(own + tail, rewrapped), true);
});

test('BRO-9484 leaves alone: longer/unchanged text, tiny cuts, different openings, guard verdicts, non-TR, unrejected', () => {
  const r = rejected('wrong_show');
  assert.equal(mergeTheatreRecordIntoExisting(r, fresh(r.fullText + ' more')).rejectedBy, 'ensemble-scoreability-check');
  assert.equal(mergeTheatreRecordIntoExisting(r, fresh(r.fullText)).rejectedBy, 'ensemble-scoreability-check');
  assert.equal(isRunOnTailCut(own + ' short tail of forty characters here.', own), false);
  assert.equal(isRunOnTailCut(own + tail, own.slice(0, 150)), false, 'too short to identify');
  assert.equal(isRunOnTailCut(own + tail, own.slice(0, 330)), false, 'shared lede is not enough');
  for (const extra of [{ _locked: true }, { wrongProductionManualClear: false }, { wrongShowOverride: 'x' }, { humanReviewedWrongShow: true },
    { wrongProductionNote: 'classifier' }, { wrongProductionDetectedBy: 'x' }, { wrongShowCleared: true }, { manualReviewedBy: 'owner' }, { isCombinedReview: true },
    { wrongProductionProvenance: 'manual' }, { wrongShowNote: 'n' }, { humanReviewScore: 60 }]) {
    assert.equal(mergeTheatreRecordIntoExisting(rejected('wrong_show', extra), fresh(own)).rejectedBy, 'ensemble-scoreability-check', JSON.stringify(extra));
  }
  assert.equal(isRunOnTailCut(own + tail, 'Something else entirely. '.repeat(12)), false);
  const wp = rejected('wrong_production', { wrongProductionReason: 'temporal guard' });
  assert.equal(mergeTheatreRecordIntoExisting(wp, fresh(own)).wrongProduction, true);
  assert.equal(mergeTheatreRecordIntoExisting({ ...r, source: 'outlet' }, fresh(own)).rejectedBy, 'ensemble-scoreability-check');
  const ok = { source: 'theatre-record', fullText: own + tail, contentTier: 'complete' };
  assert.equal(mergeTheatreRecordIntoExisting(ok, fresh(own)).fullText, ok.fullText);
});

test('BRO-9484 a score computed from the run-on text is parked until the rescore', () => {
  const out = mergeTheatreRecordIntoExisting(rejected('wrong_show', { assignedScore: 88, scoreSource: 'sentiment-strong-positive' }), fresh(own));
  assert.equal(out.assignedScore, null);
  assert.equal(out.runOnLiftParkedScore.assignedScore, 88);
  assert.equal(out.staleTextVerdictScoreParked, true);
  const star = mergeTheatreRecordIntoExisting(rejected('wrong_show', { assignedScore: 80, scoreSource: 'explicit-stars' }), fresh(own));
  assert.equal(star.assignedScore, 80, 'a published star is not text-derived');
});

test('BRO-9484 push restore keeps a wrongProduction another guard set on the committed copy', () => {
  const out = mergeTheatreRecordIntoExisting(rejected('wrong_production'), fresh(own));
  assert.equal(isIntentionalClear('wrongProduction', out, rejected('wrong_production')), true);
  for (const extra of [{ wrongProductionNote: 'classifier' }, { wrongProductionReason: 'temporal' }, { wrongProductionProvenance: 'manual' }]) {
    assert.equal(isIntentionalClear('wrongProduction', out, rejected('wrong_production', extra)), false, JSON.stringify(extra));
  }
});

test('BRO-10292 the lift drops the wrong-production trail with the flag', () => {
  const out = mergeTheatreRecordIntoExisting(rejected('wrong_production', { wrongProductionProvenance: 'content' }), fresh(own));
  assert.equal(out.wrongProduction, undefined);
  assert.equal(out.wrongProductionProvenance, undefined);
  assert.equal(isOrphanedWrongProdProvenance(out), false);
});

test('BRO-10292 the trail stays dropped after the merge-mode save, and an unlifted flag keeps its trail', (t) => {
  const dir = path.join(makeTmpDir(t, 'bro10292-'), 'some-show-2017');
  fs.mkdirSync(dir);
  const save = (name, next) => {
    const file = path.join(dir, name);
    const onDisk = rejected('wrong_production', { showId: 'some-show-2017', outletId: 'the-stage', outlet: 'The Stage', criticName: 'A Critic', url: null, wrongProductionProvenance: 'content' });
    fs.writeFileSync(file, JSON.stringify(onDisk));
    safeWriteReview(file, next(onDisk));
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  };
  const lifted = save('the-stage--a-critic.json', (d) => mergeTheatreRecordIntoExisting(d, fresh(own)));
  assert.ok(lifted.wrongProduction == null);
  assert.ok(lifted.wrongProductionProvenance == null, 'trail must not come back from disk');
  assert.equal(isOrphanedWrongProdProvenance(lifted), false);
  const kept = save('the-stage--b-critic.json', (d) => ({ showId: d.showId, outletId: d.outletId, criticName: d.criticName, publishDate: '2017-11-25' }));
  assert.equal(kept.wrongProduction, true);
  assert.equal(kept.wrongProductionProvenance, 'content');
});
