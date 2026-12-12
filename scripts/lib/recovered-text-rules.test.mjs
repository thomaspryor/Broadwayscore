// BRO-8841: a truncation-only verdict must not unlock replacing a recovered text with a shorter one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const R = require('./recovered-text-rules.js');
const G = require('./review-text-downgrade-guard.js');

// Distinct sentences (BRO-8632): planRestores now needs lost review PROSE, and one sentence repeated 50x
// is one sentence of prose, so a cut of it loses nothing (the real 12-05 text: 0 prose lost, only page chrome).
const long = Array.from({ length: 50 }, (_, i) => `Scene ${i + 1} of the script is packed with warmhearted wit and humour. `).join(''); // ~3600ch
const short = long.slice(0, 1400);
const recovered = (cv) => ({
  url: 'https://www.broadwayworld.com/scotland/article/Review-X', fetchMethod: 'gap-recovery-wayback-earliest', sourceMethod: 'gap-recovery-archive',
  textRecoveryProvenance: { method: 'gap-recovery-archive' }, fullText: long, contentTier: 'truncated', contentVerification: cv,
});
// The real 2026-12-05 record: LLM said valid review, but truncated.
const truncatedOnly = { isValid: false, truncated: true, wrongArticle: false, wrongProduction: false, isFilmTv: false, articleType: 'review' };

test('judgedWrongPage: truncation alone is not a wrong page', () => {
  assert.equal(R.judgedWrongPage(truncatedOnly), false);
  assert.equal(R.judgedWrongPage({ isValid: false, truncated: true }), false);
  assert.equal(R.judgedWrongPage(null), false);
  assert.equal(R.judgedWrongPage({ isValid: true }), false);
});

test('judgedWrongPage: wrong page verdicts still count', () => {
  assert.equal(R.judgedWrongPage({ isValid: false }), true);
  assert.equal(R.judgedWrongPage({ isValid: false, truncated: true, wrongProduction: true }), true);
  assert.equal(R.judgedWrongPage({ isValid: false, truncated: true, articleType: 'news' }), true);
  assert.equal(R.judgedWrongPage({ wrongArticle: true }), true);
  assert.equal(R.judgedWrongPage({ isValid: true, isFilmTv: true }), true);
});

test('collector gate refuses a shorter refetch over a truncated-but-right recovered text', () => {
  assert.equal(R.recoveredTextDowngrade(recovered(truncatedOnly), short).skip, true);
});

test('collector gate still lets a wrong-production recovered text be replaced', () => {
  assert.equal(R.recoveredTextDowngrade(recovered({ ...truncatedOnly, wrongProduction: true }), short).skip, false);
  assert.equal(R.recoveredTextDowngrade(recovered({ isValid: false }), short).skip, false);
});

test('snapshot guard blocks the same downgrade at the write chokepoint', () => {
  const existing = recovered(truncatedOnly);
  const incoming = { ...existing, fetchMethod: 'archive', sourceMethod: 'archive', textRecoveryProvenance: undefined, fullText: short };
  assert.equal(G.textDowngrade(existing, incoming).block, true);
  const wrong = recovered({ ...truncatedOnly, wrongArticle: true });
  assert.equal(G.textDowngrade(wrong, { ...incoming }).block, false);
});

test('planRestores picks the 2026-12-05 case: truncated-but-right recovery overwritten by the shorter teaser', () => {
  const C = require('./gap-reopen-cause.js');
  const key = 'someones-knockin-at-the-door-oran-mor-regional-2026/broadwayworld--natalie-odonoghue.json';
  const rec = recovered(truncatedOnly);
  const current = { url: rec.url, fetchMethod: 'archive', sourceMethod: 'archive', fullText: short, contentTier: 'truncated', contentVerification: { isValid: true, truncated: false } };
  const rows = [{ ts: '2026-12-05T07:03:54Z', reviewKey: key, strategy: 'ARCHIVE', outcome: 'recovered', pushedBlob: 'abc', bytesAfter: long.length }];
  const plan = C.planRestores(rows, { readCurrent: () => current, readBlob: () => rec });
  assert.equal(plan.length, 1);
  assert.equal(plan[0].key, key);
});

test('a truncation verdict that names a different show in its issues still counts as wrong page (reviewer finding)', () => {
  // Real shape: juno-and-the-paycock-west-end-2024 times-uk verdict.
  assert.equal(R.judgedWrongPage({ ...truncatedOnly, issues: ["Content is truncated mid-sentence — appears to transition into a review of a different show ('The Other Place')"] }), true);
  assert.equal(R.judgedWrongPage({ ...truncatedOnly, issues: ['Review is truncated mid-sentence (ends abruptly)'] }), false);
});
