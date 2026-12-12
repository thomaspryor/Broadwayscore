// BRO-8643: a Seacoast Rep (Portsmouth, NH) review of Mean Girls scored on the Moonlight Stage
// Productions (Vista, CA) page because the 30-day opening-week net downgraded CV's wrongProduction
// and the different-city bypass was NYC-market only. The regional sibling bypasses the net when
// CV places the production in another US state AND says it is not our venue.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const g = require('./review-guards.js');

const MOONLIGHT = { id: 'mean-girls-moonlight-regional-2026', title: 'Mean Girls', venue: 'Moonlight Stage Productions, Vista, CA', market: 'regional', category: 'regional', openingDate: '2026-06-03' };
const EVANSTON = { id: 'passing-strange-regional-2023', title: 'Passing Strange', venue: 'The Fred Anzevino Theatre, Evanston, IL', market: 'regional', category: 'regional', openingDate: '2023-05-01' };
const NOAH = { id: 'come-from-away-noise-regional-2026', title: 'Come From Away', venue: 'A Noise Within, Pasadena, CA', market: 'regional', category: 'regional' };
const UK = { id: 'x-regional-2026', title: 'X', venue: 'HOME, Manchester', market: 'regional', category: 'regional' };

// Verbatim from the live review file's contentVerification.issues.
const SEACOAST = [
  'Reviewed venue is Seacoast Rep (location not specified in text, but Seacoast Repertory Theatre is in Portsmouth, NH), NOT Moonlight Stage Productions in Vista, CA as expected',
  'Cast names (Taylor Fish, Emily Lambert, Daria Contino, etc.) do not match expected Moonlight Stage Productions cast',
];

test('Mean Girls Seacoast Rep (NH) on the Moonlight (CA) page fires', () => {
  assert.equal(g.hasDifferentStateProductionSignal(SEACOAST, '', MOONLIGHT), true);
});

test('the opening-week net no longer downgrades it', () => {
  const r = g.applyTemporalOverrides(true, false, 'high', '2026-06-03', '2026-06-15', { issues: SEACOAST, reasoning: '', show: MOONLIGHT });
  assert.equal(r.bypassedForStrongSignal, true);
  assert.equal(r.wpConfidence, 'high');
  assert.equal(g.hasStrongDifferentProductionSignal({ contentVerification: { issues: SEACOAST, reasoning: '' } }, MOONLIGHT), true);
});

test('second live cousin: New Tampa (FL) on the A Noise Within (CA) page fires', () => {
  assert.equal(g.hasDifferentStateProductionSignal(['Reviewed venue is New Tampa Performing Arts Center (Tampa, FL), NOT A Noise Within in Pasadena, CA as expected'], '', NOAH), true);
});

test('same-state company-vs-building mismatches never fire', () => {
  for (const s of [
    'Venue mismatch: Review describes Howard Street Theatre, Chicago, IL, not The Fred Anzevino Theatre, Evanston, IL as expected',
    'Review is of Remy Bumppo Theatre production, not The Fred Anzevino Theatre',
  ]) assert.equal(g.hasDifferentStateProductionSignal([s], '', EVANSTON), false, s);
});

test('another state named without "not <our venue>" does not fire', () => {
  assert.equal(g.hasDifferentStateProductionSignal(['The critic previously reviewed the show in Portsmouth, NH'], '', MOONLIGHT), false);
  assert.equal(g.hasDifferentStateProductionSignal(['Seacoast Rep is in Portsmouth, NH', 'not Moonlight Stage Productions'], '', MOONLIGHT), false, 'must be one issue string');
});

test('tour / co-production / transfer wording vetoes', () => {
  for (const s of [
    'Review describes the national tour stop at the Fox Theatre in Atlanta, GA, not Moonlight Stage Productions',
    'This is the co-production with Seacoast Rep in Portsmouth, NH, not Moonlight Stage Productions alone',
    'Production transferred from Portsmouth, NH; not Moonlight Stage Productions originally',
  ]) assert.equal(g.hasDifferentStateProductionSignal([s], '', MOONLIGHT), false, s);
});

