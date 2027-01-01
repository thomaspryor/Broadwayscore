/** BRO-10348: model quotes need independent text evidence, and encoded text is never a quote. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { rebuild } from '../helpers/rebuild-quote-fixture.mjs';

const require = createRequire(import.meta.url);
const { groundLlmQuote, isLlmQuoteGrounded } = require('../../scripts/lib/llm-quote-grounding.js');
const { llmQuoteHardRejectReason, hasUsableLlmQuote } = require('../../scripts/lib/pull-quote-guards.js');
const { selectBestExcerpt } = rebuild;

// Invented fixtures only. No review texts or live data dependencies.
const REAL = 'The cast makes every quiet exchange feel urgent and alive.';
const INVENTED = 'A magnificent spectacle of thunderous dancing and astonishing stagecraft.';
const SHIFTED = 'The opening is clear, but uif qmbz jt mpoh boe uif ending is lost.';
const SCAN = 'The cast makes every the room is empty\nquiet exchange feel the guests arrive\nurgent and alive.\n'.repeat(8);

test('stored llmPullQuote cannot ground itself or borrow another model output', () => {
  for (const text of [undefined, '', 'The production opened last night.']) {
    const data = { fullText: text, textStatus: 'truncated', llmPullQuote: INVENTED,
      llmScore: { keyQuote: INVENTED, keyPhrases: [{ quote: INVENTED }] } };
    assert.equal(groundLlmQuote(INVENTED, data).quote, null);
    assert.equal(isLlmQuoteGrounded(INVENTED, data), false);
  }
});

test('real quotes survive complete, truncated and excerpt-only records', () => {
  for (const data of [
    { fullText: REAL, textStatus: 'complete' },
    { fullText: REAL, textStatus: 'truncated' },
    { bwwExcerpt: REAL },
    { outletStandfirst: REAL },
  ]) assert.equal(groundLlmQuote(REAL, { ...data, llmPullQuote: REAL }).quote, REAL);
});

test('rejecting a model quote closes scan fallbacks but keeps a supported second source', () => {
  const data = { fullText: SCAN, source: 'theatre-record', textStatus: 'complete' };
  assert.deepEqual(groundLlmQuote(INVENTED, data, SCAN), { quote: null, blockBody: true });
  assert.equal(groundLlmQuote(REAL, data).quote, REAL);
});

test('a clean body stays available after rejecting an invented quote', () => {
  assert.deepEqual(groundLlmQuote(INVENTED, { fullText: REAL }, REAL), { quote: null, blockBody: false });
});

test('a dropped negation can only be repaired to the actual source sentence', () => {
  const reversed = 'The new staging is a triumph for the director and her company.';
  const real = 'The new staging is not a triumph for the director and her company.';
  assert.equal(groundLlmQuote(reversed, { fullText: real }).quote, null);
  assert.equal(groundLlmQuote(reversed, { fullText: real }, real).quote, real);
});

test('letter-shifted gibberish cannot vouch for itself even when copied verbatim', () => {
  assert.equal(isLlmQuoteGrounded(SHIFTED, { fullText: SHIFTED }), false);
  assert.deepEqual(groundLlmQuote(SHIFTED, { fullText: SHIFTED }, SHIFTED), { quote: null, blockBody: true });
});

test('a readable quote survives a shifted body without snapping or raw extraction', () => {
  assert.deepEqual(groundLlmQuote(REAL, { fullText: SHIFTED, bwwExcerpt: REAL }, SHIFTED),
    { quote: REAL, blockBody: true });
});

test('a corrupt stretch without a marker cannot be grounded by the shifted body', () => {
  // Most words match the excerpt: the normal scan tolerance must not excuse the corrupt word.
  const corrupt = REAL.replace('urgent', 'glorps');
  const data = { fullText: `${SHIFTED} ${corrupt}`, llmPullQuote: corrupt, bwwExcerpt: REAL };
  assert.equal(groundLlmQuote(corrupt, data).quote, null);
  assert.equal(pick(data), REAL);
});

test('the extractor and existing-quote skip guard both refuse shifted text', () => {
  assert.equal(llmQuoteHardRejectReason(SHIFTED, SHIFTED), 'shifted-text');
  assert.equal(hasUsableLlmQuote({ llmPullQuote: SHIFTED, fullText: SHIFTED, llmPullQuoteContextCheckedAt: '2026-12-30' }), false);
  assert.equal(llmQuoteHardRejectReason(REAL, REAL), null);
  assert.equal(hasUsableLlmQuote({ llmPullQuote: REAL, fullText: REAL }), true);
});

test('ordinary names and missing text do not trigger the encoded-text guard', () => {
  const ordinary = 'Alfie Boe brings warmth and humour to this beautifully judged performance.';
  assert.equal(groundLlmQuote(ordinary, { fullText: ordinary }).quote, ordinary);
  assert.equal(llmQuoteHardRejectReason(ordinary), null);
  assert.equal(groundLlmQuote(null, {}).quote, null);
  const distantRating = `${ordinary} ${'The staging is clear and playful throughout. '.repeat(6)} The guidance gives a PG rating.`;
  assert.deepEqual(groundLlmQuote(ordinary, { fullText: distantRating }), { quote: ordinary, blockBody: false });
});

const pick = (data) => selectBestExcerpt({ showId: 'test-show-2026', ...data }, 'Test Show');

test('rebuild drops unsupported llmPullQuote before it can be deferred', () => {
  assert.equal(pick({ llmPullQuote: INVENTED }), null);
  assert.equal(pick({ llmPullQuote: INVENTED, textStatus: 'truncated', fullText: REAL, bwwExcerpt: REAL }), REAL);
  assert.equal(pick({ llmPullQuote: INVENTED, fullText: SCAN, source: 'theatre-record' }), null);
  const setup = 'The magnificent spectacle is not just good.';
  assert.equal(pick({ llmPullQuote: setup, bwwExcerpt: REAL }), REAL);
});

test('rebuild preserves a supported quote and a deliberate human quote', () => {
  assert.equal(pick({ llmPullQuote: REAL, bwwExcerpt: REAL }), REAL);
  assert.equal(pick({ pullQuote: INVENTED }), INVENTED);
});

test('shifted raw text cannot replace a rejected quote, even with no LLM fields', () => {
  const data = { fullText: SHIFTED.repeat(12), textStatus: 'complete' };
  assert.equal(pick(data), null);
  assert.equal(pick({ ...data, llmPullQuote: SHIFTED }), null);
  assert.equal(pick({ ...data, llmPullQuote: SHIFTED, bwwExcerpt: REAL }), REAL);
});

test('shifted text is also refused in aggregator and imported manual fields', () => {
  for (const field of ['bwwExcerpt', 'dtliExcerpt', 'pullQuote']) {
    assert.equal(pick({ [field]: SHIFTED, westEndTheatreExcerpt: REAL }), REAL, field);
  }
});
