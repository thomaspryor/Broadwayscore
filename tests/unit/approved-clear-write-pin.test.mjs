// BRO-9080 class guard: "approved-fix drift" came back a fifth time on 2027-01-01 (BRO-10464). Every earlier guard
// kept an approved "exclude this"; nothing kept an approved "this review belongs here". The tour check set
// wrongProduction again 37 minutes after a plan cleared it, on the same text. The write guard now drops a flag that
// undoes an approved clear, so a check that never looks at approvals cannot hide the review. Drives the real writers.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-9080-'));
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
const { safeWriteReview, safeRenameReview, invalidateWrongProductionAutoClear } = require('../../scripts/lib/review-write-guard');
const { readReviewForUpdate, persistReviewSnapshot } = require('../../scripts/lib/persist-review-snapshot');
const { approvedFixBinding } = require('../../scripts/lib/approved-fix-flag');
const { PINNED_EXCLUSION_FIELDS, approvedClearHolds } = require('../../scripts/lib/approved-fix-writer-guards');
const { classifyRecord } = require('../../scripts/lib/approved-fix-drift');
const { humanClearOverridingRejection, clearBlockingNewRejection } = require('../../scripts/lib/human-cleared-rejection');
const { shouldSkipWrongProductionAudit, wrongShowCleared } = require('../../scripts/lib/review-guards');
const { applyReviewFieldEdit } = require('../../scripts/lib/review-field-edit');

const AT = '2027-01-01T00:10:00.000Z';
const body = 'The touring company fills the house with energy, and the staging sparkles from first number to last. '.repeat(20);
const REJECTION = { wrongShow: 'wrong_show', wrongProduction: 'wrong_production', isNonReview: 'not_a_review' };
let n = 0;
/** A review an approved plan cleared. `legacy`: the stamp has no binding, as every clear before BRO-10464. */
function seed(field, { legacy = false, stamp = {}, ...extra } = {}) {
  const showId = `clear-pin-${++n}-tour-2017`;
  const dir = path.join(ROOT, showId);
  fs.mkdirSync(dir, { recursive: true });
  const rec = {
    showId, outletId: 'li-herald', outlet: 'LI Herald', criticName: 'Elyse Trevers',
    url: `https://liherald.com/stories/tour-stop-${n}`, fullText: body, contentTier: 'complete', [field]: false, ...extra,
  };
  rec.approvedFixes = [{ fixId: `fix-${n}`, field, at: AT, newValue: false, ...(legacy ? {} : { boundTo: approvedFixBinding(rec) }), ...stamp }];
  const file = path.join(dir, 'li-herald--elyse-trevers.json');
  fs.writeFileSync(file, JSON.stringify(rec, null, 2) + '\n');
  return file;
}
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const unexplained = (f) => classifyRecord('x/y.json', read(f)).filter((d) => !d.explained);
/** What the tour check wrote on 2027-01-01 (scripts/lib/tour-backfill.js). */
const tourFlag = (rec) => {
  rec.wrongProduction = true;
  invalidateWrongProductionAutoClear(rec);
  rec.wrongProductionReason = 'tour integrity (BRO-4656): not a tour review';
  return rec;
};

for (const legacy of [false, true]) {
  test(`the tour check's write (BRO-10464) no longer hides the review (${legacy ? 'unbound' : 'bound'} clear)`, () => {
    const file = seed('wrongProduction', { legacy });
    const mine = tourFlag(read(file));
    assert.equal(safeWriteReview(file, mine).wrote, true);
    const out = read(file);
    assert.equal(out.wrongProduction, false);
    assert.equal(out.wrongProductionReason, undefined);
    assert.ok(!out.wrongProductionManualClear, 'no marker that would outlive the text it was about');
    assert.equal(mine.wrongProduction, false, 'the run that wrote it decides from the kept clear');
    assert.deepEqual(unexplained(file), []);
  });
}

for (const field of PINNED_EXCLUSION_FIELDS) {
  for (const force of [false, true]) {
    test(`${field}: a write that sets it again keeps the approved clear${force ? ' (force)' : ''}`, () => {
      const file = seed(field);
      safeWriteReview(file, { ...read(file), [field]: true, contentTier: 'invalid', rejectionReason: REJECTION[field], textStatus: 'touched' }, { force });
      const out = read(file);
      assert.equal(out[field], false);
      assert.equal(out.contentTier, 'complete');
      assert.ok(!out.rejectionReason);
      assert.equal(out.textStatus, 'touched', 'the rest of the write lands');
      assert.deepEqual(unexplained(file), []);
    });
  }
}

test('the collector path keeps it too', () => {
  const file = seed('wrongShow');
  persistReviewSnapshot({ filePath: file, data: Object.assign(readReviewForUpdate(file), { wrongShow: true }) }, () => {});
  assert.equal(read(file).wrongShow, false);
});

