// BRO-9676: the class-A "another production's review" alarm stayed red for two reasons the
// date rule cannot see. (1) A verified review from late in a show's own run, dated next to an
// unrelated revival's opening. (2) A machine clear granted because the review was from a
// declared earlier run, which kept the review live after that run got its own page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { makeClassAVeto, isVerifiedOwnRunReview, shouldFlagClassALeak, isSupersededPriorRunClear, CLASS_A_FLAG_REASON } = require('./cross-market-contamination.js');
const { retractScriptWrongProductionClear } = require('./review-write-guard.js');
const { parseDate } = require('./date-utils.js');

// Real shows.json rows, trimmed.
const bridge = { id: 'guys-and-dolls-off-west-end-2023', title: 'Guys and Dolls', openingDate: '2023-03-14', previewsStartDate: '2023-03-03', closingDate: '2025-01-04', venue: 'Bridge Theatre', category: 'off-west-end', market: 'west-end' };
const illinois = { id: 'guys-and-dolls-regional-2024', title: 'Guys and Dolls', openingDate: '2024-04-19', closingDate: '2024-06-09', venue: 'Drury Lane- Oakbrook, Oakbrook Terrace, IL', category: 'regional', market: 'regional' };
const totoro = { id: 'my-neighbour-totoro-west-end-2025', title: 'My Neighbour Totoro', openingDate: '2025-03-20', previewsStartDate: '2025-03-08', closingDate: '2027-01-03', venue: 'Gillian Lynne Theatre', priorRuns: [{ venue: 'Barbican Theatre', openingDate: '2022-10-08', closingDate: '2023-01-21' }], category: 'west-end', market: 'west-end' };
const barbican = { id: 'my-neighbour-totoro-off-west-end-2022', title: 'My Neighbour Totoro', openingDate: '2022-10-08', closingDate: '2023-01-21', venue: 'Barbican Centre', category: 'off-west-end', market: 'west-end' };
const classify = makeClassAVeto([bridge, illinois, totoro, barbican], parseDate).classify;

const cv = { isValid: true, confidence: 'high', wrongProduction: false, wrongArticle: false, reviewedVenue: 'Bridge Theatre' };
const body = 'It has been a year since the Bridge Theatre production of Guys and Dolls opened.';
cv.contentHash = require('./content-verifier.js').contentHash(body);
const timeout = { fullText: body, outletId: 'timeout-london', publishDate: '2024-04-15', contentVerification: cv };

test('a verified review of the show\'s own venue, inside its own run, is not a leak', () => {
  assert.equal(classify(timeout, bridge).isClassA, false);
  assert.equal(classify(timeout, bridge).thisDiff > 180, true, 'still computable, so our own flag can release');
});

test('the exemption fails closed on every missing or contrary piece of evidence', () => {
  const leak = (d, show = bridge) => assert.equal(classify({ ...timeout, ...d }, show).isClassA, true, JSON.stringify(d));
  leak({ contentVerification: undefined });
  leak({ contentVerification: { ...cv, reviewedVenue: null } });
  leak({ contentVerification: { ...cv, reviewedVenue: illinois.venue } });
  leak({ contentVerification: { ...cv, confidence: 'medium' } });
  leak({ contentVerification: { ...cv, isValid: false } });
  leak({ contentVerification: { ...cv, wrongProduction: true } });
  leak({ contentVerification: { ...cv, reasoning: 'Superseded by clear-stale-wrong-production-flags.js recovery' } });
  leak({ fullText: 'a different article, fetched after the check' });
  leak({ contentVerification: { ...cv, contentHash: undefined } });
  leak({}, { ...bridge, closingDate: null });
  leak({}, { ...bridge, closingDate: '2024-01-01' });
  // Same venue every year with a copied closing date (the BRO-9237 shape) must still trip.
  assert.equal(isVerifiedOwnRunReview(timeout, bridge, { ...illinois, venue: 'Bridge Theatre' }, parseDate), false);
  assert.equal(isVerifiedOwnRunReview(timeout, bridge, { ...illinois, venue: undefined }, parseDate), false);
});

const priorRunClear = {
  outletId: 'financialtimes', criticName: 'Sarah Hemming', publishDate: '2022-10-19',
  wrongProductionManualClear: true, wrongProductionOverride: true,
  wrongProductionOverrideSetBy: 'clear-stale-wrong-production-flags.js',
  wrongProductionOverrideReason: 'clear-stale-wrong-production-flags.js: [2026-10-19 cleared collector wrongProduction — review dated inside a declared earlier run/tour leg; Sonnet (high-conf, given the declared runs) confirmed it is a review of My Neighbour Totoro]',
};

test('a prior-run machine clear yields once that run has its own page', () => {
  const ca = classify(priorRunClear, totoro);
  assert.equal(ca.isClassA, true);
  assert.equal(ca.sibId, barbican.id);
  assert.equal(shouldFlagClassALeak(priorRunClear, { classA: ca.isClassA, declaredRunHasPage: ca.declaredRunHasPage }), true);
  assert.equal(shouldFlagClassALeak({ ...priorRunClear, dateSource: 'llm-scoring' }, { classA: true, declaredRunHasPage: true }), true, 'the clear rested on the same date');
  assert.equal(shouldFlagClassALeak(priorRunClear, { classA: false }), false, 'no page for that run: the clear stands');
  const d = structuredClone(priorRunClear);
  retractScriptWrongProductionClear(d);
  assert.equal(d.wrongProductionManualClear, undefined);
  assert.equal(d.wrongProductionOverride, undefined);
});

