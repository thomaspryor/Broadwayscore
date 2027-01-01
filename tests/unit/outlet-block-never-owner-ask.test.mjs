// BRO-10446: "this review site blocks robots, keep reading it?" is never the owner's question, and never a reason to stop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { checkOwnerAsk } = require('../../scripts/lib/owner-escalation-gate.js');
const code = (question, why = '') => checkOwnerAsk({ question, why }, { env: {} }).code;

test('the real ask about The Upcoming (BRO-10443) is refused', () => {
  assert.equal(code("Keep reading The Upcoming's reviews now that it blocks automated readers?",
    'it is about whether to keep fetching a site that asks programs to stay out, and about spending.'), 'site-blocks-robots');
});

test('other wordings of the same question are refused', () => {
  for (const q of [
    'Should we stop scraping the Sunday Times because its robots.txt disallows every path?',
    'This paper now refuses bots. Stop collecting its reviews?',
    'The site forbids automated scraping in its terms. Keep reading it?',
  ]) assert.equal(code(q), 'site-blocks-robots', q);
});

test('a site contacting us, a paid licence and unrelated asks still reach the owner', () => {
  for (const [q, why] of [
    ['The Upcoming sent a legal letter about us reading its reviews after it blocked our bots. What should we answer?', ''],
    ['A paper blocks automated readers and asked us to stop collecting its reviews. Agree?', ''],
    ['Pay for a licence to read this paper, which blocks bots?', ''],
    ['Subscribe for $30 a month to a paper that blocks automated readers?', 'a new subscription'],
    ['Which design reads better for readers on phones?', 'taste: how the page looks'],
  ]) assert.equal(checkOwnerAsk({ question: q, why }, { env: {} }).owner, true, q);
});
