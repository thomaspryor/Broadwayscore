/** BRO-10340: the pure rule. A scoring-model phrase counts as the critic's only when the record's own text holds it. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isLlmQuoteGrounded, isScrambledBody } = require('../../scripts/lib/llm-quote-grounding.js');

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
  const scan = 'Rarely has a the evening is set in a staging been so clumsy and the drab seaside hotel where acting so uncertain guests arrive as it is here tonight.';
  assert.equal(isLlmQuoteGrounded('Rarely has a staging been so clumsy and the acting so uncertain as it is here.', { fullText: scan }), true);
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

test('a dropped or added "not" is refused, however it is spelled', () => {
  const pairs = [
    ['The new staging is a triumph for the director and her company.', 'The new staging is not a triumph for the director and her company.'],
    ['The new staging is a triumph for the director and her company.', 'The new staging isn’t a triumph for the director and her company.'],
    ['The closing number does land with real force tonight.', 'The closing number does not land with real force tonight.'],
    ['The closing number lands with real force every night.', 'The closing number never lands with real force every night.'],
    ['Between the handsome sets, tireless dancers, brassy orchestra, glittering costumes and clever lighting, this revival is a triumph.',
      'Between the handsome sets, tireless dancers, brassy orchestra, glittering costumes and clever lighting, this revival is not a triumph.'],
  ];
  const filler = 'People walked home slowly past several quiet houses. '.repeat(12);
  const around = (s) => `${filler}No seats were empty. ${s} It is not long. ${filler}`;
  for (const [plain, negated] of pairs) {
    assert.equal(isLlmQuoteGrounded(plain, { fullText: around(negated) }), false, `dropped: ${negated}`);
    assert.equal(isLlmQuoteGrounded(negated, { fullText: around(plain) }), false, `added: ${negated}`);
    assert.equal(isLlmQuoteGrounded(plain, { fullText: around(plain) }), true);
    assert.equal(isLlmQuoteGrounded(negated, { fullText: around(negated) }), true);
  }
});

test('an ellipsis may not hide a "not"', () => {
  const fullText = 'The new staging by this company is not a triumph for the director.';
  assert.equal(isLlmQuoteGrounded('The new staging ... a triumph for the director.', { fullText }), false);
});

test('telling words match whole words, not pieces of others or of their opposites', () => {
  assert.equal(isLlmQuoteGrounded('A cast with fine heart, ease, rage and real play.', { fullText: 'Sweethearts diseased in outrageous surreal displays, finely broadcast.' }), false);
  assert.equal(isLlmQuoteGrounded('An impressive, interesting, convincing evening.', { fullText: 'This was an unimpressive, uninteresting and unconvincing evening.' }), false);
  assert.equal(isLlmQuoteGrounded('Her performance is magnificent, a thunderous evening overall.', { fullText: 'Her perform ance is quite magnificentand a thunderous evening overall.' }), true);
});

test('isScrambledBody: a print scan or shifted body, not a page fetched since', () => {
  const tr = { fullText: BODY, source: 'theatre-record', theatreRecordUrl: 'https://example.com/tr' };
  assert.equal(isScrambledBody(tr), true);
  assert.equal(isScrambledBody({ ...tr, source: 'show-score-playwright' }), true);
  assert.equal(isScrambledBody({ ...tr, fetchMethod: 'playwright' }), false);
  assert.equal(isScrambledBody({ fullText: 'It opens well, cvu uif qmbz jt mpoh.' }), true);
  assert.equal(isScrambledBody({ fullText: BODY }), false);
  assert.equal(isScrambledBody({ ...tr, fullText: '' }), false);
});
