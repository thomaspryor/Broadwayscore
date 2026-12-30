/** BRO-10340: the pure rule. A scoring-model phrase counts as the critic's only when the record's own text holds it. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isLlmQuoteGrounded } = require('../../scripts/lib/llm-quote-grounding.js');

// Made-up prose: no copyrighted review text in this public repo.
const BODY = 'The revival opens on a bare stage. The company finds a “bruised, stubborn” tenderness in the final act — and it never once begs for tears. Tickets are on sale now.';
const REAL = 'The company finds a "bruised, stubborn" tenderness in the final act - and it never once begs for tears.';
const INVENTED = 'The two leads bring a raw, lived-in authenticity to their marriage, making the warfare feel genuinely dangerous.';

test('verbatim phrase passes despite quote-mark, dash and spacing differences', () => {
  assert.equal(isLlmQuoteGrounded(REAL, { fullText: BODY }), true);
  assert.equal(isLlmQuoteGrounded(REAL, { fullText: BODY.replace(/ /g, '\n ') }), true);
});

test('an ellipsis elision passes; the same words from no source do not', () => {
  assert.equal(isLlmQuoteGrounded('The company finds a tenderness... it never once begs for tears.', { fullText: BODY }), true);
  assert.equal(isLlmQuoteGrounded('The company finds a “bruised, stubborn” tenderness … never once begs for tears.', { fullText: BODY }), true);
});

test('any excerpt field or the standfirst is evidence, not only the body', () => {
  for (const field of ['bwwExcerpt', 'dtliExcerpt', 'theStageExcerpt', 'metaExcerpt', 'outletStandfirst']) {
    assert.equal(isLlmQuoteGrounded(REAL, { [field]: BODY }), true, field);
  }
});

test('a phrase the model wrote is refused, and cannot vouch for itself', () => {
  assert.equal(isLlmQuoteGrounded(INVENTED, { fullText: BODY }), false);
  assert.equal(isLlmQuoteGrounded(INVENTED, { fullText: BODY, llmScore: { keyQuote: INVENTED, keyPhrases: [{ quote: INVENTED }] } }), false);
  assert.equal(isLlmQuoteGrounded(INVENTED, {}), false);
  assert.equal(isLlmQuoteGrounded(INVENTED, { fullText: '', bwwExcerpt: null }), false);
});

test('a wrong-article body on file (wrongFullText) is not evidence', () => {
  assert.equal(isLlmQuoteGrounded(REAL, { wrongFullText: BODY }), false);
});

test('a two-column print scan still supports the sentence it interleaves', () => {
  const scan = 'But not when the the evening is set in a staging is as clumsy and the drab seaside hotel where acting as uncertain guests arrive as it is here tonight.';
  assert.equal(isLlmQuoteGrounded('But not when the staging is as clumsy and the acting as uncertain as it is here.', { fullText: scan }), true);
});

test('words scattered across a long body are not evidence', () => {
  const filler = 'He walked along slowly past several quiet houses. '.repeat(30);
  const scattered = `Raw nerves.${filler}Some authenticity.${filler}A marriage.${filler}The warfare.${filler}Genuinely.${filler}Dangerous leads.`;
  assert.equal(isLlmQuoteGrounded(INVENTED, { fullText: scattered }), false);
});

test('a subscriber body stored with every letter moved one place on is read through', () => {
  const shift = (s) => s.replace(/[a-z]/gi, (c) => (c === 'z' ? 'a' : c === 'Z' ? 'A' : String.fromCharCode(c.charCodeAt(0) + 1)));
  const real = 'The songs are plentiful and the talent is plain in every corner of it.';
  assert.equal(isLlmQuoteGrounded(real, { fullText: `A clear opening line. ${shift(`${real} And the band is good with them.`)}` }), true);
  assert.equal(isLlmQuoteGrounded(INVENTED, { fullText: shift(`${real} And the band is good with them.`) }), false);
});
