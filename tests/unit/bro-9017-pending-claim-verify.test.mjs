import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { needsClaimVerification, decideStamp, DETECTED_BY } = require('../../scripts/lib/pending-claim-verify.js');
const { isAutoApplyableClaim } = require('../../scripts/lib/commercial-apply-gate.js');

const row = { recouped: true, recoupedSource: 'https://www.playbill.com/article/x-recoups', recoupedDate: '2025-06' };
const good = { recouped: true, productionMatch: 'exact', confidence: 'high', recoupedDate: '2025-06', evidence: 'recouped its $20M' };
const show = { id: 'x-2024', slug: 'x-2024', title: 'X', status: 'open', previewsStartDate: '2024-03-01', openingDate: '2024-04-01', category: 'broadway' };

test('a verified claim is stamped and then passes the real auto-apply gate', () => {
  const d = decideStamp(row, good);
  assert.equal(d.ok, true);
  assert.equal(d.stamp.detectedBy, DETECTED_BY);
  assert.equal(isAutoApplyableClaim({ ...row, ...d.stamp }, [DETECTED_BY], show), true);
});
test('the same row without the stamp is held by the gate (the old manual step)', () => {
  assert.equal(isAutoApplyableClaim(row, [DETECTED_BY], show), false);
});
test('untrusted host, loose match, low confidence and missing date are never stamped', () => {
  assert.equal(decideStamp({ ...row, recoupedSource: 'https://broadwaynews.com/a' }, good).ok, false);
  assert.equal(decideStamp(row, { ...good, productionMatch: 'partial' }).ok, false);
  assert.equal(decideStamp(row, { ...good, confidence: 'medium' }).ok, false);
  assert.equal(decideStamp({ ...row, recoupedDate: null }, { ...good, recoupedDate: null }).ok, false);
  assert.equal(decideStamp(row, { recouped: false }).ok, false);
});
test('rows already stamped or without a cited URL are skipped', () => {
  assert.equal(needsClaimVerification({ ...row, detectedBy: DETECTED_BY }), false);
  assert.equal(needsClaimVerification({ recouped: true }), false);
  assert.equal(needsClaimVerification(row), true);
});
test('only the recoupment claim is vouched for: other figures are set aside, not published', () => {
  const wide = { ...row, capitalization: 25000000, capitalizationSource: 'x', weeklyRunningCost: 900000, designation: 'Hit', notes: 'n' };
  const d = decideStamp(wide, good);
  assert.equal(d.ok, true);
  assert.deepEqual(d.removeFields.sort(), ['capitalization', 'capitalizationSource', 'designation', 'notes', 'weeklyRunningCost']);
  assert.equal(d.stamp.heldFigures.capitalization, 25000000);
});
test('the recoup date comes from the cited page, never from the research row', () => {
  assert.equal(decideStamp({ ...row, recoupedDate: '2026-06' }, { ...good, recoupedDate: null }).ok, false);
  assert.equal(decideStamp(row, { ...good, recoupedDate: '2025-06-14' }).stamp.recoupedDate, '2025-06');
});
test('refuses a stamp when the page year disagrees with the row date', () => {
  const row = { recouped: true, recoupedDate: '2024-03', recoupedSource: 'https://www.nytimes.com/x' };
  const r = decideStamp(row, { recouped: true, productionMatch: 'exact', confidence: 'high', recoupedDate: '2019-05-01' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /disagrees/);
});

// BRO-9378: a split producer-page party vote gets a second round instead of waiting on a person.
const { partyVoteSplit, buildPartySecondRoundPrompt, partyRecheckDays, buildPartyPrompt } = require('../../scripts/lib/pending-claim-verify.js');
const pv = (model, verdict, why = '') => ({ model, verdict: verdict ? { verdict, partners: [], quote: '', date: '' } : null, why });

test('a party vote is split only when two or more models answered and disagreed', () => {
  assert.equal(partyVoteSplit([pv('a', 'party'), pv('b', 'not-party'), pv('c', 'party')]), true);
  assert.equal(partyVoteSplit([pv('a', 'party'), pv('b', 'party'), pv('c', 'party')]), false);
  assert.equal(partyVoteSplit([pv('a', 'not-party'), pv('b', 'not-party')]), false);
  assert.equal(partyVoteSplit([pv('a', 'party'), pv('b', null), pv('c', null)]), false);
  assert.equal(partyVoteSplit([]), false);
  assert.equal(partyVoteSplit(undefined), false);
});

test('the second-round prompt lists the first answers unnamed, before the page, and keeps the question', () => {
  const base = buildPartyPrompt({ title: 'Other Desert Cities', production: '2026 Broadway', url: 'https://example.com/p', pageText: 'PAGE BODY' });
  const out = buildPartySecondRoundPrompt(base, [pv('gemini', 'not-party', 'The page  lists them\nas a co-producer only.'), pv('claude', 'party', 'Named as producer.'), pv('gpt', null)]);
  assert.ok(out.includes('Reviewer 1: not-party (The page lists them as a co-producer only.)'));
  assert.ok(out.includes('Reviewer 2: party (Named as producer.)'));
  assert.ok(!out.includes('Reviewer 3'), 'a model with no answer is not listed');
  assert.ok(!/gemini|claude|gpt/i.test(out.replace(base, '')), 'model names stay out of the note');
  assert.ok(out.indexOf('Reviewer 1') < out.indexOf('Page URL:'), 'note sits before the page');
  assert.ok(out.endsWith(base.slice(base.indexOf('Page URL:'))), 'page and question are unchanged');
  const long = buildPartySecondRoundPrompt(base, [pv('a', 'party', 'x'.repeat(500)), pv('b', 'not-party')]);
  assert.ok(!long.includes('x'.repeat(201)), 'reasons are capped at 200 characters');
});

test('recheck: legacy split-era stamps reopen now, round 1 waits 7 days, round 2 waits 30', () => {
  assert.equal(partyRecheckDays(null), 0);
  assert.equal(partyRecheckDays({ at: '2026-12-15T04:12:13.013Z', reason: 'gemini said not-party' }), 0);
  assert.equal(partyRecheckDays({ at: 'x', reason: 'claude said other-production' }), 0);
  assert.equal(partyRecheckDays({ at: 'x', reason: 'gemini said not-party', round: 1 }), 7);
  assert.equal(partyRecheckDays({ at: 'x', reason: 'quote not on page' }), 7);
  assert.equal(partyRecheckDays({ at: 'x', reason: 'gemini said not-party', round: 2 }), 30);
});
