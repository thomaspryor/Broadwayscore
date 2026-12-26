// BRO-8678: an LLM quote still over MAX_QUOTE_LENGTH after the length-hint retry
// is shortened to the one whole source sentence inside it that fits and reads
// most like a verdict, instead of shipping a heuristic fallback (Inter Alia /
// Talkin' Broadway shipped a plot-summary line this way).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { shortenToEvaluativeSentence, isBadCandidateLength } = require('./pull-quote-guards.js');

const PLOT = 'As in the earlier play, this one has a courtroom backdrop and a lawyer who must choose between loyalty and the law.';
const VERDICT = 'Her performance is a stirring, magnificent piece of acting that never lets go of the audience.';
const FILLER = 'The set is on a revolve and the interval comes after ninety minutes of running time, with a second act of about forty minutes.';
const TEXT = `Opening paragraph. ${PLOT} ${VERDICT} ${FILLER} Closing paragraph here, and that is that for tonight.`;
const LONG = `${PLOT} ${VERDICT} ${FILLER}`;

describe('shortenToEvaluativeSentence', () => {
  it('picks the most evaluative whole sentence from an over-long verbatim quote', () => {
    assert.ok(LONG.length > 300);
    assert.equal(shortenToEvaluativeSentence(LONG, TEXT), VERDICT);
  });
  it('returns a quote that passes the length bounds and is verbatim in the source', () => {
    const out = shortenToEvaluativeSentence(LONG, TEXT);
    assert.equal(isBadCandidateLength(out), false);
    assert.ok(TEXT.includes(out));
  });
  it('returns null when the quote is a single over-long sentence', () => {
    const one = 'A '.repeat(160).trim() + ' stirring night.';
    assert.equal(shortenToEvaluativeSentence(one, `Intro. ${one} Outro.`), null);
  });
  it('returns null when the quote is not found in the source', () => {
    assert.equal(shortenToEvaluativeSentence(LONG, 'Entirely different review text. Nothing matches.'), null);
  });
  it('returns null on empty input', () => {
    assert.equal(shortenToEvaluativeSentence('', TEXT), null);
    assert.equal(shortenToEvaluativeSentence(LONG, ''), null);
  });
});

describe('shortenToEvaluativeSentence with no verdict word', () => {
  it('returns null so the pick-list runs instead of shipping a plot sentence', () => {
    const PLOT = 'The story follows a young clerk who moves to the city and takes a room above a bakery.';
    const FILL = 'Then more happens in the second act as the family gathers round the long table '.repeat(4).trim() + '.';
    const text = `${PLOT} ${FILL}`;
    assert.equal(shortenToEvaluativeSentence(text, text), null);
  });
});
