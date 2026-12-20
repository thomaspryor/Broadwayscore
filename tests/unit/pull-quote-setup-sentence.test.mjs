// structural — pure guard functions against hardcoded fixture strings; no data I/O.
/**
 * BRO-9684: setup sentences (complete grammar, point in the NEXT sentence).
 * The Broadway Sunday roundup draft (2026-12-20) featured two as Rave/Pan of
 * the Week. Fixture texts are short paraphrased stand-ins, not review text.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { setupSentenceReason, isSetupSentence, extendThroughPayoff, hasUsableLlmQuote } = require('../../scripts/lib/pull-quote-guards.js');

const RAVE_SETUP = 'This is not merely one of the finest productions of A View From the Bridge I have seen.';
const RAVE_TEXT = `The direction is superb and the cast is fearless in every scene of the evening. ${RAVE_SETUP} It ranks among the finest theatrical experiences of my life. This production deserves a Broadway transfer.`;
const PAN_SETUP = 'This production’s publicity promised Wedekind’s “raw force,” “feral, honest, compassionate, and unflinching.”';
const PAN_TEXT = `The staging is timid from start to finish and nobody seems to be enjoying it. ${PAN_SETUP} It is about as erotic as a cockroach in a lingerie drawer. Nothing in it lands.`;

describe('setupSentenceReason', () => {
  test('flags the two roundup quotes', () => {
    assert.strictEqual(setupSentenceReason(RAVE_SETUP), 'not-merely-without-payoff');
    assert.strictEqual(setupSentenceReason(PAN_SETUP), 'expectation-without-verdict');
  });
  test('flags other unpaid "not merely" setups', () => {
    for (const q of [
      'Annie Baker’s play is not just good.',
      'The Traitors: Live Experience is not just a cynical cash-in.',
      'According to that definition, “Ain’t No Mo’” is not only the most audacious new play to open on Broadway in 2022.',
    ]) assert.ok(isSetupSentence(q), q);
  });
  test('keeps sentences that carry their own payoff', () => {
    for (const q of [
      'This is not just a play, it’s an event.',
      'Not only does “Loop” belong on Broadway, it is by far the best new musical of the season.',
      'Hay Fever is not simply a good night out at the theatre, it is pure bliss.',
      'It is not merely good but great.',
      'A Christmas Carol Goes Wrong is exactly what it promises: sharp, silly, and relentlessly funny.',
      'For once the hype is justified: this is clearly the best new play on the London stage.',
      'This new play, styled in marketing blurb as a “thriller”, is clunky and formulaic.',
      'The energy is closer to a college production than the fantasy its marketing material promises.',
      `${RAVE_SETUP} It ranks among the finest theatrical experiences of my life.`,
    ]) assert.strictEqual(setupSentenceReason(q), null, q);
  });
});

describe('extendThroughPayoff', () => {
  test('appends the critic’s own next sentence', () => {
    assert.strictEqual(extendThroughPayoff(RAVE_SETUP, RAVE_TEXT), `${RAVE_SETUP} It ranks among the finest theatrical experiences of my life.`);
    assert.strictEqual(extendThroughPayoff(PAN_SETUP, PAN_TEXT), `${PAN_SETUP} It is about as erotic as a cockroach in a lingerie drawer.`);
  });
  test('null when not a setup, not found, or the pair is too long', () => {
    assert.strictEqual(extendThroughPayoff('The direction is superb and the cast is fearless in every scene of the evening.', RAVE_TEXT), null);
    assert.strictEqual(extendThroughPayoff(RAVE_SETUP, 'Some other review entirely, with nothing in common at all.'), null);
    assert.strictEqual(extendThroughPayoff(RAVE_SETUP, RAVE_TEXT, { maxLen: 100 }), null);
  });
});

describe('hasUsableLlmQuote', () => {
  test('a stored setup quote is re-extracted, unless already context-checked', () => {
    assert.strictEqual(hasUsableLlmQuote({ llmPullQuote: RAVE_SETUP, fullText: RAVE_TEXT }), false);
    assert.strictEqual(hasUsableLlmQuote({ llmPullQuote: RAVE_SETUP, fullText: RAVE_TEXT, llmPullQuoteContextCheckedAt: '2026-12-20' }), true);
  });
});

describe('extendThroughPayoff never appends listing lines', () => {
  test('a run-dates / venue sentence is not a payoff', () => {
    const q = 'The show is fast, the cast is terrific, and it is not merely a crowd pleaser.';
    assert.strictEqual(extendThroughPayoff(q, `Lots to like here in every scene. ${q} The show is at PAC NYC through July 28.`), null);
  });
  test('"not just about X" is complete on its own', () => {
    assert.strictEqual(setupSentenceReason('It’s exhilarating and, most striking of all, it’s not just about cats.'), null);
  });
});


describe('stopsMidSentence', () => {
  const { stopsMidSentence } = require('../../scripts/lib/pull-quote-guards.js');
  const text = 'A Show That Knows Its Audience\nThe evening offers plenty of musical charm, with a hard-working cast vainly trying to lift a thin book. It never quite lands.';
  test('flags a quote the review continues past mid-sentence', () => {
    assert.strictEqual(stopsMidSentence('The evening offers plenty of musical charm, with a hard-working cast vainly trying', text), true);
  });
  test('a headline followed by a line break is complete', () => {
    assert.strictEqual(stopsMidSentence('A Show That Knows Its Audience', text), false);
  });
  test('a quote ending in terminal punctuation or not in the text is not judged', () => {
    assert.strictEqual(stopsMidSentence('It never quite lands.', text), false);
    assert.strictEqual(stopsMidSentence('Something the critic never wrote anywhere at all', text), false);
  });
});

describe('stopsMidSentence leaves editor-trimmed quotes alone', () => {
  const { stopsMidSentence } = require('../../scripts/lib/pull-quote-guards.js');
  const text = 'The evening offers plenty of musical charm, with a hard-working cast vainly trying to lift a thin book. It never quite lands.';
  test('a quote opening with an ellipsis is a deliberate trim, not judged', () => {
    assert.strictEqual(stopsMidSentence('…with a hard-working cast vainly trying', text), false);
  });
});
