// Run with: node --import tsx --test tests/unit/trim-short-section.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { trimMultiShowText } = await import('../../scripts/llm-scoring/trim-multi-show.ts');
const prose = 'The performers develop each scene carefully, and the staging lets the dialogue breathe. '.repeat(9);

// BRO-9452: the NYT review of Next to Normal was cut to an 839-char opening and then refused as too short.
test('a short heading section is dropped only when the rest of the page keeps naming the show', () => {
  const page = (n, rest) => `## Invented Alpha\n${'Alpha is sung with real feeling. '.repeat(n)}\n## Invented Beta\n${rest}${prose}`;
  const trim = (text) => trimMultiShowText(text, 'Invented Alpha', ''); // no id: the heading path only, no shows.json read
  const oneReview = page(25, 'Invented Alpha never lets up. The cast of Invented Alpha is superb. ');
  assert.equal(trim(oneReview).trimFailed, true);
  assert.equal(trim(oneReview).text, oneReview);
  // A real column: the other show's section must never be scored for this one.
  const column = trim(page(25, 'Beta is a different evening. '));
  assert.equal(column.method, 'heading');
  assert.ok(!column.text.includes('Beta'));
  assert.equal(trim(page(40, 'Invented Alpha, Invented Alpha. ')).method, 'heading', 'long enough sections are unchanged');
});