test('a byline rename inside the show folder keeps it', () => {
  const file = seed('isNonReview');
  const to = path.join(path.dirname(file), 'li-herald--someone-else.json');
  assert.equal(safeRenameReview(file, to, { newData: { ...read(file), isNonReview: true } }).wrote, true);
  assert.equal(read(to).isNonReview, false);
});

test('a newer approved plan that sets the flag wins', () => {
  const file = seed('wrongProduction');
  const rec = { ...read(file), wrongProduction: true };
  rec.approvedFixes = [...rec.approvedFixes, { fixId: 'later', field: 'wrongProduction', at: '2027-01-02T00:00:00.000Z', newValue: true }];
  safeWriteReview(file, rec);
  assert.equal(read(file).wrongProduction, true);
});

test('a flag on a page or text the clear was not about stands', () => {
  const other = 'An entirely different article about another evening at the theatre, in another city. '.repeat(20);
  for (const legacy of [false, true]) {
    const file = seed('wrongProduction', { legacy });
    safeWriteReview(file, { ...read(file), fullText: other, wrongProduction: true }, { force: true });
    assert.equal(read(file).wrongProduction, true, `new text, legacy=${legacy}`);
  }
  const samePlan = seed('wrongProduction', { _renamedFrom: { file: 'another-show-2001/a.json', at: '2027-01-01T00:10:00.400Z' } });
  assert.equal(approvedClearHolds(read(samePlan), 'wrongProduction'), true, 'the plan that cleared it also moved it here');
  const cases = {
    'moved here after the clear': { routedAt: '2027-01-01T05:00:00.000Z' },
    'judged for another page': { stamp: { judgedShowId: 'another-show-2001' } },
    'renamed in from another show': { _renamedFrom: { file: 'another-show-2001/a.json', at: '2027-01-01T05:00:00.000Z' } },
    'unbound, text fetched later': { legacy: true, textFetchedAt: '2027-01-01T05:00:00.000Z' },
  };
  for (const [why, extra] of Object.entries(cases)) {
    const file = seed('wrongProduction', extra);
    assert.equal(approvedClearHolds(read(file), 'wrongProduction'), false, why);
    safeWriteReview(file, tourFlag(read(file)));
    assert.equal(read(file).wrongProduction, true, why);
  }
});

test('a second exclusion in the same write stands', () => {
  const file = seed('wrongProduction');
  safeWriteReview(file, { ...read(file), wrongProduction: true, wrongShow: true, contentTier: 'invalid' });
  const out = read(file);
  assert.equal(out.wrongProduction, false);
  assert.equal(out.wrongShow, true);
  assert.equal(out.contentTier, 'invalid');
});

test('once the text changes, a later flag on a kept clear is effective (no marker lifts it)', () => {
  const file = seed('wrongShow');
  safeWriteReview(file, { ...read(file), wrongShow: true });
  assert.equal(read(file).wrongShow, false);
  const other = 'A different article about a different evening, in a different theatre altogether. '.repeat(20);
  safeWriteReview(file, { ...read(file), fullText: other }, { force: true });
  safeWriteReview(file, { ...read(file), wrongShow: true });
  assert.equal(read(file).wrongShow, true);
  assert.equal(wrongShowCleared(read(file)), false);
});

test('an unbound clear stops holding once the text or url changed, in this write or an earlier one', () => {
  const other = 'A different article about a different evening, in a different theatre altogether. '.repeat(20);
  const file = seed('wrongProduction', { legacy: true });
  safeWriteReview(file, { ...read(file), fullText: other }, { force: true });
  assert.equal(approvedClearHolds(read(file), 'wrongProduction'), false);
  safeWriteReview(file, tourFlag(read(file)));
  assert.equal(read(file).wrongProduction, true);
  const dropped = seed('wrongProduction', { legacy: true });
  const { approvedFixes, ...noHistory } = { ...read(dropped), fullText: other };
  safeWriteReview(dropped, noHistory, { force: true });
  assert.equal(approvedClearHolds(read(dropped), 'wrongProduction'), false, 'also when the writer dropped the stamps');
  for (const extra of [{ urlDiscoveredAt: '2027-01-02' }, { _urlChangedClear: { from: 'a', to: 'b', at: '2027-01-01' } }]) {
    assert.equal(approvedClearHolds(read(seed('wrongProduction', { legacy: true, ...extra })), 'wrongProduction'), false);
  }
});

test('a move to another show ends the clear there, also after a later byline rename', () => {
  const file = seed('wrongProduction');
  const there = path.join(ROOT, 'another-run-2005', path.basename(file));
  fs.mkdirSync(path.dirname(there), { recursive: true });
  assert.equal(safeRenameReview(file, there).wrote, true);
  const renamed = path.join(path.dirname(there), 'li-herald--someone-else.json');
  assert.equal(safeRenameReview(there, renamed).wrote, true);
  assert.equal(approvedClearHolds(read(renamed), 'wrongProduction'), false);
  safeWriteReview(renamed, tourFlag(read(renamed)));
  assert.equal(read(renamed).wrongProduction, true);
});

