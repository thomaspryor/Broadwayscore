// LIVE-DATA-LANE: requires rebuild-all-reviews.js, which loads data/shows.json and data/critic-registry.json at import.
/**
 * BRO-10340: the rebuild never ships a keyPhrase / keyQuote the record's own text does not hold. The scorer's own
 * sentence shipped as the critic's quote whenever the body was truncated, short or missing. The pure rule is covered
 * in tests/unit/llm-quote-grounding.test.mjs; this file covers the wiring in selectBestExcerpt.
 */
import '../../scripts/lib/skip-file-unless-core-data.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { selectBestExcerpt } = require('../../scripts/rebuild-all-reviews.js');

const showId = 'some-show-2026';
const INVENTED = 'The two leads bring a raw, lived-in authenticity to their marriage, making the warfare feel genuinely dangerous.';
const EXCERPT = 'The revival has lost none of its searing power, and the leads are remarkable from first drink to last.';
const phrases = (quote, sentiment = 'positive') => ({ score: 81, keyPhrases: [{ quote, sentiment, strength: 3 }] });

test('truncated body: an invented keyPhrase loses to the aggregator excerpt', () => {
  for (const sentiment of ['positive', 'neutral', 'negative']) {
    const out = selectBestExcerpt({ showId, fullText: 'The production will bow on Broadway next year with its cast.', textStatus: 'truncated', dtliExcerpt: EXCERPT, llmScore: phrases(INVENTED, sentiment) }, 'Some Show');
    assert.equal(out, EXCERPT, sentiment);
  }
});

test('no body: an invented keyPhrase or keyQuote is never the quote', () => {
  assert.equal(selectBestExcerpt({ showId, dtliExcerpt: EXCERPT, llmScore: { score: 81, keyQuote: INVENTED } }, 'Some Show'), EXCERPT);
  assert.equal(selectBestExcerpt({ showId, llmScore: phrases(INVENTED) }, 'Some Show'), null);
  assert.equal(selectBestExcerpt({ showId, llmScore: { score: 81, keyQuote: INVENTED } }, 'Some Show'), null);
});

test('trusted body: an invented keyPhrase does not come back as a deferred fallback', () => {
  const fullText = 'The night is a patient one and the design is handsome in every scene. '.repeat(12);
  const out = selectBestExcerpt({ showId, fullText, textStatus: 'complete', llmScore: phrases(INVENTED) }, 'Some Show');
  assert.notEqual(out, INVENTED);
});

test('a keyPhrase the truncated body does hold still ships ahead of the excerpt', () => {
  const real = 'The leads are superb, and the last act lands like a slammed door.';
  const out = selectBestExcerpt({ showId, fullText: `It opened last night. ${real} More to come from`, textStatus: 'truncated', dtliExcerpt: EXCERPT, llmScore: phrases(real) }, 'Some Show');
  assert.equal(out, real);
});

test('trusted body: a phrase that dropped the critic\u2019s "not" ships as the real sentence, never as the reversed one', () => {
  const real = 'For all its handsome sets, the revival is not a triumph for the director or her company.';
  const reversed = 'For all its handsome sets, the revival is a triumph for the director or her company.';
  const fullText = `The night is a patient one. ${real} ${'The design is handsome in every scene. '.repeat(15)}`;
  assert.equal(selectBestExcerpt({ showId, fullText, textStatus: 'complete', llmScore: phrases(reversed) }, 'Some Show'), real);
  assert.notEqual(selectBestExcerpt({ showId, fullText, textStatus: 'truncated', dtliExcerpt: EXCERPT, llmScore: phrases(reversed) }, 'Some Show'), reversed);
});

// A two-column scan read straight across, long enough to be a "trusted" body.
const SCAN = 'The evening is a triumph for its Mr Smith gives a quiet and superb director and thefirst half islimp but turn as the uncle who cannot forget. '.repeat(6).replace(/(.{20,34}) /g, '$1\n');
const scan = { showId, fullText: SCAN, textStatus: 'complete', source: 'theatre-record', theatreRecordUrl: 'https://example.com/tr' };

test('print scan: a refused phrase gives way to a clean excerpt, else to no quote, never to scan text', () => {
  assert.equal(selectBestExcerpt({ ...scan, llmScore: phrases(INVENTED) }, 'Some Show'), null);
  assert.equal(selectBestExcerpt({ ...scan, westEndTheatreExcerpt: EXCERPT, llmScore: phrases(INVENTED) }, 'Some Show'), EXCERPT);
});

test('print scan: a second, supported phrase ships as written, not snapped to scan text', () => {
  const supported = 'Mr Smith gives a quiet and superb turn as the uncle who cannot forget.';
  const llmScore = { score: 81, keyPhrases: [{ quote: INVENTED, sentiment: 'positive' }, { quote: supported, sentiment: 'positive' }] };
  assert.equal(selectBestExcerpt({ ...scan, llmScore }, 'Some Show'), supported);
});

test('print scan with no refused phrase, and a fetched page with one, still use the body', () => {
  assert.ok(selectBestExcerpt({ ...scan, llmScore: { score: 81 } }, 'Some Show'));
  assert.ok(selectBestExcerpt({ ...scan, fetchMethod: 'playwright', llmScore: phrases(INVENTED) }, 'Some Show'));
});