test('a state inside a quoted passage is not a staging location', () => {
  assert.equal(g.hasDifferentStateProductionSignal(["Review quotes 'the girls grew up in Portsmouth, NH before moving west', not Moonlight Stage Productions"], '', MOONLIGHT), false);
});

test('non-US venues, non-regional shows and missing shows never fire', () => {
  assert.equal(g.hasDifferentStateProductionSignal(['not HOME, reviewed at Leeds Playhouse, Leeds, UK and Salem, MA'], '', UK), false);
  assert.equal(g.hasDifferentStateProductionSignal(SEACOAST, '', { ...MOONLIGHT, category: 'off-broadway', market: 'broadway' }), false);
  assert.equal(g.hasDifferentStateProductionSignal(SEACOAST, ''), false);
});

test('REGIONAL_STATE_SIGNAL_DISABLED=1 kill switch', () => {
  process.env.REGIONAL_STATE_SIGNAL_DISABLED = '1';
  try { assert.equal(g.hasDifferentStateProductionSignal(SEACOAST, '', MOONLIGHT), false); }
  finally { delete process.env.REGIONAL_STATE_SIGNAL_DISABLED; }
});

// Corpus dry-run false positive (crazysexycool-regional-2026, Maryland Theatre Guide): "Washington, DC"
// read as town "Stage" in state "Washington", and "NOT a Broadway theater; Arena" as "not Arena".
test('Arena Stage, Washington, DC on its own DC page does not fire', () => {
  const ARENA = { id: 'crazysexycool-regional-2026', title: 'CrazySexyCool', venue: 'Arena Stage, Washington, DC', market: 'regional', category: 'regional' };
  assert.equal(g.hasDifferentStateProductionSignal([
    'Review is of Arena Stage (Washington, DC regional theater production), not Broadway',
    'Expected Broadway venue is Arena Stage, Washington, DC — which is NOT a Broadway theater; Arena Stage is a major regional theater in DC, not located in NYC or on Broadway',
  ], '', ARENA), false);
  assert.equal(g.hasDifferentStateProductionSignal(['Reviewed at Round House Theatre, Bethesda, MD, not Arena Stage'], '', ARENA), true, 'a real MD venue still fires');
});

// Ship-check findings (Codex + Claude reviewers).
test('"does not mention <our venue>" is absence, not a verdict', () => {
  assert.equal(g.hasDifferentStateProductionSignal(['The critic is from Seacoast Repertory Theatre, Portsmouth, NH; the review does not mention Moonlight Stage Productions'], '', MOONLIGHT), false);
});

test('tour / transfer wording in ANY issue vetoes the whole verdict', () => {
  assert.equal(g.hasDifferentStateProductionSignal([SEACOAST[0], 'This is the same touring production'], '', MOONLIGHT), false);
});

test('venue key words may have generic words between them (Bramble Arts Loft)', () => {
  const BRAMBLE = { id: 'b-regional-2026', title: 'B', venue: 'Bramble Arts Loft, Chicago, IL', market: 'regional', category: 'regional' };
  assert.equal(g.hasDifferentStateProductionSignal(['Reviewed at Sharon Playhouse, Sharon, CT, not Bramble Arts Loft'], '', BRAMBLE), true);
});

test('a byline or list "Name, ST" is not a staging location', () => {
  for (const s of [
    'Review is not at Moonlight Stage; critic Jane Smith, NY wrote it',
    'not Moonlight Stage Productions (reviewer Sam Lee, OR).',
  ]) assert.equal(g.hasDifferentStateProductionSignal([s], '', MOONLIGHT), false, s);
});

test('a quoted venue name still reads as "not <our venue>"', () => {
  assert.equal(g.hasDifferentStateProductionSignal(['Reviewed at Seacoast Repertory Theatre, Portsmouth, NH, NOT "Moonlight Stage Productions"'], '', MOONLIGHT), true);
});
