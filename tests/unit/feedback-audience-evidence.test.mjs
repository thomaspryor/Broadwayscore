// BRO-10023: two correct reports about Show Score ratings (Suffs, Marjorie Prime) were called "not a bug".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { audienceSourceNamed, showScoreEvidence, audiencePromptSection, applyAudienceFloor } = require('../../scripts/lib/feedback-audience-evidence.js');

const NOW = Date.parse('2026-12-28T00:00:00Z');
const base = { status: 'closed', category: 'broadway', openingDate: '2024-04-18', closingDate: '2025-01-05' };
const data = (rating, extra = {}) => ({
  shows: [{ id: 'suffs-2024', title: 'Suffs', ...base, ...extra }],
  urls: { 'suffs-2024': 'https://www.show-score.com/broadway-shows/suffs-broadway' },
  buzz: { 'suffs-2024': { sources: { showScore: rating } } },
  now: NOW,
});
const verdict = { fixType: 'not-a-bug', confidence: 'high', summary: 'fine', findings: ['29 critic reviews'] };
const REPORT = 'Suffs has the show-score reviews from the off-Broadway run, not the 2000+ it should have';

test('knows a Show Score report from one about our own score', () => {
  for (const m of [REPORT, 'missing Show Score reviews', 'the show score should have over 500 reviews', 'Showscore rating is wrong', 'Ratings on Show Score are higher']) assert.equal(audienceSourceNamed(m), 'showScore', m);
  for (const m of ['The show score looks too low', 'The show score for Hamilton 2015 is wrong', 'The show score of 100 seems off', 'Your show score does not match the critic reviews', 'show score is wrong, it has 40 critic reviews', 'NYT critic review is missing', '']) assert.equal(audienceSourceNamed(m), null, m);
  assert.equal(audienceSourceNamed('Mezzanine count is off'), 'other');
});

test('a stale rating overrules "not a bug" and hands the worker the command', () => {
  const ev = showScoreEvidence(['suffs-2024'], data({ score: 85, reviewCount: 194 }));
  assert.equal(ev[0].suspect, true);
  assert.match(audiencePromptSection(REPORT, ev), /85% from 194 ratings[\s\S]*Never answer it with critic review counts/);
  const d = applyAudienceFloor(verdict, REPORT, ev);
  assert.equal(d.fixType, 'data');
  assert.equal(d.confidence, 'low');
  assert.match(d.proposedFix, /shows=suffs-2024/);
});

test('a missing rating is suspect; a fresh one leaves the verdict alone', () => {
  assert.equal(showScoreEvidence(['suffs-2024'], data(null))[0].suspect, true);
  const fresh = showScoreEvidence(['suffs-2024'], data({ score: 92, reviewCount: 1483, lastUpdated: '2026-12-20T00:00:00Z' }));
  assert.equal(fresh[0].suspect, false);
  assert.equal(applyAudienceFloor(verdict, REPORT, fresh), verdict);
});

test('other reports and other verdicts are untouched', () => {
  const ev = showScoreEvidence(['suffs-2024'], data(null));
  assert.equal(audiencePromptSection('NYT critic review is missing', ev), '');
  assert.equal(applyAudienceFloor(verdict, 'NYT critic review is missing', ev), verdict);
  const code = { ...verdict, fixType: 'code' };
  assert.equal(applyAudienceFloor(code, REPORT, ev), code);
});

test('a tour has no Show Score page to find, so its absence is not suspect', () => {
  const none = (category) => showScoreEvidence(['suffs-2024'], { ...data(null, { category }), urls: {} })[0].suspect;
  assert.equal(none('tour'), false);
  assert.equal(none('broadway'), true);
  // An open show, or a London one, with a page and no rating is suspect too, unless the page is known to be empty.
  assert.equal(showScoreEvidence(['suffs-2024'], data(null, { category: 'west-end' }))[0].suspect, true);
  const open = data(null, { status: 'open', closingDate: null });
  assert.equal(showScoreEvidence(['suffs-2024'], open)[0].suspect, true);
  open.buzz['suffs-2024'].showScoreNoRatingsAt = '2026-12-27T00:00:00Z';
  assert.equal(showScoreEvidence(['suffs-2024'], open)[0].suspect, false);
});
