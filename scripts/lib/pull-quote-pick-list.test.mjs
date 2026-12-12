// BRO-8678: when the model's quote is still over the length bound after the retry, it
// picks from a numbered list of the review's sentences that already fit.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { PICK_SYSTEM_PROMPT, buildPickUserPrompt, parsePickReply } = require('./pull-quote-pick-list.js');
const { fittingSourceSentences, isBadCandidateLength } = require('./pull-quote-guards.js');

describe('parsePickReply', () => {
  it('reads a bare number as a 0-based index', () => {
    assert.equal(parsePickReply('3', 5), 2);
    assert.equal(parsePickReply(' 1\n', 5), 0);
    assert.equal(parsePickReply('Answer: 4.', 5), 3);
  });
  it('treats 0, out-of-range and unreadable replies as no pick', () => {
    assert.equal(parsePickReply('0', 5), null);
    assert.equal(parsePickReply('9', 5), null);
    assert.equal(parsePickReply('none of them', 5), null);
    assert.equal(parsePickReply(null, 5), null);
    assert.equal(parsePickReply('', 5), null);
  });
});

describe('parsePickReply strictness', () => {
  it('ignores a reply that explains itself instead of answering with a bare number', () => {
    assert.equal(parsePickReply('Option 2 is weak, 5 is better', 6), null);
    assert.equal(parsePickReply('Between 3 and 4', 6), null);
  });
});

describe('buildPickUserPrompt', () => {
  it('numbers the sentences from 1 and names the production', () => {
    const p = buildPickUserPrompt('Our Town', ['First one here.', 'Second one here.']);
    assert.match(p, /Named production: Our Town/);
    assert.match(p, /^1\. First one here\.$/m);
    assert.match(p, /^2\. Second one here\.$/m);
    assert.match(PICK_SYSTEM_PROMPT, /number only/);
  });
});

describe('fittingSourceSentences', () => {
  const LONG = 'A '.repeat(170).trim() + ' stirring night.';
  const GOOD = 'Her performance is a stirring, magnificent piece of acting that never lets go.';
  const TEXT = `Short. ${LONG} ${GOOD} Another plain sentence that says very little at all about it.`;
  it('keeps whole sentences inside the length bounds and drops the over-long one', () => {
    const out = fittingSourceSentences(TEXT);
    assert.ok(out.includes(GOOD));
    assert.ok(!out.includes(LONG));
    for (const s of out) { assert.equal(isBadCandidateLength(s), false); assert.ok(TEXT.includes(s)); }
  });
  it('is empty for empty text', () => {
    assert.deepEqual(fittingSourceSentences(''), []);
  });
});