test('an unrelated revival opening nearby does not supersede the clear', () => {
  const revival = { ...barbican, id: 'my-neighbour-totoro-regional-2022', openingDate: '2022-10-20', venue: 'Oakbrook Playhouse', category: 'regional', market: 'regional' };
  const ca = makeClassAVeto([totoro, revival], parseDate).classify(priorRunClear, totoro);
  assert.equal(ca.isClassA, true);
  assert.equal(ca.declaredRunHasPage, false);
  assert.equal(shouldFlagClassALeak(priorRunClear, { classA: true, declaredRunHasPage: false }), false);
  assert.equal(makeClassAVeto([{ ...totoro, priorRuns: [] }, barbican], parseDate).classify(priorRunClear, { ...totoro, priorRuns: [] }).declaredRunHasPage, false);
});

test('people\'s clears and other scripts\' clears still win', () => {
  for (const d of [
    { publishDate: '2022-10-19', wrongProductionManualClear: true },
    { ...priorRunClear, wrongProductionOverrideSetBy: 'tom' },
    { ...priorRunClear, wrongProductionOverrideReason: 'clear-stale-wrong-production-flags.js: own window' },
    { ...priorRunClear, wrongProductionCleared: true },
    { ...priorRunClear, _locked: true },
  ]) assert.equal(shouldFlagClassALeak(d, { classA: true, declaredRunHasPage: true }), false, JSON.stringify(d));
  assert.equal(shouldFlagClassALeak(priorRunClear, { classA: true, declaredRunHasPage: true, humanCleared: true }), false);
  assert.equal(shouldFlagClassALeak(priorRunClear, { classA: true, declaredRunHasPage: true, dateUnreliable: true }), false);
  assert.equal(isSupersededPriorRunClear(null), false);
});

test('wiring: audit shares the exemption, rebuild retracts the clear before stamping', () => {
  const audit = fs.readFileSync(new URL('../audit-review-contamination.js', import.meta.url), 'utf8');
  assert.match(audit, /!isVerifiedOwnRunReview\(d, show, showById\.get\(best\.id\), parseDate\)/);
  const rebuild = fs.readFileSync(new URL('../rebuild-all-reviews.js', import.meta.url), 'utf8');
  assert.match(rebuild, /declaredRunHasPage: ca\.declaredRunHasPage/);
  const i = rebuild.indexOf('d.wrongProductionReason = CLASS_A_FLAG_REASON;');
  assert.match(rebuild.slice(i - 300, i), /retractScriptWrongProductionClear\(d\)/);
});

test('no ping-pong: the prior-run clearer never picks up a class-A flag', () => {
  const src = fs.readFileSync(new URL('../clear-stale-wrong-production-flags.js', import.meta.url), 'utf8');
  const m = src.match(/classifyPriorRunWrongProduction[\s\S]*?require\('(\.\/lib\/[\w-]+)'\)/);
  const { classifyPriorRunWrongProduction } = require('.' + m[1].slice('./lib'.length));
  const flagged = { ...priorRunClear, wrongProductionManualClear: undefined, wrongProductionOverride: undefined, wrongProductionOverrideSetBy: undefined, wrongProductionOverrideReason: undefined,
    wrongProduction: true, wrongProductionReason: CLASS_A_FLAG_REASON, wrongProductionSiblingId: barbican.id,
    wrongProductionNote: 'Class-A sibling-run guard', fullText: 'My Neighbour Totoro at the Barbican. '.repeat(60),
    contentVerification: { wrongProduction: true, verifiedBy: 'llm:claude-haiku' } };
  const show = { ...totoro, priorRuns: [{ venue: 'Barbican Theatre', openingDate: '2022-10-08', closingDate: '2023-01-21' }] };
  const r = classifyPriorRunWrongProduction(flagged, show, { isGarbage: () => false });
  assert.notEqual(r && r.bucket, 'candidate');
  const skip = src.indexOf('if (data.wrongProductionReason === CLASS_A_FLAG_REASON) continue;');
  assert.ok(skip > 0 && skip < src.indexOf('if (isLikelyStaleWrongProduction(data, show))'), 'nor does the stale-flag path');
});

// BRO-10427: a review someone added to the London run by hand, naming its theatre, was quarantined at the next step because an
// Illinois staging had just opened. The router had already been taught to leave it alone; this guard asks the same question.
test('a hand-added review whose text names only this run\'s theatre is not a leak', () => {
  const { isClassAExempt } = require('./cross-market-contamination.js');
  const london = { id: 'producers-london', title: 'The Producers', category: 'west-end', venue: 'Garrick Theatre', openingDate: '2025-09-15', closingDate: '2026-09-19' };
  const aurora = { id: 'producers-aurora', title: 'The Producers', category: 'regional', venue: 'Paramount Theatre, Aurora, IL', openingDate: '2026-06-16', closingDate: '2026-08-01' };
  const added = { outletId: 'theverdictnyc', ingestSource: 'manual', publishDate: '2026-07-15', fullText: 'A loud, silly night at the Garrick Theatre.' };
  const leak = (d = {}, sib = {}) => makeClassAVeto([london, { ...aurora, ...sib }], parseDate)({ ...added, ...d }, london);
  assert.equal(leak(), false);
  assert.equal(isClassAExempt(london, added.publishDate, parseDate, { data: added, shows: [london, aurora] }), true, 'the write guard agrees');
  assert.equal(leak({ ingestSource: undefined }), true, 'a scraped one keeps the strict rules');
  assert.equal(leak({ fullText: 'A riot from start to finish.' }), true);
  assert.equal(leak({ fullText: `${added.fullText} Aurora has its own staging.` }), true);
  assert.equal(leak({ publishDate: '2026-06-20', fullText: 'After the Garrick Theatre comes the Paramount Theatre.' }), true);
  assert.equal(leak({}, { category: 'tour', venue: 'UK Tour' }), true);
});
