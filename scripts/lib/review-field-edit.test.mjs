// LIVE-DATA-LANE: reads data/shows.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
/**
 * Tests for scripts/lib/review-field-edit.js (BRO-4216).
 * Run: node --test scripts/lib/review-field-edit.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import './review-field-edit-rename.test.mjs';

const require = createRequire(import.meta.url);
const { applyReviewFieldEdit, resolveReviewPath, REVIEW_TEXT_EDITABLE_FIELDS } = require('./review-field-edit.js');

const stamp = { fixId: 'bro-4202', at: '2026-09-28T00:00:00.000Z' };

test('cross-outlet verification persists through the real writer and clears the audit', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-outlet-verified-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'show'));
  const file = 'show/guardian--david-cote.json';
  const rec = { showId: 'show', outletId: 'guardian', criticName: 'David Cote', assignedScore: 51 };
  fs.writeFileSync(path.join(root, file), JSON.stringify(rec));
  const { executeReviewFieldEditIn } = require('./review-field-edit.js');
  const note = 'BRO-4695: the outlet page explicitly credits David Cote.';
  for (const [field, newValue] of [['crossOutletVerifiedNote', note], ['crossOutletVerified', true]]) {
    const res = executeReviewFieldEditIn(root, { file, field, oldValue: null, newValue }, stamp);
    assert.equal(res.ok, true, res.reason);
  }
  const after = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  assert.equal(after.crossOutletVerified, true);
  assert.equal(after.crossOutletVerifiedNote, note);
  assert.equal(after.assignedScore, rec.assignedScore);
  const { isTriagedOut } = require('./cross-outlet-triage.js');
  const { explainExclusion } = require('./review-guards.js');
  assert.equal(isTriagedOut(after, explainExclusion), true);
});

test('cross-outlet verification requires an evidence note and cannot contradict wrongAttribution', () => {
  const action = { field: 'crossOutletVerified', oldValue: null, newValue: true };
  assert.equal(applyReviewFieldEdit({}, action, stamp).ok, false);
  const rec = { crossOutletVerifiedNote: 'BRO-4695: page byline checked against the stored critic.' };
  assert.equal(applyReviewFieldEdit(rec, action, stamp).ok, true);
  assert.equal(applyReviewFieldEdit({ ...rec, wrongAttribution: true }, action, stamp).ok, false);
  for (const newValue of [false, null, 1, 'true']) {
    assert.equal(applyReviewFieldEdit(rec, { ...action, newValue }, stamp).ok, false);
  }
  for (const newValue of [null, '', '   ', 'too short', true]) {
    assert.equal(applyReviewFieldEdit({}, { field: 'crossOutletVerifiedNote', oldValue: null, newValue }, stamp).ok, false);
  }
  assert.equal(applyReviewFieldEdit({ ...rec, crossOutletVerified: true }, action, stamp).ok, false, 'compare-and-set still applies');
  assert.equal(applyReviewFieldEdit({ ...rec, _locked: true }, action, stamp).ok, false, 'locks still apply');
});

test('sets a verdict flag when the old value matches, and stamps provenance', () => {
  // mass-west-end-2026 times-uk--dominic-maxwell (BRO-4202)
  const rec = { outletId: 'times-uk', criticName: 'Dominic Maxwell' };
  const res = applyReviewFieldEdit(rec, { field: 'wrongAttribution', oldValue: null, newValue: true }, stamp);
  assert.equal(res.ok, true);
  assert.equal(res.record.wrongAttribution, true);
  const { approvedFixBinding } = require('./approved-fix-flag.js');
  assert.deepEqual(res.record.approvedFixes, [{ fixId: 'bro-4202', field: 'wrongAttribution', at: stamp.at, newValue: true, boundTo: approvedFixBinding(res.record) }]);
  assert.equal(rec.wrongAttribution, undefined, 'input record is not mutated');
});

test('clears a stale rejection (english-2025 NYT, BRO-4202)', () => {
  const rec = { rejectedAt: '2026-03-02T23:19:38.824Z', rejectedBy: 'ensemble-scoreability-check' };
  const res = applyReviewFieldEdit(rec, { field: 'rejectedAt', oldValue: '2026-03-02T23:19:38.824Z', newValue: null }, stamp);
  assert.equal(res.ok, true);
  assert.equal(res.record.rejectedAt, null);
});

test('refuses fields outside the allowlist (scores, text, lock)', () => {
  for (const field of ['assignedScore', 'llmScore', 'originalScoreNormalized', 'originalScoreSource', 'originalScoreCleared', 'scoreSource', 'fullText', '_locked', 'approvedFixes']) {
    assert.equal(REVIEW_TEXT_EDITABLE_FIELDS.includes(field), false, field);
    const res = applyReviewFieldEdit({}, { field, oldValue: null, newValue: 1 }, stamp);
    assert.equal(res.ok, false, field);
  }
  // url is allowlisted only as a guarded REPAIR (BRO-4430, see
  // coverage-date-url-slot.test.mjs): a real review url is never replaceable.
  const real = { outletId: 'nytimes', url: 'https://www.nytimes.com/2026/01/01/theater/x-review.html' };
  const res = applyReviewFieldEdit(real, { field: 'url', oldValue: real.url, newValue: 'https://www.nytimes.com/2026/01/02/theater/y-review.html' }, stamp);
  assert.equal(res.ok, false);
  assert.match(res.reason, /not provably wrong/);
});

test('compare-and-set: refuses when the value changed since the plan was written', () => {
  const res = applyReviewFieldEdit({ criticName: 'Jesse Green' }, { field: 'criticName', oldValue: 'Jesse Schulman', newValue: 'X' }, stamp);
  assert.equal(res.ok, false);
  assert.match(res.reason, /changed since plan/);
});

test('refuses _locked records and non-scalar values', () => {
  assert.equal(applyReviewFieldEdit({ _locked: true }, { field: 'criticName', oldValue: null, newValue: 'A' }, stamp).ok, false);
  assert.equal(applyReviewFieldEdit({}, { field: 'criticName', oldValue: null, newValue: { a: 1 } }, stamp).ok, false);
});

test('locked reviews allow only a manual non-review exclusion through the writer', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'locked-nonreview-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'show'));
  const file = 'show/guardian--critic.json';
  const rec = { showId: 'show', _locked: true, isNonReview: false, isNonReviewReason: 'old reason', assignedScore: 47 };
  fs.writeFileSync(path.join(root, file), JSON.stringify(rec));
  const { executeReviewFieldEditIn } = require('./review-field-edit.js');
  const reason = 'manual (not a review): feature';
  for (const action of [
    { field: 'isNonReviewReason', oldValue: 'old reason', newValue: reason },
    { field: 'isNonReview', oldValue: false, newValue: true },
  ]) {
    const res = executeReviewFieldEditIn(root, { file, ...action }, stamp);
    assert.equal(res.ok, true, res.reason);
  }
  const after = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  assert.equal(after._locked, true);
  assert.equal(after.assignedScore, 47);
  assert.equal(after.isNonReview, true);
  assert.equal(after.isNonReviewReason, reason);
  for (const action of [
    { field: 'isNonReview', oldValue: true, newValue: false },
    { field: 'isNonReviewReason', oldValue: reason, newValue: 'automatic' },
    { field: 'criticName', oldValue: null, newValue: 'Other' },
    { field: 'isNonReview', oldValue: null, newValue: true },
  ]) assert.equal(applyReviewFieldEdit(after, action, stamp).ok, false);
});

test('clearing duplicateOf requires a clear reason first', () => {
  const res = applyReviewFieldEdit({ duplicateOf: 'a.json' }, { field: 'duplicateOf', oldValue: 'a.json', newValue: null }, stamp);
  assert.equal(res.ok, false);
  const ok = applyReviewFieldEdit({ duplicateOf: 'a.json', duplicateClearReason: 'x' }, { field: 'duplicateOf', oldValue: 'a.json', newValue: null }, stamp);
  assert.equal(ok.ok, true);
});

test('resolveReviewPath keeps paths inside review-texts', () => {
  const root = '/tmp/rt';
  assert.equal(resolveReviewPath(root, 'english-2025/nytimes--jesse-green.json'), path.join(root, 'english-2025/nytimes--jesse-green.json'));
  for (const bad of ['../x/y.json', 'english-2025/../../etc.json', '/abs/x.json', 'english-2025/x.txt', 'a/b/c.json', 'x.json', null]) {
    assert.equal(resolveReviewPath(root, bad), null, String(bad));
  }
});

// Ship-check finding: the write guard can add side effects (auto-flag
// wrongProduction on a date edit, duplicateOf on a URL collision). Those must
// fail the action instead of reporting success.
test('unexpectedChanges: ignores the edited field and the stamp, reports anything else', () => {
  const { unexpectedChanges } = require('./review-field-edit.js');
  const before = { criticName: 'A', publishDate: '2024-01-01', wrongProduction: undefined };
  assert.deepEqual(unexpectedChanges(before, { ...before, publishDate: '2024-02-01', approvedFixes: [{}] }, 'publishDate'), []);
  assert.deepEqual(
    unexpectedChanges(before, { ...before, publishDate: '2024-02-01', wrongProduction: true, duplicateOf: 'x.json' }, 'publishDate'),
    ['duplicateOf', 'wrongProduction'],
  );
  assert.deepEqual(unexpectedChanges({ a: null }, {}, 'b'), [], 'null and missing are the same');
});

// BRO-4275: score override and pull quote, each value-checked.
test('humanReviewScore: integer 1-100 only, stamped like any other edit', () => {
  const ok = applyReviewFieldEdit({ llmScore: { score: 81 } }, { field: 'humanReviewScore', oldValue: null, newValue: 90 }, stamp);
  assert.equal(ok.ok, true);
  assert.equal(ok.record.humanReviewScore, 90);
  assert.equal(ok.record.approvedFixes.at(-1).field, 'humanReviewScore');
  for (const bad of [0, 101, 88.5, '90', true]) {
    assert.equal(applyReviewFieldEdit({}, { field: 'humanReviewScore', oldValue: null, newValue: bad }, stamp).ok, false, String(bad));
  }
  // A clear would be silently restored by the write guard, so it is refused up front.
  assert.equal(applyReviewFieldEdit({ humanReviewScore: 70 }, { field: 'humanReviewScore', oldValue: 70, newValue: null }, stamp).ok, false);
});

test('humanReviewScoreProvisional must be boolean; humanReviewNote non-empty', () => {
  assert.equal(applyReviewFieldEdit({}, { field: 'humanReviewScoreProvisional', oldValue: null, newValue: false }, stamp).ok, true);
  assert.equal(applyReviewFieldEdit({}, { field: 'humanReviewScoreProvisional', oldValue: null, newValue: 'no' }, stamp).ok, false);
  assert.equal(applyReviewFieldEdit({}, { field: 'humanReviewNote', oldValue: null, newValue: 'rave misread' }, stamp).ok, true);
  assert.equal(applyReviewFieldEdit({}, { field: 'humanReviewNote', oldValue: null, newValue: '  ' }, stamp).ok, false);
  assert.equal(applyReviewFieldEdit({ humanReviewNote: 'x' }, { field: 'humanReviewNote', oldValue: 'x', newValue: null }, stamp).ok, false);
});

test('llmPullQuote must be verbatim from fullText (quote marks and spacing ignored)', () => {
  const rec = { fullText: 'For what is clearly one of the past decade\u2019s most loved plays, this Broadway debut is a beautiful homecoming.' };
  const ok = applyReviewFieldEdit(rec, { field: 'llmPullQuote', oldValue: null, newValue: "this Broadway debut is a  beautiful homecoming." }, stamp);
  assert.equal(ok.ok, true);
  assert.equal(applyReviewFieldEdit(rec, { field: 'llmPullQuote', oldValue: null, newValue: 'An invented rave that the critic never wrote.' }, stamp).ok, false);
  assert.equal(applyReviewFieldEdit({}, { field: 'llmPullQuote', oldValue: null, newValue: 'No stored text to check this against.' }, stamp).ok, false);
  assert.equal(applyReviewFieldEdit(rec, { field: 'llmPullQuote', oldValue: null, newValue: 'too short' }, stamp).ok, false);
});

// BRO-5796: an edit the extractor's write guard refuses would be re-extracted over.
test('llmPullQuote edit cut mid-word is refused', () => {
  const rec = { fullText: 'The play has lost its essential velocity in the move from Lincoln Center Theater, where it began.' };
  const r = applyReviewFieldEdit(rec, { field: 'llmPullQuote', oldValue: null, newValue: 'The play has lost its essential velocity in the move from Lincoln Cent' }, stamp);
  assert.equal(r.ok, false);
});

// BRO-4432: a plan-set flag beside a stale machine auto-clear stayed
// ineffective (isEffectivelyWrongProductionOrShow reads the auto-clear first).
test('setting wrongProduction true retracts a stale auto-clear, reported as an expected side effect', () => {
  const { isEffectivelyWrongProductionOrShow } = require('./content-quality.js');
  const { unexpectedChanges } = require('./review-field-edit.js');
  const record = {
    url: 'https://www.theguardian.com/stage/2020/mar/01/pass-over-kiln-review',
    wrongProduction: false,
    wrongProductionAutoCleared: 'rebuild: WE/OB exempt from URL-year guard (was: URL contains year 2020)',
    wrongProductionAutoClearedAt: '2026-06-01',
  };
  const res = applyReviewFieldEdit(record, { field: 'wrongProduction', oldValue: false, newValue: true }, stamp);
  assert.equal(res.ok, true);
  assert.equal(res.record.wrongProductionAutoCleared, undefined);
  assert.equal(res.record.wrongProductionAutoClearedAt, undefined);
  assert.ok(res.sideEffectKeys.includes('wrongProductionAutoCleared'));
  assert.match(res.msg, /retracted/);
  assert.equal(isEffectivelyWrongProductionOrShow(res.record).effectivelyWrongProduction, true);
  // The executor passes sideEffectKeys, so the retraction is not "unexpected".
  assert.deepEqual(unexpectedChanges(record, res.record, 'wrongProduction', res.sideEffectKeys), []);
  assert.ok(unexpectedChanges(record, res.record, 'wrongProduction').includes('wrongProductionAutoCleared'));
});

test('setting a flag with no auto-clear present has no side effects', () => {
  const res = applyReviewFieldEdit({ url: 'u' }, { field: 'wrongProduction', oldValue: null, newValue: true }, stamp);
  assert.equal(res.ok, true);
  assert.deepEqual(res.sideEffectKeys, []);
  const off = applyReviewFieldEdit({ url: 'u', wrongProduction: true }, { field: 'wrongProduction', oldValue: true, newValue: false }, stamp);
  assert.deepEqual(off.sideEffectKeys, []);
});

// BRO-4888: duplicate-pointer plans. The write guard resolves a same-url pair on
// its own; that outcome must not be reported as an unexpected change, but a
// guard that SETS a pointer while the plan edits a reason field still must.
test('unexpectedChanges: duplicate-pointer side effects the guard is expected to make', () => {
  const { unexpectedChanges } = require('./review-field-edit.js');
  // Hemming: writing the clear reason makes the guard clear duplicateOf/duplicateReason.
  const hemmingBefore = { duplicateOf: 'bano.json', duplicateReason: 'criticName-override-collided-at-rename', duplicateClearReason: null };
  const hemmingAfter = { duplicateOf: null, duplicateReason: null, duplicateClearReason: 'auto-cleared at write: refusing cycle' };
  assert.deepEqual(unexpectedChanges(hemmingBefore, hemmingAfter, 'duplicateClearReason'), []);
  // Bano: setting duplicateOf makes the guard stamp its own duplicateReason.
  const banoBefore = { duplicateOf: null, duplicateReason: null };
  const banoAfter = { duplicateOf: 'hemming.json', duplicateReason: 'url-collision-detected-at-write' };
  assert.deepEqual(unexpectedChanges(banoBefore, banoAfter, 'duplicateOf'), []);
  // A reason the plan or a human wrote is not the guard's stamp, so it is reported.
  assert.deepEqual(unexpectedChanges({ duplicateOf: null, duplicateReason: 'human note' }, { duplicateOf: 'hemming.json', duplicateReason: null }, 'duplicateOf'), ['duplicateReason']);
});

test('unexpectedChanges: a guard that sets a duplicate pointer while a reason field is edited is still reported', () => {
  const { unexpectedChanges } = require('./review-field-edit.js');
  const before = { duplicateOf: null, duplicateReason: null };
  // The plan edits duplicateReason; the guard set duplicateOf on top: not the plan's intent.
  assert.deepEqual(unexpectedChanges(before, { duplicateOf: 'x.json', duplicateReason: 'y' }, 'duplicateReason'), ['duplicateOf']);
  // The plan edits duplicateClearReason; the guard SET duplicateOf instead of clearing it.
  assert.deepEqual(
    unexpectedChanges({ duplicateOf: null }, { duplicateOf: 'x.json', duplicateClearReason: 'z' }, 'duplicateClearReason'),
    ['duplicateOf'],
  );
  // Unrelated fields are never excused by the duplicate allowance.
  assert.deepEqual(
    unexpectedChanges({ duplicateOf: null }, { duplicateOf: 'x.json', wrongProduction: true }, 'duplicateOf'),
    ['wrongProduction'],
  );
});

test('unexpectedChanges: a guard that sets duplicateClearReason while the plan sets duplicateOf is reported', () => {
  const { unexpectedChanges } = require('./review-field-edit.js');
  assert.deepEqual(
    unexpectedChanges({ duplicateOf: null }, { duplicateOf: 'h.json', duplicateReason: 'url-collision-detected-at-write', duplicateClearReason: 'guard text' }, 'duplicateOf'),
    ['duplicateClearReason'],
  );
});

// BRO-4888 end to end with the REAL write guard: two review files with the same
// url, one stamped a duplicate of the other the wrong way round (the FT
// Hemming/Bano pair; the real Bano file also carries duplicateTextOf: Hemming,
// which is what makes the guard refuse the cycle). The two plan actions, run the way execute-approved-fix.js
// runs them (apply, safeWriteReview, read back, compare, unexpectedChanges),
// must both succeed and leave the Hemming file canonical.
test('FT pair: the plan actions succeed through the real write guard and leave Hemming canonical', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  process.env.EXCLUSION_LOGGER_AUDIT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rfe-audit-'));
  const { safeWriteReview } = require('./review-write-guard.js');
  const { unexpectedChanges } = require('./review-field-edit.js');
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rfe-ft-')), 'into-the-woods-west-end-2025');
  fs.mkdirSync(dir, { recursive: true });
  const body = 'Into the Woods is one of Stephen Sondheim\u2019s most popular musicals, but this Bridge Theatre staging is a spellbinding thing. '.repeat(40);
  const base = { showId: 'into-the-woods-west-end-2025', outlet: 'Financial Times', outletId: 'financialtimes', url: 'https://www.ft.com/content/9da2a948-bb09-4c48-9cf3-969d00f35e62', publishDate: '2025-12-12', fullText: body, textQuality: 'full' };
  const H = 'financialtimes--sarah-hemming.json';
  const B = 'financialtimes--tim-bano.json';
  fs.writeFileSync(path.join(dir, H), JSON.stringify({ ...base, criticName: 'Sarah Hemming', assignedScore: 95, duplicateOf: B, duplicateReason: 'criticName-override-collided-at-rename' }, null, 2));
  fs.writeFileSync(path.join(dir, B), JSON.stringify({ ...base, criticName: 'Tim Bano', assignedScore: 89, duplicateTextOf: H }, null, 2));
  const guardText = 'auto-cleared at write: refusing duplicateOf cycle with financialtimes--tim-bano.json (it already points back at us)';
  const plan = [
    { file: H, field: 'duplicateClearReason', oldValue: null, newValue: guardText },
    { file: B, field: 'duplicateOf', oldValue: null, newValue: H },
  ];
  for (const action of plan) {
    const p = path.join(dir, action.file);
    const record = JSON.parse(fs.readFileSync(p, 'utf8'));
    const res = applyReviewFieldEdit(record, action, stamp);
    assert.equal(res.ok, true, `${action.field}: ${res.reason}`);
    safeWriteReview(p, res.record, {});
    const after = JSON.parse(fs.readFileSync(p, 'utf8'));
    assert.deepEqual(after[action.field] === undefined ? null : after[action.field], action.newValue, `${action.field} kept by the write guard`);
    assert.deepEqual(unexpectedChanges(record, after, action.field, res.sideEffectKeys || []), [], `${action.field} unexpected changes`);
  }
  const hemming = JSON.parse(fs.readFileSync(path.join(dir, H), 'utf8'));
  const bano = JSON.parse(fs.readFileSync(path.join(dir, B), 'utf8'));
  assert.equal(hemming.duplicateOf ?? null, null, 'Hemming is canonical');
  assert.equal(bano.duplicateOf, H, 'the Bano copy is the duplicate');
});

// BRO-6905: an originalScore clear on a file that is ALREADY a same-url
// duplicate of its sibling was refused: the guard restamped duplicateReason
// (criticName-override-collided-at-rename -> url-collision-detected-at-write),
// which the executor reports as an unexpected change. The existing reason must survive.
test('originalScore clear on an existing same-url duplicate keeps its duplicateReason', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  process.env.EXCLUSION_LOGGER_AUDIT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rfe-audit-'));
  const { safeWriteReview } = require('./review-write-guard.js');
  const { unexpectedChanges } = require('./review-field-edit.js');
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rfe-dup-')), 'some-show-regional-2026');
  fs.mkdirSync(dir, { recursive: true });
  const base = { showId: 'some-show-regional-2026', outlet: 'Theargus', outletId: 'theargus', criticName: 'PA News Agency', url: 'https://www.theargus.co.uk/news/national/1.some-show-reviews/', fullText: 'Placeholder roundup body. '.repeat(80), textQuality: 'full' };
  const P = 'theargus--pa-news-agency.json';
  const U = 'theargus--unknown.json';
  fs.writeFileSync(path.join(dir, P), JSON.stringify({ ...base, assignedScore: 78 }, null, 2));
  fs.writeFileSync(path.join(dir, U), JSON.stringify({ ...base, assignedScore: 78, duplicateOf: P, duplicateReason: 'criticName-override-collided-at-rename', duplicateClearReason: null, originalScore: '5/5 stars', originalScoreNormalized: 100, originalScoreSource: 'word-stars' }, null, 2));
  const p = path.join(dir, U);
  const record = JSON.parse(fs.readFileSync(p, 'utf8'));
  const action = { field: 'originalScore', oldValue: '5/5 stars', newValue: null };
  const res = applyReviewFieldEdit(record, action, stamp);
  assert.equal(res.ok, true, res.reason);
  safeWriteReview(p, res.record, {});
  const after = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.equal(after.originalScore ?? null, null);
  assert.equal(after.duplicateOf, P);
  assert.equal(after.duplicateReason, 'criticName-override-collided-at-rename');
  assert.deepEqual(unexpectedChanges(record, after, 'originalScore', res.sideEffectKeys || []), []);
});

// BRO-4599: a human wrongShow flag over a SCRIPT-made wrongShowOverride was a
// silent no-op (wrongShowCleared reads the override first). Driven through the
// real write guard: without CLEAR_BREADCRUMBS entries the guard restored the override.
test('wrongShow flag retracts a script wrongShowOverride and survives the write guard', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  process.env.EXCLUSION_LOGGER_AUDIT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rfe-audit-'));
  const { safeWriteReview } = require('./review-write-guard.js');
  const { unexpectedChanges } = require('./review-field-edit.js');
  const { wrongShowCleared } = require('./review-guards.js');
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rfe-ws-')), 'magic-mike-live-west-end-2021');
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, 'timeout-london--andrzej-lukowski.json');
  const rec = {
    showId: 'magic-mike-live-west-end-2021', outletId: 'timeout-london', criticName: 'Andrzej Lukowski',
    url: 'https://www.timeout.com/london/theatre/example-review', fullText: 'Placeholder body. '.repeat(80),
    isCombinedReview: true, rejectionReason: null,
    wrongShowOverride: true,
    wrongShowOverrideReason: 'flag-combined-reviews.js: URL co-occurs across 2 show dirs — joint review',
    wrongShowOverrideAt: '2026-06-01T00:00:00.000Z',
  };
  fs.writeFileSync(p, JSON.stringify(rec, null, 2));
  const action = { field: 'wrongShow', oldValue: null, newValue: true };
  const res = applyReviewFieldEdit(rec, action, stamp);
  assert.equal(res.ok, true, res.reason);
  assert.deepEqual([...res.sideEffectKeys].sort().filter((k) => k.startsWith('wrongShowOverride')),
    ['wrongShowOverride', 'wrongShowOverrideAt', 'wrongShowOverrideReason']);
  safeWriteReview(p, res.record, {});
  const after = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.equal(after.wrongShow, true);
  assert.equal(after.wrongShowOverride, undefined, 'override not restored by the guard');
  assert.equal(wrongShowCleared(after), false, 'flag is effective at rebuild');
  assert.match(after._previousWrongShowClear.reason, /^flag-combined-reviews\.js/);
  assert.deepEqual(unexpectedChanges(rec, after, 'wrongShow', res.sideEffectKeys), []);
});

test('wrongShow flag refuses over wrongShowManualClear or a non-script override', () => {
  const manual = applyReviewFieldEdit({ wrongShowManualClear: true }, { field: 'wrongShow', oldValue: null, newValue: true }, stamp);
  assert.equal(manual.ok, false);
  const human = applyReviewFieldEdit({ wrongShowOverride: true, wrongShowOverrideReason: 'checked by hand: joint review of both shows' },
    { field: 'wrongShow', oldValue: null, newValue: true }, stamp);
  assert.equal(human.ok, false);
});

test('wrongShow flag refuses when a wrongProduction clear still masks it', () => {
  const res = applyReviewFieldEdit({ wrongProductionManualClear: true }, { field: 'wrongShow', oldValue: null, newValue: true }, stamp);
  assert.equal(res.ok, false);
  assert.match(res.reason, /still masks/);
});

test('wrongShow flag with no clear markers has no side effects', () => {
  const res = applyReviewFieldEdit({ outletId: 'x' }, { field: 'wrongShow', oldValue: null, newValue: true }, stamp);
  assert.equal(res.ok, true);
  assert.deepEqual(res.sideEffectKeys, []);
});

// BRO-5280: the-peewee-herman-show-2010 canadian-press--mark-kennedy got an
// approved wrongAttribution over crossOutletVerified + wrongArticleManualClear,
// and the leftover clears failed audit-self-contradictory-clears on main.
test('wrongAttribution flag retracts its paired clear breadcrumbs and survives the write guard', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  process.env.EXCLUSION_LOGGER_AUDIT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rfe-audit-'));
  const { safeWriteReview } = require('./review-write-guard.js');
  const { unexpectedChanges } = require('./review-field-edit.js');
  const { detectAllSelfContradictoryClears } = require('./flag-contradiction.js');
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rfe-wa-')), 'the-peewee-herman-show-2010');
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, 'canadian-press--mark-kennedy.json');
  const rec = {
    showId: 'the-peewee-herman-show-2010', outletId: 'canadian-press', criticName: 'Mark Kennedy',
    url: 'https://www.google.com/hostednews/canadianpress/article/example', contentTier: 'excerpt',
    crossOutletVerified: true, crossOutletVerifiedNote: 'AP wire syndicated under the original byline',
    wrongArticleManualClear: true,
  };
  fs.writeFileSync(p, JSON.stringify(rec, null, 2));
  const res = applyReviewFieldEdit(rec, { field: 'wrongAttribution', oldValue: null, newValue: true }, stamp);
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.record.crossOutletVerified, undefined);
  assert.equal(res.record.wrongArticleManualClear, undefined);
  assert.ok(res.sideEffectKeys.includes('crossOutletVerified') && res.sideEffectKeys.includes('wrongArticleManualClear'));
  assert.match(res.record.clearBreadcrumbRetracted, /approved fix bro-4202/);
  safeWriteReview(p, res.record, {});
  const after = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.equal(after.wrongAttribution, true);
  assert.equal(after.crossOutletVerified, undefined, 'breadcrumb not restored by the guard');
  assert.equal(after.crossOutletVerifiedNote, undefined, 'stale explanation of the clear is dropped too');
  assert.deepEqual(detectAllSelfContradictoryClears(after), []);
  assert.deepEqual(unexpectedChanges(rec, after, 'wrongAttribution', res.sideEffectKeys), []);
});

test('wrongAttribution flag refuses over a human wrong-article clear or one that also masks wrongFullText', () => {
  const act = { field: 'wrongAttribution', oldValue: null, newValue: true };
  const human = applyReviewFieldEdit({ url: 'u', wrongArticleManualClear: true, humanReviewedWrongArticle: false, nonReviewManualClear: true }, act, stamp);
  assert.equal(human.ok, false);
  assert.match(human.reason, /human wrong-article clear/);
  const ft = applyReviewFieldEdit({ url: 'u', wrongArticleManualClear: true, wrongFullText: true }, act, stamp);
  assert.equal(ft.ok, false);
  assert.match(ft.reason, /wrongFullText/);
});

test('setting a flag false or a non-paired flag leaves clear breadcrumbs alone', () => {
  const rec = { url: 'u', wrongAttribution: true, crossOutletVerified: true };
  const off = applyReviewFieldEdit(rec, { field: 'wrongAttribution', oldValue: true, newValue: false }, stamp);
  assert.equal(off.record.crossOutletVerified, true);
  assert.deepEqual(off.sideEffectKeys, []);
  const other = applyReviewFieldEdit({ url: 'u', crossOutletVerified: true, isNonReviewReason: 'manual (not a review): test' }, { field: 'isNonReview', oldValue: null, newValue: true }, stamp);
  assert.equal(other.record.crossOutletVerified, true);
});

test('hasApprovedFlag: only an approved true for that field counts', () => {
  const { hasApprovedFlag } = require('./review-field-edit.js');
  assert.equal(hasApprovedFlag({ approvedFixes: [{ field: 'wrongShow', newValue: true }] }, 'wrongShow'), true);
  assert.equal(hasApprovedFlag({ approvedFixes: [{ field: 'wrongShow', newValue: false }] }, 'wrongShow'), false);
  assert.equal(hasApprovedFlag({ approvedFixes: [{ field: 'wrongProduction', newValue: true }] }, 'wrongShow'), false);
  assert.equal(hasApprovedFlag({}, 'wrongShow'), false);
});

test('a url fix undoes an outlet-split relabel that was made from the wrong url (BRO-4190 Hercules)', () => {
  const { unexpectedChanges } = require('./review-field-edit.js');
  const bad = 'https://www.britishtheatre.com/shows/disneys-hercules/cast';
  const btg = 'https://www.britishtheatreguide.info/reviews/disney-s-hercul-theatre-royal-d-24528';
  const rec = {
    outletId: 'britishtheatrecom', outlet: 'BritishTheatre.com', criticName: 'Howard Loxton', url: bad,
    outletIdCorrectedFrom: 'british-theatre',
    outletIdCorrectedReason: `outlet-split: ${bad} resolves to britishtheatrecom (2026-10-12)`,
  };
  const r = applyReviewFieldEdit(rec, { field: 'url', oldValue: bad, newValue: btg }, { fixId: 'f', at: 'now' });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.record.outletId, 'british-theatre');
  assert.equal(r.record.outletIdCorrectedFrom, 'britishtheatrecom');
  assert.deepEqual(unexpectedChanges(rec, r.record, 'url'), []);
  // the marker left on the file does not excuse a later outletId change
  const later = { ...r.record, outletId: 'britishtheatrecom', url: 'https://www.britishtheatreguide.info/reviews/x-1' };
  assert.deepEqual(unexpectedChanges(r.record, later, 'url'), ['outletId']);
  // no split marker: a cross-outlet url is still refused
  const plain = { ...rec, outletIdCorrectedFrom: undefined, outletIdCorrectedReason: undefined };
  assert.match(applyReviewFieldEdit(plain, { field: 'url', oldValue: bad, newValue: btg }, { fixId: 'f', at: 'now' }).reason, /another outlet/);
  // a split made from some other url does not license the undo
  const other = { ...rec, outletIdCorrectedReason: 'outlet-split: https://www.britishtheatre.com/review-x/ resolves to britishtheatrecom (2026-10-12)' };
  assert.equal(applyReviewFieldEdit(other, { field: 'url', oldValue: bad, newValue: btg }, { fixId: 'f', at: 'now' }).ok, false);
});

// BRO-4849: originalScore corrects a rating a human checked on the outlet page; the
// rest of the rating set is derived (verified-original-score.js).
const { unexpectedChanges } = require('./review-field-edit.js');
const { getBestScore } = require('./rebuild-helpers.js');
const fixStamp = { fixId: 'bro-4849-f', at: '2026-10-12T00:00:00.000Z' };

test('originalScore: corrects a wrong stored star and derives the rating set', () => {
  // beetlejuice-west-end-2026 shinylife: stored 5/5, page shows 4/5
  const rec = { outletId: 'shinylife', originalScore: '5/5', originalScoreNormalized: 100, originalScoreSource: 'numeric-stars', scoreSource: 'numeric-stars', scoreConfidence: 'low', starRating: '5/5' };
  const res = applyReviewFieldEdit(rec, { field: 'originalScore', oldValue: '5/5', newValue: '4/5' }, fixStamp);
  assert.equal(res.ok, true, res.reason);
  const r = res.record;
  assert.equal(r.originalScore, '4/5');
  assert.equal(r.originalScoreNormalized, 80);
  assert.equal(r.originalScoreSource, 'manual-verified');
  assert.equal(r.scoreSource, 'manual-verified');
  assert.equal(r.scoreConfidence, null);
  assert.equal(r.starRating, null, 'a disagreeing starRating would keep binding the band');
  assert.equal(r.originalScoreCorrectedFrom, '5/5');
  assert.equal(r.previousOriginalScore, undefined, 'not stored as a star an adjudication relied on');
  assert.deepEqual(unexpectedChanges(rec, r, 'originalScore', res.sideEffectKeys), [], 'every derived key is declared');
  assert.equal(getBestScore(r).score, 80, 'the rebuild uses the corrected rating');
});

test('originalScore: a correction on a cleared file un-clears it (else the rebuild skips it)', () => {
  const rec = { outletId: 'shinylife', originalScore: null, originalScoreCleared: true, originalScoreClearedReason: 'p0 audit' };
  const res = applyReviewFieldEdit(rec, { field: 'originalScore', oldValue: null, newValue: '4/5' }, fixStamp);
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.record.originalScoreCleared, false, 'explicit false: a deleted protected field is restored');
  assert.match(res.record.originalScoreClearedReason, /^un-cleared .*was: p0 audit$/, 'rewritten, not nulled: the guard restores a nulled reason');
  assert.equal(getBestScore(res.record).score, 80);
});

test('originalScore: null clears with the write-guard breadcrumb and drops a star-sided adjudication', () => {
  // matilda telegraph: low-reliability star-class 3/5 contradicting the text
  const rec = { outletId: 'telegraph', originalScore: '3/5 stars', originalScoreNormalized: 60, originalScoreSource: 'star-class', scoreSource: 'star-class',
    adjudicatedScore: 60, adjudicationHistory: [{ sidedWith: 'stars' }], llmScore: 88 };
  const res = applyReviewFieldEdit(rec, { field: 'originalScore', oldValue: '3/5 stars', newValue: null }, fixStamp);
  assert.equal(res.ok, true, res.reason);
  const r = res.record;
  assert.equal(r.originalScore, null);
  assert.equal(r.originalScoreNormalized, null);
  assert.equal(r.originalScoreSource, null);
  assert.equal(r.originalScoreCleared, true);
  assert.match(r.originalScoreClearedReason, /bro-4849-f/);
  assert.equal(r.adjudicatedScore, null, 'an adjudication that sided with the wrong star is dropped');
  assert.deepEqual(unexpectedChanges(rec, r, 'originalScore', res.sideEffectKeys), []);
});

test('originalScore: refuses ambiguous, unparseable, outlet-less and stale edits', () => {
  const base = { outletId: 'ew', originalScore: 'B' };
  const bad = [
    [{ ...base }, '75', /unambiguous/],
    [{ ...base }, 'great', /unambiguous/],
    [{ originalScore: 'B' }, 'B+', /outletId/],
    [{ outletId: 'guardian', originalScore: 'B' }, 'B+', /does not parse/],
  ];
  for (const [rec, v, re] of bad) {
    const res = applyReviewFieldEdit(rec, { field: 'originalScore', oldValue: 'B', newValue: v }, fixStamp);
    assert.equal(res.ok, false, v);
    assert.match(res.reason, re);
  }
  assert.equal(applyReviewFieldEdit({ ...base }, { field: 'originalScore', oldValue: 'B', newValue: 'B+' }, fixStamp).ok, true, 'EW letter grade parses');
  assert.equal(applyReviewFieldEdit({ ...base }, { field: 'originalScore', oldValue: 'A', newValue: 'B+' }, fixStamp).ok, false, 'compare-and-set');
  assert.equal(applyReviewFieldEdit({ ...base, _locked: true }, { field: 'originalScore', oldValue: 'B', newValue: 'B+' }, fixStamp).ok, false, '_locked');
});

test('originalScore: un-clear and adjudication drop survive the real write guard on disk', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  process.env.EXCLUSION_LOGGER_AUDIT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rfe-audit-'));
  const { executeReviewFieldEditIn } = require('./review-field-edit.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rfe-os-'));
  const show = 'fixture-show-2026';
  fs.mkdirSync(path.join(root, show));
  const base = { showId: show, outlet: 'Daily Mail', outletId: 'daily-mail', criticName: 'Patrick Marmion', url: 'https://www.dailymail.co.uk/x' };
  const write = (f, d) => fs.writeFileSync(path.join(root, show, f), JSON.stringify({ ...base, ...d }, null, 2));
  const read = (f) => JSON.parse(fs.readFileSync(path.join(root, show, f), 'utf8'));
  write('a.json', { originalScore: '5/5 stars', originalScoreCleared: true, originalScoreClearedReason: 'audit' });
  write('b.json', { url: 'https://www.dailymail.co.uk/y', originalScore: '5/5 stars', adjudicatedScore: 40, adjudicationNote: 'sided with the stars', adjudicationHistory: [{ sidedWith: 'stars' }] });
  const a = executeReviewFieldEditIn(root, { file: `${show}/a.json`, field: 'originalScore', oldValue: '5/5 stars', newValue: '3/5 stars' }, fixStamp);
  assert.equal(a.ok, true, a.reason);
  const ra = read('a.json');
  assert.equal(ra.originalScoreCleared, false);
  assert.match(ra.originalScoreClearedReason, /^un-cleared/);
  const b = executeReviewFieldEditIn(root, { file: `${show}/b.json`, field: 'originalScore', oldValue: '5/5 stars', newValue: '3/5 stars' }, fixStamp);
  assert.equal(b.ok, true, b.reason);
  const rb = read('b.json');
  assert.equal(rb.adjudicatedScore, null, 'the guard must not restore a retracted adjudication');
  assert.equal(rb.adjudicationNote, null);
  assert.equal(rb.adjudicatedScoreInvalidated.score, 40);
});

test('originalScore: a verified rating is protected from the collector re-extracting over it', async () => {
  const fs = await import('node:fs');
  const { isHumanVerifiedRating } = require('./verified-original-score.js');
  const rec = { outletId: 'shinylife', originalScore: '5/5' };
  const res = applyReviewFieldEdit(rec, { field: 'originalScore', oldValue: '5/5', newValue: '4/5' }, fixStamp);
  // The scorer re-stamps scoreSource after the fix; the verified marker must still hold.
  assert.equal(isHumanVerifiedRating({ ...res.record, scoreSource: 'anchored-v6' }), true);
  assert.equal(isHumanVerifiedRating({ originalScoreSource: 'lbo-css-stars', originalScore: '4/5' }), false);
  // updateReviewJson is not exported, so pin that both extraction overwrites consult the predicate.
  const src = fs.readFileSync(new URL('../collect-review-texts.js', import.meta.url), 'utf8');
  assert.match(src, /hasUnverifiedSSScore = isSSSource && data\.originalScore && !humanVerified/);
  assert.match(src, /isUnverifiedOrAggregator =\s*!isLlmSource && !humanVerified/);
});

test('aggregator excerpts are clear-only (BRO-4251: Fat Ham text on Shucked\'s Variety quote)', () => {
  const bad = '"The funniest... "Fat Ham" recasts its source material."';
  const rec = { nycTheatreExcerpt: bad };
  const cleared = applyReviewFieldEdit(rec, { field: 'nycTheatreExcerpt', oldValue: bad, newValue: null }, stamp);
  assert.equal(cleared.ok, true);
  assert.equal(cleared.record.nycTheatreExcerpt, null);
  const rewrite = applyReviewFieldEdit(rec, { field: 'nycTheatreExcerpt', oldValue: bad, newValue: 'Some new excerpt text here' }, stamp);
  assert.equal(rewrite.ok, false);
  assert.match(rewrite.reason, /may only clear/);
  const stale = applyReviewFieldEdit(rec, { field: 'nycTheatreExcerpt', oldValue: 'something else', newValue: null }, stamp);
  assert.equal(stale.ok, false);
});

// BRO-5232: king-lear-2019 guardian--jesse-green.json (a web-search phantom
// carrying the real Guardian review's aggregator excerpt) could not be fixed by
// any plan: the write guard strips the cloned excerpt on every write and the
// executor refused the edit as an unexpected change. Driven through the real
// write guard on disk.
test('a verdict fix on a phantom row survives the guard stripping its cloned excerpt', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  process.env.EXCLUSION_LOGGER_AUDIT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rfe-audit-'));
  const { executeReviewFieldEditIn } = require('./review-field-edit.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rfe-ce-'));
  const show = 'king-lear-2019';
  fs.mkdirSync(path.join(root, show));
  const excerpt = 'Jackson’s Lear is magnificent in its specificity, a performance that feels both ancient and startlingly contemporary.';
  const body = `Glenda Jackson returns to Broadway as Lear. ${excerpt} `.repeat(30);
  const write = (f, d) => fs.writeFileSync(path.join(root, show, f), JSON.stringify(d, null, 2));
  const read = (f) => JSON.parse(fs.readFileSync(path.join(root, show, f), 'utf8'));
  write('guardian--alexis-soloski.json', { showId: show, outlet: 'The Guardian', outletId: 'guardian', criticName: 'Alexis Soloski', url: 'https://www.theguardian.com/stage/2019/apr/04/king-lear-shakespeare-glenda-jackson-broadway', fullText: body, contentTier: 'complete', dtliExcerpt: excerpt, showScoreExcerpt: excerpt });
  write('guardian--jesse-green.json', { showId: show, outlet: 'The Guardian', outletId: 'guardian', criticName: 'Jesse Green', source: 'web-search', sources: ['web-search'], url: 'https://www.theguardian.com/stage/2019/apr/04/king-lear-review-glenda-jackson-cort-theatre-broadway', contentTier: 'excerpt', dtliExcerpt: excerpt, showScoreExcerpt: excerpt });
  const a = executeReviewFieldEditIn(root, { file: `${show}/guardian--jesse-green.json`, field: 'wrongAttribution', oldValue: null, newValue: true }, stamp);
  assert.equal(a.ok, true, a.reason);
  assert.match(a.msg, /stripped cloned dtliExcerpt, showScoreExcerpt/);
  const ghost = read('guardian--jesse-green.json');
  assert.equal(ghost.wrongAttribution, true);
  assert.equal(ghost.dtliExcerpt, null);
  assert.equal(read('guardian--alexis-soloski.json').dtliExcerpt, excerpt, 'the owner keeps its excerpt');
  // An excerpt nulled without the guard's rule naming it is still reported.
  const { unexpectedChanges } = require('./review-field-edit.js');
  assert.deepEqual(unexpectedChanges({ dtliExcerpt: 'q', wrongAttribution: null }, { dtliExcerpt: null, wrongAttribution: true }, 'wrongAttribution'), ['dtliExcerpt']);
});

test('crossOutletDuplicate: clear-only, with a non-empty breadcrumb (BRO-3870)', () => {
  const rec = { crossOutletDuplicate: true, crossOutletPrimaryFile: 's/gone.json' };
  assert.equal(applyReviewFieldEdit({ ...rec }, { field: 'crossOutletDuplicate', oldValue: false, newValue: true }, stamp).ok, false);
  assert.equal(applyReviewFieldEdit({ crossOutletDuplicate: false }, { field: 'crossOutletDuplicate', oldValue: false, newValue: true }, stamp).ok, false);
  const why = applyReviewFieldEdit({ ...rec }, { field: 'crossOutletClearReason', oldValue: null, newValue: 'primary gone, twin wrongProduction' }, stamp);
  assert.equal(why.ok, true, why.reason);
  assert.equal(applyReviewFieldEdit({ ...rec }, { field: 'crossOutletClearReason', oldValue: null, newValue: ' ' }, stamp).ok, false);
  assert.equal(applyReviewFieldEdit({ ...rec }, { field: 'crossOutletDuplicate', oldValue: true, newValue: false }, stamp).ok, false, 'reason must come first');
  const res = applyReviewFieldEdit({ ...rec, crossOutletClearReason: 'why' }, { field: 'crossOutletDuplicate', oldValue: true, newValue: false }, stamp);
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.record.crossOutletDuplicate, false);
});

// BRO-3065: a url naming another show, already held in that show's folder, is
// provably wrong for this file (Here There Are Blueberries held WhatsOnStage's
// Here We Are review url).
test('url repair: allowed when another show folder already holds the current url', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const { urlOwnedByOtherShow } = require('./review-slot-guards.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rfe-oos-'));
  const wrong = 'https://www.whatsonstage.com/news/here-we-are-at-the-national-theatre-review_1676732/';
  fs.mkdirSync(path.join(root, 'here-we-are-west-end-2025'));
  fs.writeFileSync(path.join(root, 'here-we-are-west-end-2025', 'whatsonstage--sarah-crompton.json'),
    JSON.stringify({ outletId: 'whatsonstage', criticName: 'Sarah Crompton', url: wrong }));
  const detect = (folder, url) => (url.includes('here-we-are') ? { matchedShowId: 'here-we-are-west-end-2025' } : null);
  const args = { reviewTextsDir: root, folder: 'here-there-are-blueberries-west-end-2026', url: wrong, detect };
  assert.deepEqual(urlOwnedByOtherShow(args), { showId: 'here-we-are-west-end-2025', filename: 'whatsonstage--sarah-crompton.json' });
  // url not held there, or detector silent, or the holder already flagged: no proof
  assert.equal(urlOwnedByOtherShow({ ...args, url: wrong.replace('1676732', '1') }), null);
  assert.equal(urlOwnedByOtherShow({ ...args, detect: () => null }), null);
  fs.writeFileSync(path.join(root, 'here-we-are-west-end-2025', 'whatsonstage--sarah-crompton.json'),
    JSON.stringify({ outletId: 'whatsonstage', url: wrong, wrongShow: true }));
  assert.equal(urlOwnedByOtherShow(args), null);

  const rec = { outletId: 'whatsonstage', url: wrong };
  const good = 'https://www.whatsonstage.com/news/here-there-are-blueberries-at-stratford-east-review_1711989/';
  const action = { field: 'url', oldValue: wrong, newValue: good };
  assert.match(applyReviewFieldEdit(rec, action, stamp).reason, /not provably wrong/);
  const ok = applyReviewFieldEdit(rec, action, stamp, { currentUrlOwnedByOtherShow: true });
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.record.url, good);
});

// BRO-5295: the write guard honours a clear only when it is NEW (incoming carries the
// breadcrumb, disk does not). A rating re-added to an already-cleared file (Her Campus:
// "1992 starring" read as 2/5 the day after BRO-305 cleared it) therefore could not be
// removed by a plan: "write guard kept 2/5".
test('originalScore -> null removes a rating that was re-added to an already-cleared record', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  process.env.EXCLUSION_LOGGER_AUDIT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rfe-audit-'));
  const { executeReviewFieldEditIn } = require('./review-field-edit.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rfe-oc-'));
  const show = 'death-becomes-her-tour-2026';
  fs.mkdirSync(path.join(root, show));
  const file = path.join(root, show, 'hercampus--jessica-sprague.json');
  const base = { showId: show, outlet: 'Hercampus', outletId: 'hercampus', criticName: 'Jessica Sprague', url: 'https://www.hercampus.com/school/youngstown/death-becomes-her-review/', fullText: 'x'.repeat(400), contentTier: 'complete', originalScore: '2/5', originalScoreNormalized: 40, originalScoreSource: 'numeric-stars', scoreSource: 'numeric-stars', originalScoreCleared: true, originalScoreClearedReason: 'approved fix earlier: rating verified against the outlet page' };
  fs.writeFileSync(file, JSON.stringify(base, null, 2));
  const r = executeReviewFieldEditIn(root, { file: `${show}/hercampus--jessica-sprague.json`, field: 'originalScore', oldValue: '2/5', newValue: null }, stamp);
  assert.equal(r.ok, true, r.reason);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.originalScore, null);
  assert.equal(after.originalScoreNormalized, null);
  assert.equal(after.originalScoreSource, null);
  assert.equal(after.originalScoreCleared, true);
  assert.equal(after.fullText.length, 400, 'nothing else on the record changes');
});

test('BRO-4415: a syndication mark naming another file clears only on the heal decision (ctx.syndicatedHeal)', () => {
  const rec = { isSyndicatedDuplicate: true, syndicatedPrimaryFile: 'bug-2026/cbsnews--shania-russell.json' };
  const ctx = { folder: 'bug-2026', file: 'ew--shania-russell.json' };
  const flag = { field: 'isSyndicatedDuplicate', oldValue: true, newValue: false };
  const ptr = { field: 'syndicatedPrimaryFile', oldValue: rec.syndicatedPrimaryFile, newValue: null };
  for (const a of [flag, ptr]) {
    assert.equal(applyReviewFieldEdit(rec, a, stamp, ctx).ok, false, `${a.field}: refused without the heal decision`);
    assert.equal(applyReviewFieldEdit(rec, a, stamp, { ...ctx, syndicatedHeal: true }).ok, true, `${a.field}: allowed with it`);
  }
  assert.equal(applyReviewFieldEdit(rec, { ...flag, newValue: true }, stamp, { ...ctx, syndicatedHeal: true }).ok, false, 'never sets the mark');
});

test('BRO-5396: a dangling syndication pointer clears only with no live copy, and repoints only to the live copy the executor found', () => {
  const rec = { isSyndicatedDuplicate: true, syndicatedPrimaryFile: 'bug-2026/gone--pat.json' };
  const ctx = { folder: 'bug-2026', file: 'ny--pat.json' };
  const flag = { field: 'isSyndicatedDuplicate', oldValue: true, newValue: false };
  const clear = { field: 'syndicatedPrimaryFile', oldValue: rec.syndicatedPrimaryFile, newValue: null };
  const repoint = { field: 'syndicatedPrimaryFile', oldValue: rec.syndicatedPrimaryFile, newValue: 'bug-2026/live--pat.json' };
  for (const a of [flag, clear]) {
    assert.equal(applyReviewFieldEdit(rec, a, stamp, ctx).ok, false, `${a.field}: refused without the dangling context`);
    assert.equal(applyReviewFieldEdit(rec, a, stamp, { ...ctx, syndicatedDanglingClear: true }).ok, true, `${a.field}: cleared when no live copy`);
  }
  assert.equal(applyReviewFieldEdit(rec, repoint, stamp, ctx).ok, false, 'repoint refused without the executor finding a copy');
  assert.equal(applyReviewFieldEdit(rec, repoint, stamp, { ...ctx, syndicatedRepointTo: 'other--pat.json' }).ok, false, 'repoint refused to a different file');
  const ok = applyReviewFieldEdit(rec, repoint, stamp, { ...ctx, syndicatedRepointTo: 'live--pat.json' });
  assert.equal(ok.ok, true);
  assert.equal(ok.record.syndicatedPrimaryFile, 'bug-2026/live--pat.json');
});

test('isRoundupArticle is clear-only (BRO-4914): false passes, true and null are refused', () => {
  const rec = { outletId: 'theater-life', isRoundupArticle: true, roundupDetail: '4 other shows mentioned 3+ times' };
  const ok = applyReviewFieldEdit(rec, { field: 'isRoundupArticle', oldValue: true, newValue: false }, stamp);
  assert.equal(ok.ok, true);
  assert.equal(ok.record.isRoundupArticle, false);
  assert.ok(REVIEW_TEXT_EDITABLE_FIELDS.includes('isRoundupArticle'));
  for (const bad of [true, null]) {
    const res = applyReviewFieldEdit({ isRoundupArticle: false }, { field: 'isRoundupArticle', oldValue: false, newValue: bad }, stamp);
    assert.equal(res.ok, false, `newValue ${bad} must be refused`);
  }
  const stale = applyReviewFieldEdit(rec, { field: 'isRoundupArticle', oldValue: false, newValue: false }, stamp);
  assert.equal(stale.ok, false, 'oldValue must match current');
});

test('allowCrossMarket can be set true (a UK critic who reviewed the NYC production), never false or other values (BRO-5499)', () => {
  assert.ok(REVIEW_TEXT_EDITABLE_FIELDS.includes('allowCrossMarket'));
  const rec = { outletId: 'attitude', criticName: 'Kyle Torrence' };
  const ok = applyReviewFieldEdit(rec, { field: 'allowCrossMarket', oldValue: null, newValue: true }, stamp);
  assert.equal(ok.ok, true);
  assert.equal(ok.record.allowCrossMarket, true);
  assert.equal(applyReviewFieldEdit(rec, { field: 'allowCrossMarket', oldValue: null, newValue: false }, stamp).ok, false);
  assert.equal(applyReviewFieldEdit(rec, { field: 'allowCrossMarket', oldValue: null, newValue: 'yes' }, stamp).ok, false);
});

test('BRO-8265: heldOutFlagStands is settable (true only), the route the held-out queue alert names', () => {
  assert.ok(REVIEW_TEXT_EDITABLE_FIELDS.includes('heldOutFlagStands'));
  const rec = { outletId: 'nytimes', cvWrongArticleHighConfidence: true };
  const ok = applyReviewFieldEdit(rec, { field: 'heldOutFlagStands', oldValue: null, newValue: true }, stamp);
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.record.heldOutFlagStands, true);
  assert.equal(ok.record.cvWrongArticleHighConfidence, true, 'the exclusion is not released');
  for (const newValue of [false, null, 'true', 1]) {
    assert.equal(applyReviewFieldEdit(rec, { field: 'heldOutFlagStands', oldValue: null, newValue }, stamp).ok, false);
  }
});

test('BRO-6599: reviewed cross-show URL exceptions are true-only and preserve other fields', () => {
  const rec = { outletId: 'theater-life', assignedScore: 65, wrongProduction: true };
  const action = { field: 'allowCrossShowUrl', oldValue: null, newValue: true };
  const ok = applyReviewFieldEdit(rec, action, stamp);
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.record.allowCrossShowUrl, true);
  assert.equal(ok.record.assignedScore, 65);
  assert.equal(ok.record.wrongProduction, true);
  assert.equal(ok.record.approvedFixes.at(-1).field, 'allowCrossShowUrl');
  assert.equal(rec.allowCrossShowUrl, undefined, 'input is not mutated');
  for (const newValue of [false, null, 'true', 1, {}]) {
    assert.equal(applyReviewFieldEdit(rec, { ...action, newValue }, stamp).ok, false);
  }
  assert.equal(applyReviewFieldEdit({ ...rec, _locked: true }, action, stamp).ok, false);
  assert.equal(applyReviewFieldEdit({ ...rec, allowCrossShowUrl: true }, action, stamp).ok, false,
    'a stale oldValue is refused');
});

// BRO-5858: stranger-things WhatsOnStage. A stale bulk fabricatedEntry kept Alex
// Wood's real review out, so the rebuild scored a same-url twin under the wrong critic.
test('fabricatedEntry can only be cleared (BRO-5858)', () => {
  const rec = { outletId: 'whatsonstage', criticName: 'Alex Wood', fabricatedEntry: true };
  const cleared = applyReviewFieldEdit(rec, { field: 'fabricatedEntry', oldValue: true, newValue: false }, stamp);
  assert.equal(cleared.ok, true, cleared.reason);
  assert.equal(cleared.record.fabricatedEntry, false);
  assert.equal(applyReviewFieldEdit({ ...rec, fabricatedEntry: false }, { field: 'fabricatedEntry', oldValue: false, newValue: true }, stamp).ok, false);
});

// BRO-5557: a tag index url is provably wrong. A Ghost in Your Ear's TheaterMania
// review was auto-pinned onto theatermania.com/tags/<show>/, which the rebuild
// drops, and classifyReviewUrl alone did not call it wrong, so it could not be repaired.
test('url repair: a tag-index url is repairable to the real review url', () => {
  const tags = 'https://www.theatermania.com/tags/a-ghost-in-your-ear/';
  const real = 'https://www.theatermania.com/news/review-a-ghost-in-your-ear-the-curse-of-daddy-issues-in-an-audiobook_1857147/';
  const res = applyReviewFieldEdit({ outletId: 'theatermania', url: tags }, { field: 'url', oldValue: tags, newValue: real }, stamp);
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.record.url, real);
  // a real review url is still never replaced
  const keep = applyReviewFieldEdit({ outletId: 'theatermania', url: real }, { field: 'url', oldValue: real, newValue: tags }, stamp);
  assert.equal(keep.ok, false);
});

test('aggregatorStars: sourceless stars clear and queue a rescore (BRO-6018)', () => {
  const rec = { outletId: 'mail-on-sunday', aggregatorStars: '4/5', assignedScore: 91, rescoreCompletedAt: '2026-10-01T00:00:00.000Z' };
  const res = applyReviewFieldEdit(rec, { field: 'aggregatorStars', oldValue: '4/5', newValue: null }, stamp);
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.record.aggregatorStars, null);
  assert.equal(res.record.needsRescore, true);
  assert.match(res.record.rescoreReason, /sourceless aggregatorStars cleared/);
  assert.equal(res.record.rescoreCompletedAt, undefined);
  assert.ok(res.sideEffectKeys.includes('needsRescore'), 'rescore flags are declared side effects, not surprises');
  assert.equal(rec.needsRescore, undefined, 'input record is not mutated');
});

test('aggregatorStars: refuses stars with a source, writes, and a stale oldValue', () => {
  const sourced = { aggregatorStars: '4/5', aggregatorStarsSource: 'json-ld' };
  assert.equal(applyReviewFieldEdit(sourced, { field: 'aggregatorStars', oldValue: '4/5', newValue: null }, stamp).ok, false);
  const bare = { aggregatorStars: '4/5' };
  assert.equal(applyReviewFieldEdit(bare, { field: 'aggregatorStars', oldValue: '4/5', newValue: '5/5' }, stamp).ok, false);
  assert.equal(applyReviewFieldEdit(bare, { field: 'aggregatorStars', oldValue: '3/5', newValue: null }, stamp).ok, false);
});

test('aggregatorStars clear survives the real writer and leaves the file queued for rescore (BRO-6018)', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agg-stars-clear-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'show'));
  const file = 'show/mail-on-sunday--critic.json';
  fs.writeFileSync(path.join(root, file), JSON.stringify({ showId: 'show', outletId: 'mail-on-sunday', criticName: 'A Critic', assignedScore: 91, aggregatorStars: '5/5', rescoreCompletedAt: '2026-09-05T08:58:39.929Z' }));
  const { executeReviewFieldEditIn } = require('./review-field-edit.js');
  const res = executeReviewFieldEditIn(root, { file, field: 'aggregatorStars', oldValue: '5/5', newValue: null }, stamp);
  assert.equal(res.ok, true, res.reason);
  const after = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  assert.equal(after.aggregatorStars == null, true, 'the guard must not restore the cleared stars');
  assert.equal(after.needsRescore, true);
  // A round-up scraper refilling the empty field (sourceless) must not bring the copied stars back.
  const { safeWriteReview } = require('./review-write-guard.js');
  safeWriteReview(path.join(root, file), { ...after, aggregatorStars: '5/5' }, {});
  const refilled = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  assert.equal(refilled.aggregatorStars == null, true, 'a sourceless refill must not undo the approved clear');
});

test('scoreProvenance: stamps page-parsed on a body-less LLM-relabelled file only (BRO-6052)', () => {
  const rec = { outletId: 'thestage', originalScore: 60, scoreSource: 'llm-v6', fullText: null };
  const res = applyReviewFieldEdit(rec, { field: 'scoreProvenance', oldValue: null, newValue: 'page-parsed' }, stamp);
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.record.scoreProvenance, 'page-parsed');
  const { bodylessScoreProvenance } = require('./review-guards');
  assert.equal(bodylessScoreProvenance(rec), 'aggregator-inherited');
  assert.equal(bodylessScoreProvenance(res.record), 'page-parsed');
  assert.equal(rec.scoreProvenance, undefined, 'input record is not mutated');
});

test('scoreProvenance: refuses other values, true aggregator sources, bodies, scoreless and stamped files', () => {
  const base = { originalScore: 60, scoreSource: 'llm-v6', fullText: null };
  const edit = (rec, newValue = 'page-parsed', oldValue = null) => applyReviewFieldEdit(rec, { field: 'scoreProvenance', oldValue, newValue }, stamp);
  assert.equal(edit(base, 'aggregator-inherited').ok, false);
  assert.equal(edit({ ...base, scoreSource: 'london-box-office' }).ok, false);
  assert.equal(edit({ ...base, fullText: 'x'.repeat(300) }).ok, false);
  assert.equal(edit({ originalScore: null, scoreSource: 'llm-v6' }).ok, false);
  assert.equal(edit({ ...base, scoreProvenance: 'aggregator-inherited' }, 'page-parsed', 'aggregator-inherited').ok, false);
});

test('scoreProvenance: refuses relabelled aggregator relays and mismatched-page files (BRO-6052 review)', () => {
  const base = { originalScore: 60, scoreSource: 'anchored-v6', fullText: null };
  const edit = (rec) => applyReviewFieldEdit(rec, { field: 'scoreProvenance', oldValue: null, newValue: 'page-parsed' }, stamp);
  assert.equal(edit({ ...base, aggregatorStarsSource: 'lbo-star-rating' }).ok, false);
  assert.equal(edit({ ...base, originalScoreSource: 'show-score-stars' }).ok, false);
  assert.equal(edit({ ...base, incompleteReason: 'url_content_mismatch' }).ok, false);
  assert.equal(edit({ ...base, incompleteReason: 'paywall' }).ok, true);
});

test('scoreProvenance: any content-verdict incompleteReason refuses (BRO-6052 ship-check)', () => {
  const base = { originalScore: 60, scoreSource: 'anchored-v6', fullText: null };
  for (const incompleteReason of ['wrong_content', 'roundup_only', 'no_url', 'url_dead', 'scraper_garbage']) {
    const res = applyReviewFieldEdit({ ...base, incompleteReason }, { field: 'scoreProvenance', oldValue: null, newValue: 'page-parsed' }, stamp);
    assert.equal(res.ok, false, incompleteReason);
  }
});

test('scoreProvenance: an access-failure incompleteReason (paywall, scraper_timeout) is allowed', () => {
  for (const incompleteReason of ['paywall', 'scraper_timeout']) {
    const res = applyReviewFieldEdit({ originalScore: 60, scoreSource: 'anchored-v6', fullText: null, incompleteReason }, { field: 'scoreProvenance', oldValue: null, newValue: 'page-parsed' }, stamp);
    assert.equal(res.ok, true, incompleteReason);
  }
});

test('outletId relabels an AP wire page to ap through the real writer (BRO-5289)', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-relabel-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'show'));
  const file = 'show/wsj--mark-kennedy.json';
  const url = 'https://online.wsj.com/article/AP216f8806ddad4b8b9837a6702e4b81cb.html';
  fs.writeFileSync(path.join(root, file), JSON.stringify({ showId: 'show', outletId: 'wsj', outlet: 'The Wall Street Journal', criticName: 'Mark Kennedy', url, fullText: 'NEW YORK — a review.' }));
  const { executeReviewFieldEditIn } = require('./review-field-edit.js');
  const res = executeReviewFieldEditIn(root, { file, field: 'outletId', oldValue: 'wsj', newValue: 'ap' }, stamp);
  assert.equal(res.ok, true, res.reason);
  const after = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  assert.equal(after.outletId, 'ap');
  assert.equal(after.outlet, 'Associated Press');
  assert.equal(after.outletIdCorrectedFrom, 'wsj');
  assert.equal(after.url, url);
});

test('outletId relabel to ap also clears the AP-scan duplicate flags so the review is not excluded (BRO-5289)', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-relabel-flags-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'show'));
  const url = 'https://online.wsj.com/article/AP216f8806ddad4b8b9837a6702e4b81cb.html';
  const { executeReviewFieldEditIn } = require('./review-field-edit.js');
  for (const pointer of ['show/ap--associated-press.json', 'show/wsj--mark-kennedy.json']) {
    const file = 'show/wsj--mark-kennedy.json';
    fs.writeFileSync(path.join(root, file), JSON.stringify({ showId: 'show', outletId: 'wsj', outlet: 'The Wall Street Journal', criticName: 'Mark Kennedy', url, fullText: 'NEW YORK — a review.', isSyndicatedDuplicate: true, syndicatedPrimaryFile: pointer, _apContentDetected: true }));
    const res = executeReviewFieldEditIn(root, { file, field: 'outletId', oldValue: 'wsj', newValue: 'ap' }, stamp);
    assert.equal(res.ok, true, res.reason);
    const after = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
    assert.equal(after.outletId, 'ap');
    assert.ok(!after.isSyndicatedDuplicate, pointer);
    assert.ok(!after.syndicatedPrimaryFile, pointer);
    assert.ok(!after._apContentDetected);
  }
});

test('an ap row with an AP wire url can drop its leftover AP-scan duplicate flags even when the pointer target is an empty stub (BRO-5289)', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-stub-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'show'));
  const url = 'https://online.wsj.com/article/AP216f8806ddad4b8b9837a6702e4b81cb.html';
  const body = 'NEW YORK — a review of the revival with plenty of words. '.repeat(30);
  fs.writeFileSync(path.join(root, 'show/ap--associated-press.json'), JSON.stringify({ showId: 'show', outletId: 'ap', url, fullText: '' }));
  fs.writeFileSync(path.join(root, 'show/wsj--other.json'), JSON.stringify({ showId: 'show', outletId: 'wsj', url: 'https://stream.wsj.com/x', fullText: body }));
  fs.writeFileSync(path.join(root, 'show/ap--mark-kennedy.json'), JSON.stringify({ showId: 'show', outletId: 'ap', url, fullText: body, isSyndicatedDuplicate: true, syndicatedPrimaryFile: 'show/ap--associated-press.json', _apContentDetected: true }));
  const { executeReviewFieldEditIn } = require('./review-field-edit.js');
  const a = executeReviewFieldEditIn(root, { file: 'show/ap--mark-kennedy.json', field: 'isSyndicatedDuplicate', oldValue: true, newValue: false }, stamp);
  assert.equal(a.ok, true, a.reason);
  const b = executeReviewFieldEditIn(root, { file: 'show/ap--mark-kennedy.json', field: 'syndicatedPrimaryFile', oldValue: 'show/ap--associated-press.json', newValue: null }, stamp);
  assert.equal(b.ok, true, b.reason);
  // a non-ap row with the same leftovers is not covered
  fs.writeFileSync(path.join(root, 'show/wsj--other.json'), JSON.stringify({ showId: 'show', outletId: 'wsj', url, fullText: body, isSyndicatedDuplicate: true, syndicatedPrimaryFile: 'show/ap--associated-press.json', _apContentDetected: true }));
  const c = executeReviewFieldEditIn(root, { file: 'show/wsj--other.json', field: 'isSyndicatedDuplicate', oldValue: true, newValue: false }, stamp);
  assert.equal(c.ok, false);
});

test('outletId relabel is refused for any other outlet, a non-AP url, or a stale oldValue', () => {
  const wire = { outletId: 'wsj', url: 'https://online.wsj.com/article/AP216f8806ddad4b8b9837a6702e4b81cb.html' };
  const act = { field: 'outletId', oldValue: 'wsj', newValue: 'ap' };
  assert.equal(applyReviewFieldEdit(wire, act, stamp).ok, true);
  assert.equal(applyReviewFieldEdit(wire, { ...act, newValue: 'nytimes' }, stamp).ok, false);
  assert.equal(applyReviewFieldEdit({ outletId: 'wsj', url: 'https://www.wsj.com/articles/hamilton-review-1438821601' }, act, stamp).ok, false);
  assert.equal(applyReviewFieldEdit({ ...wire, outletId: 'nypost' }, act, stamp).ok, false);
  assert.equal(applyReviewFieldEdit({ ...wire, _locked: true }, act, stamp).ok, false);
});

test('outletId relabel tests the url path, not a query string (BRO-5289)', () => {
  const rec = { outletId: 'nytimes', url: 'https://www.nytimes.com/2013/x.html?ref=/article/AP216f8806ddad4b8b9837a6702e4b81cb' };
  assert.equal(applyReviewFieldEdit(rec, { field: 'outletId', oldValue: 'nytimes', newValue: 'ap' }, stamp).ok, false);
});

test('outletId relabel (BRO-5995): to the registry outlet the record label names, never higher tier, ap path unchanged', () => {
  const rec = { outletId: 'cleveland-plain-dealer', outlet: "Cleveland's Star 102", url: 'https://www.audacy.com/star102cleveland/latest/x' };
  const act = (v, r = rec) => applyReviewFieldEdit(r, { field: 'outletId', oldValue: r.outletId, newValue: v }, stamp);
  const ok = act('clevelands-star-102');
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.record.outletId, 'clevelands-star-102');
  assert.equal(ok.record.outletIdCorrectedFrom, 'cleveland-plain-dealer');
  assert.match(ok.record.outletIdCorrectedReason, /own outlet label/);
  assert.doesNotMatch(ok.record.outletIdCorrectedReason, /Associated Press/);
  // not in registry / label does not name the target / tier promotion
  assert.match(act('no-such-outlet-xyz').reason, /not in the outlet registry/);
  assert.match(act('nytimes').reason, /does not name nytimes/);
  const promo = act('nytimes', { ...rec, outlet: 'The New York Times' });
  assert.equal(promo.ok, false);
  assert.match(promo.reason || '', /raise the review's tier/);
  // AP side effects never fire on a label relabel
  const synd = act('clevelands-star-102', { ...rec, _apContentDetected: true, isSyndicatedDuplicate: true });
  assert.equal(synd.record.isSyndicatedDuplicate, true);
  // ap path unchanged
  assert.match(act('ap').reason, /needs an AP wire url/);
});

// BRO-6488: a plan url edit on an auto-pinned file whose url another critic's
// file holds goes through the real executor, and the pin lift is not refused as
// an unexpected side effect.
test('approved url edit repairs an auto-pinned url another critic holds', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const { executeReviewFieldEditIn } = require('./review-field-edit.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro6488-exec-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const WRONG = 'https://www.whatsonstage.com/news/arcadia-at-the-soon-to-be-tom-stoppard-theatre-review_1726588/';
  const RIGHT = 'https://www.whatsonstage.com/news/tom-stoppards-arcadia-at-the-old-vic-review_1711215/';
  fs.mkdirSync(path.join(root, 'arcadia-west-end-2026'));
  fs.writeFileSync(path.join(root, 'arcadia-west-end-2026/whatsonstage--alex-wood.json'),
    JSON.stringify({ showId: 'arcadia-west-end-2026', outletId: 'whatsonstage', criticName: 'Alex Wood', url: WRONG, publishDate: '2026-07-01' }));
  const file = 'arcadia-west-end-2026/whatsonstage--sarah-crompton.json';
  fs.writeFileSync(path.join(root, file), JSON.stringify({
    showId: 'arcadia-west-end-2026', outletId: 'whatsonstage', criticName: 'Sarah Crompton', url: WRONG, publishDate: '2026-07-01',
    urlVerified: true, urlVerifiedAuto: true, urlVerifiedNote: 'Auto-pinned 2026-08-17',
  }));
  const res = executeReviewFieldEditIn(root, { file, field: 'url', oldValue: WRONG, newValue: RIGHT }, stamp);
  assert.equal(res.ok, true, res.reason);
  const after = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  assert.equal(after.url, RIGHT);
  assert.equal(after.urlVerifiedAuto, undefined);
});

// BRO-6676: a human-approved negative flag binds to the url + body it judged.
test('hasApprovedFlag: a bound approval stops applying once the body or url changes (The Heart / bro-4953)', () => {
  const { hasApprovedFlag } = require('./review-field-edit.js');
  const placeholder = { url: 'https://www.nytimes.com/2026/10/29/theater/the-heart-review.html', nycTheatreExcerpt: "'The Heart of Rock and Roll' is not going to be the subject of think pieces" };
  const res = applyReviewFieldEdit(placeholder, { field: 'wrongShow', oldValue: null, newValue: true }, stamp);
  assert.equal(res.ok, true);
  assert.equal(hasApprovedFlag(res.record, 'wrongShow'), true, 'still binds to the content it judged');
  assert.equal(hasApprovedFlag({ ...res.record, fullText: 'A bracing new musical pulses with life. '.repeat(40) }, 'wrongShow'), false, 'real body arrived');
  assert.equal(hasApprovedFlag({ ...res.record, url: 'https://www.nytimes.com/2026/10/29/theater/other.html' }, 'wrongShow'), false, 'url changed');
  assert.equal(hasApprovedFlag({ approvedFixes: [{ field: 'wrongShow', newValue: true }], fullText: 'x' }, 'wrongShow'), true, 'legacy unbound entries keep applying');
});

test('hasApprovedFlag: excerpt churn and whitespace re-cleans keep a bound approval (BRO-4599 guard)', () => {
  const { hasApprovedFlag } = require('./review-field-edit.js');
  const res = applyReviewFieldEdit({ url: 'https://example.com/a', fullText: 'A bracing   new musical.\n', metaExcerpt: 'old' }, { field: 'wrongShow', oldValue: null, newValue: true }, stamp);
  assert.equal(hasApprovedFlag({ ...res.record, metaExcerpt: 'refreshed', dtliExcerpt: 'new excerpt' }, 'wrongShow'), true, 'excerpt churn');
  assert.equal(hasApprovedFlag({ ...res.record, fullText: 'a bracing new musical.' }, 'wrongShow'), true, 'whitespace/case re-clean');
  const ex = applyReviewFieldEdit({ url: 'https://example.com/b', dtliExcerpt: 'x' }, { field: 'wrongShow', oldValue: null, newValue: true }, stamp);
  assert.equal(hasApprovedFlag({ ...ex.record, playbillExcerpt: 'later excerpt' }, 'wrongShow'), true, 'later aggregator excerpt');
});

test('hasApprovedFlag: a cosmetic url swap (https, www, tracking params) keeps a bound approval', () => {
  const { hasApprovedFlag } = require('./review-field-edit.js');
  const res = applyReviewFieldEdit({ url: 'http://www.example.com/a/', fullText: 'Body text.' }, { field: 'wrongShow', oldValue: null, newValue: true }, stamp);
  assert.equal(hasApprovedFlag({ ...res.record, url: 'https://example.com/a?utm_source=x' }, 'wrongShow'), true);
  assert.equal(hasApprovedFlag({ ...res.record, url: 'https://example.com/b' }, 'wrongShow'), false);
});

test('_auditAllowCrossMarket can be set true only (BRO-6323)', () => {
  assert.ok(REVIEW_TEXT_EDITABLE_FIELDS.includes('_auditAllowCrossMarket'));
  const rec = { criticName: 'A', publishDate: '2024-01-01' };
  const ok = applyReviewFieldEdit(rec, { field: '_auditAllowCrossMarket', oldValue: null, newValue: true }, stamp);
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.record._auditAllowCrossMarket, true);
  assert.equal(applyReviewFieldEdit(rec, { field: '_auditAllowCrossMarket', oldValue: null, newValue: false }, stamp).ok, false);
  assert.equal(applyReviewFieldEdit(rec, { field: '_auditAllowCrossMarket', oldValue: null, newValue: 'yes' }, stamp).ok, false);
});

// BRO-6716: a stale wrong-author flag clears only when the refetched body no longer names the flagged author.
test('fullTextWrongAuthor: clear-only, and only when the detected author is gone from a real body', () => {
  const stamp = { fixId: 'bro-6716-g', at: '2026-11-02T00:00:00.000Z' };
  const body = 'It is a bold writer indeed who decides to tell a recently uncovered story about the Holocaust. '.repeat(8);
  const rec = { url: 'https://www.newstatesman.com/x', criticName: 'Rachel Cunliffe', fullText: body,
    fullTextWrongAuthor: true, _authorMismatch: 'Byline says Sally Rooney, file says rachel-cunliffe' };
  const clear = { field: 'fullTextWrongAuthor', oldValue: true, newValue: false };
  assert.equal(applyReviewFieldEdit(rec, clear, stamp).ok, true);
  // The flagged author still in the text: the flag stands.
  assert.equal(applyReviewFieldEdit({ ...rec, fullText: body + ' By Sally Rooney' }, clear, stamp).ok, false);
  // A non-breaking space or other case still names her.
  assert.equal(applyReviewFieldEdit({ ...rec, fullText: body + ' BY SALLY\u00a0ROONEY' }, clear, stamp).ok, false);
  // No real body (the flagger deleted it, nothing refetched): the flag stands.
  assert.equal(applyReviewFieldEdit({ ...rec, fullText: 'short' }, clear, stamp).ok, false);
  // AP-wire flags name no author: never cleared this way.
  assert.equal(applyReviewFieldEdit({ ...rec, _authorMismatch: 'AP wire content detected in non-AP file: x' }, clear, stamp).ok, false);
  // Collector shape ("Byline at <pos>: "<name>"").
  assert.equal(applyReviewFieldEdit({ ...rec, _authorMismatch: 'Byline at top: "Sally Rooney", expected "Rachel Cunliffe"' }, clear, stamp).ok, true);
  // Never set true through a plan.
  assert.equal(applyReviewFieldEdit({ ...rec, fullTextWrongAuthor: false }, { field: 'fullTextWrongAuthor', oldValue: false, newValue: true }, stamp).ok, false);
});

// BRO-7326: url repairs for two files a pre-fix writer corrupted (Daily Beast ?via=twitter_page, Vulture wrong article).
test('url edit: stripping a tracking param is allowed, other changes on a real url are not', () => {
  const base = 'https://www.thedailybeast.com/frankie-review';
  const rec = { outletId: 'dailybeast', url: `${base}?via=twitter_page` };
  const ok = applyReviewFieldEdit(rec, { field: 'url', oldValue: rec.url, newValue: base }, stamp);
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.record.url, base);
  assert.equal(ok.record.needsRefetch, true);
  const other = applyReviewFieldEdit(rec, { field: 'url', oldValue: rec.url, newValue: `${base}-2` }, stamp);
  assert.equal(other.ok, false);
});

test('url edit: a high-confidence verified non-review article url may be swapped for a same-host url only', () => {
  const rec = {
    outletId: 'vulture', url: 'https://www.vulture.com/2019/11/diablo-cody-interview.html',
    contentVerification: { isValid: false, wrongArticle: true, confidence: 'high', articleType: 'interview' },
  };
  const good = applyReviewFieldEdit(rec, { field: 'url', oldValue: rec.url, newValue: 'https://www.vulture.com/2019/12/review-jagged-little-pill.html' }, stamp);
  assert.equal(good.ok, true, good.reason);
  const otherHost = applyReviewFieldEdit(rec, { field: 'url', oldValue: rec.url, newValue: 'https://www.nytimes.com/2019/12/05/theater/review-jagged.html' }, stamp);
  assert.equal(otherHost.ok, false);
  const real = { ...rec, contentVerification: { ...rec.contentVerification, articleType: 'review' } };
  const refused = applyReviewFieldEdit(real, { field: 'url', oldValue: real.url, newValue: 'https://www.vulture.com/2019/12/review-jagged-little-pill.html' }, stamp);
  assert.equal(refused.ok, false);
});

test('url edit (BRO-7326 review): scheme/case/path changes are not tracking strips, pinned or low-confidence urls are not swapped', () => {
  const base = 'https://www.thedailybeast.com/Frankie-Review';
  const rec = { outletId: 'dailybeast', url: `${base}?via=twitter_page` };
  assert.equal(applyReviewFieldEdit(rec, { field: 'url', oldValue: rec.url, newValue: base.toLowerCase() }, stamp).ok, false);
  assert.equal(applyReviewFieldEdit(rec, { field: 'url', oldValue: rec.url, newValue: base.replace('https', 'http') }, stamp).ok, false);
  const cv = { isValid: false, wrongArticle: true, confidence: 'high', articleType: 'interview' };
  const mk = (extra) => ({ outletId: 'vulture', url: 'https://www.vulture.com/2019/11/x.html', contentVerification: cv, ...extra });
  const to = 'https://www.vulture.com/2019/12/review-y.html';
  for (const r of [mk({ urlVerified: true }), mk({ urlManualOverride: true }), mk({ contentVerification: { ...cv, confidence: 'medium' } }), mk({ contentVerification: { ...cv, isValid: true } })]) {
    assert.equal(applyReviewFieldEdit(r, { field: 'url', oldValue: r.url, newValue: to }, stamp).ok, false);
  }
});

// BRO-4318: an auto-adjudication that "sided with LLM" against a printed rating a human
// then checked and found right (EW's C- on a pan published as 25). The plan clears the
// adjudication so the star stands; the write guard must keep the clear, and the rebuild
// must stop publishing the adjudicated score.
test('BRO-10200: an auto-accepted score with no model score behind it may be cleared without a rating', () => {
  const made = { fullText: null, adjudicatedScore: 65, adjudicationNote: 'Auto-accepted after 3 uncertain adjudications - LLM original score retained' };
  const clear = { field: 'adjudicatedScore', oldValue: 65, newValue: null };
  const res = applyReviewFieldEdit(made, clear, fixStamp);
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.record.adjudicatedScore, null);
  assert.equal(applyReviewFieldEdit({ ...made, llmScore: { score: 65 } }, clear, fixStamp).ok, false, 'a kept model score is real');
  assert.equal(applyReviewFieldEdit({ ...made, adjudicationNote: 'Auto-adjudicated (high confidence): x' }, clear, fixStamp).ok, false);
});

test('adjudicatedScore: clear only, on a stored rating, through the write guard', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  process.env.EXCLUSION_LOGGER_AUDIT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rfe-audit-'));
  const { executeReviewFieldEditIn } = require('./review-field-edit.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rfe-adj-'));
  fs.mkdirSync(path.join(root, 'some-show-2013'));
  const file = 'some-show-2013/ew--some-critic.json';
  const rec = {
    showId: 'some-show-2013', outletId: 'ew', outlet: 'Entertainment Weekly', criticName: 'Some Critic',
    url: 'https://ew.com/article/some-show-review/', fullText: 'Placeholder review body. '.repeat(80), textQuality: 'full',
    originalScore: 'C-', originalScoreNormalized: 57, originalScoreSource: 'llm-extracted-gemini',
    llmScore: { score: 50, confidence: 'high' }, assignedScore: 25,
    adjudicatedScore: 25, adjudicationNote: 'Auto-adjudicated (high confidence, sided with llm): a clear pan.',
  };
  fs.writeFileSync(path.join(root, file), JSON.stringify(rec, null, 2));
  const before = getBestScore(rec);
  assert.equal(before.source, 'adjudicated', 'precondition: the adjudication publishes');

  // Refusals: a value, and a record with no stored rating to stand.
  assert.equal(applyReviewFieldEdit(rec, { field: 'adjudicatedScore', oldValue: 25, newValue: 50 }, fixStamp).ok, false);
  const noStar = { ...rec, originalScore: null };
  assert.equal(applyReviewFieldEdit(noStar, { field: 'adjudicatedScore', oldValue: 25, newValue: null }, fixStamp).ok, false);

  const res = executeReviewFieldEditIn(root, { file, field: 'adjudicatedScore', oldValue: 25, newValue: null }, fixStamp);
  assert.equal(res.ok, true, res.reason);
  const after = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  assert.equal(after.adjudicatedScore ?? null, null, 'write guard kept the clear');
  assert.equal(after.adjudicationNote ?? null, null);
  assert.equal(after.adjudicatedScoreInvalidated.score, 25, 'dropped score kept for audit');
  assert.equal(after.originalScore, 'C-', 'the star stands');
  assert.notEqual(getBestScore(after).source, 'adjudicated');
});

test('excerpt clear uses a digest compare-and-set without exposing the text', () => {
  const { createHash } = require('node:crypto');
  const excerpt = 'Private review text for a different show';
  const oldValueHash = createHash('sha256').update(excerpt).digest('hex');
  const action = { field: 'westEndTheatreExcerpt', oldValueHash, newValue: null };
  const ok = applyReviewFieldEdit({ westEndTheatreExcerpt: excerpt }, action, stamp);
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.record.westEndTheatreExcerpt, null);
  assert.equal(JSON.stringify(ok).includes(excerpt), false);
  assert.equal(applyReviewFieldEdit({ westEndTheatreExcerpt: 'changed' }, action, stamp).ok, false);
  assert.equal(applyReviewFieldEdit({ url: excerpt }, { ...action, field: 'url' }, stamp).ok, false);
  assert.equal(applyReviewFieldEdit({ westEndTheatreExcerpt: excerpt }, { ...action, newValue: 'replacement' }, stamp).ok, false);
});

// BRO-8209: two shows' Talkin' Broadway reviews at the same dated page (Falls for Jodie's Michael Dale
// review on The Hairy Ape's 10_05_26.html; TB's index lists it at 10_05_26b.html). The url has no show
// slug, so only the "page held by another show" proof can make the current url provably wrong.
test('url repair: a TB dated page held by another show may move to the same-day a/b/c page, nothing else', async (t) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const { executeReviewFieldEditIn } = require('./review-field-edit.js');
  const { isTbSameDaySuffixRepair, tbDatedPageHeldByOtherShow } = require('./review-slot-guards.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rfe-tbdated-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const page = 'https://www.talkinbroadway.com/page/ob/10_05_26.html';
  const put = (dir, file, rec) => {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, dir, file), JSON.stringify(rec));
  };
  put('falls-for-jodie-off-broadway-2026', 'talkinbroadway--michael-dale.json', { showId: 'falls-for-jodie-off-broadway-2026', outletId: 'talkinbroadway', criticName: 'Michael Dale', url: page });
  const edit = (newValue, file = 'falls-for-jodie-off-broadway-2026/talkinbroadway--michael-dale.json') =>
    executeReviewFieldEditIn(root, { file, field: 'url', oldValue: page, newValue }, stamp);
  // no other show holds the page: not provably wrong
  assert.equal(edit(page.replace('.html', 'b.html')).ok, false);
  put('the-hairy-ape-irish-repertory-theatre-off-broadway-2026', 'talkinbroadway--marc-miller.json', { outletId: 'talkinbroadway', criticName: 'Marc Miller', url: page });
  assert.deepEqual(tbDatedPageHeldByOtherShow({ reviewTextsDir: root, folder: 'falls-for-jodie-off-broadway-2026', url: page }),
    { showId: 'the-hairy-ape-irish-repertory-theatre-off-broadway-2026', filename: 'talkinbroadway--marc-miller.json' });
  // a different date, or the same page, is refused even with the proof
  assert.equal(edit('https://www.talkinbroadway.com/page/ob/10_06_26.html').ok, false);
  assert.equal(edit(page).ok, false);
  assert.equal(isTbSameDaySuffixRepair(page, page.replace('.html', 'b.html')), true);
  assert.equal(isTbSameDaySuffixRepair(page, page), false);
  // the holder already flagged wrongShow: no proof
  put('the-hairy-ape-irish-repertory-theatre-off-broadway-2026', 'talkinbroadway--marc-miller.json', { outletId: 'talkinbroadway', url: page, wrongShow: true });
  assert.equal(edit(page.replace('.html', 'b.html')).ok, false);
  // with the proof back, the same-day suffix repair applies
  put('the-hairy-ape-irish-repertory-theatre-off-broadway-2026', 'talkinbroadway--marc-miller.json', { outletId: 'talkinbroadway', criticName: 'Marc Miller', url: page });
  // the real Dale file carries firstSeenAt: the url-change invariant resets it and stamps firstSeenAtPriorUrl,
  // which the executor must count as the edit's own side effect (the first CI apply was refused on it)
  put('falls-for-jodie-off-broadway-2026', 'talkinbroadway--michael-dale.json', { showId: 'falls-for-jodie-off-broadway-2026', outletId: 'talkinbroadway', criticName: 'Michael Dale', url: page, firstSeenAt: '2026-10-06T00:00:00.000Z' });
  const res = edit(page.replace('.html', 'b.html'));
  assert.equal(res.ok, true, res.reason);
  const dale = JSON.parse(fs.readFileSync(path.join(root, 'falls-for-jodie-off-broadway-2026', 'talkinbroadway--michael-dale.json'), 'utf8'));
  assert.equal(dale.firstSeenAtPriorUrl, '2026-10-06T00:00:00.000Z');
  assert.equal(dale.url, page.replace('.html', 'b.html'));
  // a human url lock on this file, or a third show already on the destination page, refuses the move
  put('falls-for-jodie-off-broadway-2026', 'talkinbroadway--michael-dale.json', { showId: 'falls-for-jodie-off-broadway-2026', outletId: 'talkinbroadway', criticName: 'Michael Dale', url: page, urlVerified: true });
  assert.equal(edit(page.replace('.html', 'b.html')).ok, false, 'human url lock');
  put('falls-for-jodie-off-broadway-2026', 'talkinbroadway--michael-dale.json', { showId: 'falls-for-jodie-off-broadway-2026', outletId: 'talkinbroadway', criticName: 'Michael Dale', url: page });
  put('some-third-show-off-broadway-2026', 'talkinbroadway--x.json', { outletId: 'talkinbroadway', url: page.replace('.html', 'b.html') });
  assert.equal(edit(page.replace('.html', 'b.html')).ok, false, 'destination already held by a third show');
  // padded and unpadded months are separate pages
  assert.equal(isTbSameDaySuffixRepair('https://www.talkinbroadway.com/page/ob/09_29_26.html', 'https://www.talkinbroadway.com/page/ob/9_29_26a.html'), false);
});

test('_duplicateOfCleared: a plan may only clear the legacy breadcrumb (BRO-8592)', () => {
  const crumb = 'auto:2026-04-12 different critics (steven suskin vs michael giltz)';
  const ok = applyReviewFieldEdit({ outletId: 'huffpost', _duplicateOfCleared: crumb }, { field: '_duplicateOfCleared', oldValue: crumb, newValue: null }, stamp);
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.record._duplicateOfCleared, null);
  const write = applyReviewFieldEdit({ outletId: 'huffpost' }, { field: '_duplicateOfCleared', oldValue: null, newValue: 'auto:x' }, stamp);
  assert.equal(write.ok, false);
  assert.match(write.reason, /only clear/);
});

test('duplicateTextOf: a plan may only clear it (BRO-8592)', () => {
  const ok = applyReviewFieldEdit({ outletId: 'huffpost', duplicateTextOf: 'huffpost--michael-giltz.json' }, { field: 'duplicateTextOf', oldValue: 'huffpost--michael-giltz.json', newValue: null }, stamp);
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.record.duplicateTextOf, null);
  const write = applyReviewFieldEdit({ outletId: 'huffpost' }, { field: 'duplicateTextOf', oldValue: null, newValue: 'x.json' }, stamp);
  assert.equal(write.ok, false);
});

test('duplicateTextOf and _duplicateOfCleared clears survive the write guard (BRO-8592)', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dup-clear-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'show'));
  const url = 'https://www.huffpost.com/steven-suskin/aisle-view-x_b_1.html';
  const text = 'Review body. '.repeat(60);
  const keep = 'show/huffpost--steven-suskin.json';
  const twin = 'show/huffpost--michael-giltz.json';
  const base = { showId: 'show', outletId: 'huffpost', url, fullText: text, contentTier: 'complete', isFullReview: true };
  fs.writeFileSync(path.join(root, keep), JSON.stringify({ ...base, criticName: 'Steven Suskin', duplicateTextOf: 'huffpost--michael-giltz.json', _duplicateOfCleared: 'auto:old' }));
  fs.writeFileSync(path.join(root, twin), JSON.stringify({ ...base, criticName: 'Michael Giltz' }));
  const { executeReviewFieldEditIn } = require('./review-field-edit.js');
  const steps = [
    { file: keep, field: 'duplicateTextOf', oldValue: 'huffpost--michael-giltz.json', newValue: null },
    { file: twin, field: 'duplicateOf', oldValue: null, newValue: 'huffpost--steven-suskin.json' },
    { file: keep, field: '_duplicateOfCleared', oldValue: 'auto:old', newValue: null },
  ];
  for (const s of steps) { const res = executeReviewFieldEditIn(root, s, stamp); assert.equal(res.ok, true, res.reason); }
  const k = JSON.parse(fs.readFileSync(path.join(root, keep), 'utf8'));
  const w = JSON.parse(fs.readFileSync(path.join(root, twin), 'utf8'));
  assert.equal(k.duplicateTextOf ?? null, null);
  assert.equal(k._duplicateOfCleared ?? null, null);
  assert.equal(k.duplicateOf ?? null, null, 'the keep file must not be re-marked as the duplicate');
  assert.equal(w.duplicateOf, 'huffpost--steven-suskin.json');
});

test('unexpectedChanges (BRO-8654): clearing _duplicateOfCleared tolerates the guard stamping a missing duplicateReason', () => {
  const { unexpectedChanges } = require('./review-field-edit.js');
  const before = { duplicateOf: 'a.json', _duplicateOfCleared: 'auto:x' };
  const after = { duplicateOf: 'a.json', duplicateReason: 'url-collision-detected-at-write' };
  assert.deepEqual(unexpectedChanges(before, after, '_duplicateOfCleared'), []);
  // a pointer the guard SETS during a clear stays a surprise
  assert.deepEqual(unexpectedChanges({ _duplicateOfCleared: 'auto:x' }, { duplicateOf: 'a.json', duplicateReason: 'url-collision-detected-at-write' }, '_duplicateOfCleared'), ['duplicateOf']);
});

test('url repair (BRO-10262): a discovery swap to an article dated outside the run may be undone, and only that swap', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const guard = require('./review-write-guard.js');
  const { executeReviewFieldEditIn } = require('./review-field-edit.js');
  const own = 'https://www.broadwayworld.com/connecticut/article/Review-World-Premiere-of-SUMMER-STOCK-Opens-To-A-Standing-Ovation-at-The-Goodspeed-Connecticut-20230801';
  const other = 'https://www.broadwayworld.com/austin/article/Review-NEWSIES-at-Impact-Arts-Summer-Stock-Austin-20260804';
  const show = { id: 'summer-stock-test-fixture', title: 'Summer Stock', venue: 'Goodspeed Opera House, East Haddam, CT', category: 'regional', market: 'regional', openingDate: '2023-07-26', closingDate: '2023-08-27' };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'url-swap-undo-'));
  guard._setShowsCacheForTest(new Map([[show.id, show]]));
  t.after(() => { guard._setShowsCacheForTest(null); fs.rmSync(root, { recursive: true, force: true }); });
  const file = `${show.id}/broadwayworld--unknown.json`;
  const rec = { showId: show.id, outletId: 'broadwayworld', criticName: 'Unknown', url: other, previousUrl: own, urlDiscoveryMethod: 'google-serp',
    _urlChangedClear: { from: own, to: other, at: '2026-12-29T14:31:54.708Z', cleared: [] }, wrongProduction: true, wrongProductionReason: 'wrong_city_hub' };
  const run = (over, newValue = own) => {
    fs.mkdirSync(path.join(root, show.id), { recursive: true });
    fs.writeFileSync(path.join(root, file), JSON.stringify({ ...rec, ...over }));
    return executeReviewFieldEditIn(root, { file, field: 'url', oldValue: other, newValue }, stamp);
  };
  assert.equal(run({ urlDiscoveryMethod: undefined }).ok, false, 'not a discovery swap');
  assert.equal(run({ urlCorrectedReason: 'approved fix x: current url was wrong for this file' }).ok, false, 'a plan had found the old url wrong');
  assert.equal(run({}, `${own}-other`).ok, false, 'only the url the swap replaced');
  const res = run({});
  assert.equal(res.ok, true, res.reason);
  const after = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  assert.equal(after.url, own);
  assert.notEqual(after.wrongProduction, true, 'the flag was about the other article');
  assert.equal(after.needsRefetch, true);
});

test('url repair (BRO-10262): a swap from before the _urlChangedClear stamp may be undone when the discovery stamped previousUrl itself', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const guard = require('./review-write-guard.js');
  const { executeReviewFieldEditIn } = require('./review-field-edit.js');
  const own = 'https://www.broadwayworld.com/article/BWW-Review-Brooks-Ashmanskas-Gives-a-Classic-Musical-Comedy-Star-Turn-in-Hilarious-and-Touching-THE-PROM-20181116';
  const other = 'https://www.broadwayworld.com/phoenix/article/Review-THE-PROM-at-The-Phoenix-Theatre-Company-20230618';
  const show = { id: 'the-prom-test-fixture', title: 'The Prom', venue: 'Longacre Theatre', category: 'broadway', market: 'broadway', openingDate: '2018-11-15', closingDate: '2019-08-11' };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'url-old-swap-undo-'));
  guard._setShowsCacheForTest(new Map([[show.id, show]]));
  t.after(() => { guard._setShowsCacheForTest(null); fs.rmSync(root, { recursive: true, force: true }); });
  const file = `${show.id}/broadwayworld--michael-dale.json`;
  const rec = { showId: show.id, outletId: 'broadwayworld', criticName: 'Michael Dale', url: other, previousUrl: own,
    urlDiscoveryMethod: 'google-serp', urlDiscoveredAt: '2026-02-10T20:41:23.718Z', wrongProduction: true };
  const run = (over) => {
    fs.mkdirSync(path.join(root, show.id), { recursive: true });
    fs.writeFileSync(path.join(root, file), JSON.stringify({ ...rec, ...over }));
    return executeReviewFieldEditIn(root, { file, field: 'url', oldValue: other, newValue: own }, stamp);
  };
  assert.equal(run({ urlDiscoveredAt: undefined }).ok, false, 'nothing says the discovery wrote previousUrl');
  assert.equal(run({ _urlChangedClear: { from: `${own}-x`, to: other } }).ok, false, 'a stamp that names another swap still refuses');
  const res = run({});
  assert.equal(res.ok, true, res.reason);
  const after = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  assert.equal(after.url, own);
  assert.notEqual(after.wrongProduction, true);
});

test('BRO-10380: a disproved wrong-byline mismatch can be cleared, never set', () => {
  const stamp = { fixId: 'bro-10380', at: '2027-01-02T00:00:00Z' };
  const flagged = { criticName: 'Frank Meccia', misattributedFullText: true, extractedByline: 'Jacob Davis', expectedCritic: 'Frank Meccia' };
  const edit = (record, field, oldValue, newValue) => applyReviewFieldEdit(record, { field, oldValue, newValue }, stamp);
  assert.equal(edit(flagged, 'extractedByline', 'Jacob Davis', null).ok, false, 'evidence stays while the flag is on');
  const cleared = edit(flagged, 'misattributedFullText', true, false);
  assert.equal(cleared.ok, true, cleared.reason);
  assert.equal(edit(cleared.record, 'extractedByline', 'Jacob Davis', null).ok, true);
  assert.equal(edit(cleared.record, 'expectedCritic', 'Frank Meccia', null).ok, true);
  assert.equal(edit(cleared.record, 'extractedByline', 'Jacob Davis', 'Someone Else').ok, false);
  assert.equal(edit({ criticName: 'A' }, 'misattributedFullText', null, true).ok, false);
  assert.equal(edit({ ...flagged, fullTextWrongAuthor: true }, 'misattributedFullText', true, false).ok, false);
});

// BRO-10544: the Observer's Cabaret review (printed 2021-12-19) linked to the critic's 2023 Romeo and Juliet column.
test('url: the one checked Observer Cabaret address repair, and nothing near it', () => {
  const wrong = 'https://www.theguardian.com/stage/2023/jun/18/romeo-and-juliet-almeida-rebecca-frecknall-review-when-winston-went-to-war-with-the-wireless-donmar-warehouse-jack-thorne-groundhog-day-old-vic';
  const good = 'https://www.theguardian.com/stage/2021/dec/19/cabaret-playhouse-review-eddie-redmayne-jessie-buckley-best-of-enemies-young-vic-james-graham-trouble-in-mind-national-theatre';
  const rec = { showId: 'cabaret-at-the-kit-kat-club-west-end-2021', outletId: 'observer', criticName: 'Susannah Clapp', source: 'theatre-record', publishDate: '2021-12-19', url: wrong, fullText: 'Everything about this Cabaret is big. The original vision' };
  const edit = (over, newValue = good) => applyReviewFieldEdit({ ...rec, ...over }, { field: 'url', oldValue: wrong, newValue }, stamp);
  const ok = edit({});
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.record.url, good);
  for (const over of [{ showId: 'cabaret-2024' }, { criticName: 'Kate Kellaway' }, { urlVerified: true }, { fullText: 'Another review' }, { publishDate: null }]) {
    assert.equal(edit(over).ok, false, JSON.stringify(over));
  }
  assert.equal(edit({}, `${good}-2`).ok, false);
});