test('a rejection of another kind arriving with the flag stands', () => {
  const file = seed('wrongProduction');
  safeWriteReview(file, { ...read(file), wrongProduction: true, rejectionReason: 'not_a_review', contentTier: 'invalid' }, { force: true });
  const out = read(file);
  assert.equal(out.wrongProduction, false);
  assert.equal(out.rejectionReason, 'not_a_review');
  assert.equal(out.contentTier, 'invalid');
});

test('every mark a person leaves on a flag is respected', () => {
  const marks = [['isNonReview', { isNonReviewManual: true }], ['isNonReview', { manualNonReviewSet: true }], ['isNonReview', { isNonReviewReason: 'manual (not a review): listing' }],
    ['wrongProduction', { wrongProductionProvenance: 'manual' }], ['wrongShow', { manualReviewedBy: 'owner' }]];
  for (const [field, mark] of marks) {
    const file = seed(field);
    safeWriteReview(file, { ...read(file), [field]: true, ...mark });
    assert.equal(read(file)[field], true, JSON.stringify(mark));
  }
});

test('an unrelated rejection, or a removal, in the same write stands', () => {
  const file = seed('wrongProduction');
  safeWriteReview(file, { ...read(file), wrongProduction: true, rejectionReason: 'garbage_text', contentTier: 'invalid', contentTierReason: 'Garbage content' }, { force: true });
  let out = read(file);
  assert.equal(out.wrongProduction, false);
  assert.equal(out.rejectionReason, 'garbage_text');
  assert.equal(out.contentTier, 'invalid');
  const mine = { ...out, wrongProduction: true };
  delete mine.rejectionReason;
  safeWriteReview(file, mine, { force: true });
  assert.ok(!read(file).rejectionReason);
});

test('a clear that was already undone on disk is not treated as standing', () => {
  const file = seed('wrongProduction');
  fs.writeFileSync(file, JSON.stringify({ ...read(file), wrongProduction: true }));
  assert.equal(shouldSkipWrongProductionAudit(read(file)), false);
  assert.equal(unexplained(file).length, 1, 'the audit still reports it');
});

test('a person who marks it wrong, and a record with no approval, are left alone', () => {
  const file = seed('wrongProduction');
  safeWriteReview(file, { ...read(file), wrongProduction: true, humanReviewedWrongProduction: true });
  assert.equal(read(file).wrongProduction, true);
  const show = seed('wrongShow');
  safeWriteReview(show, { ...read(show), wrongShow: true, humanReviewedWrongShow: true });
  assert.equal(read(show).wrongShow, true);
  const plain = seed('wrongProduction');
  const rec = read(plain);
  delete rec.approvedFixes;
  fs.writeFileSync(plain, JSON.stringify(rec));
  safeWriteReview(plain, tourFlag(read(plain)));
  assert.equal(read(plain).wrongProduction, true);
});

test('writers that bypass the guard ask the shared predicates, which honour the clear', () => {
  // cleanup-dedup-comprehensive.js, audit-touring-contamination.js and llm-scoring/index.ts write files themselves.
  const rec = (field) => read(seed(field));
  assert.equal(shouldSkipWrongProductionAudit(rec('wrongProduction')), true);
  assert.equal(shouldSkipWrongProductionAudit(rec('wrongShow')), false);
  assert.equal(clearBlockingNewRejection(rec('wrongProduction'), 'wrong_production'), 'production-or-show');
  assert.equal(clearBlockingNewRejection(rec('wrongShow'), 'wrong_show'), 'production-or-show');
  assert.equal(clearBlockingNewRejection(rec('wrongShow'), 'wrong_production'), null, 'only the kind that was cleared');
  assert.equal(clearBlockingNewRejection(rec('isNonReview'), 'not_a_review'), 'non-review');
  assert.equal(clearBlockingNewRejection(rec('isNonReview'), 'garbage_text'), null);
  // Readers lift a stored rejection only on the marker (non-review-clear-plan-checks refuses such a half clear).
  assert.equal(humanClearOverridingRejection(rec('isNonReview'), 'not_a_review'), null);
  const scorer = fs.readFileSync(new URL('../../scripts/llm-scoring/index.ts', import.meta.url), 'utf8');
  assert.match(scorer, /clearBlockingNewRejection\(fileData, rejection\)/);
});

test('an approved clear of every exclusion flag records the text it was about', () => {
  for (const field of PINNED_EXCLUSION_FIELDS) {
    const rec = { url: 'https://liherald.com/stories/x', fullText: body, [field]: true };
    const r = applyReviewFieldEdit(rec, { type: 'review-field-edit', file: 's/a.json', field, oldValue: true, newValue: false }, { fixId: 'f', at: AT });
    assert.equal(r.ok, true, `${field}: ${r.reason}`);
    assert.deepEqual(r.record.approvedFixes.at(-1).boundTo, approvedFixBinding(r.record), field);
  }
});
