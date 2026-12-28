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

// BRO-10055: the NYT review of Young Frankenstein was scored on its closing credits box (1526 of 9033 chars).
test('a long section is not cut out of a review that names the show more often outside it', () => {
  const trim = (text) => trimMultiShowText(text, 'Invented Alpha', '');
  const lead = `Invented Alpha is loud. ${prose}\nInvented Alpha is long. ${prose}\nStill, Invented Alpha earns it. ${prose}`;
  const credits = `INVENTED ALPHA\n\nBook by A. Writer; ${'sets by D. Designer; '.repeat(60)}`;
  const review = `${lead}\n\n${credits}`;
  assert.equal(trim(review).trimFailed, true);
  assert.equal(trim(review).text, review);
  // A roundup whose intro and next section name the show is still cut to its own section.
  const own = `Invented Alpha\n\nIt is sung with real feeling. ${prose.repeat(2)}`;
  const roundup = `This week: Invented Alpha and more.\n\n${own}\n\nInvented Beta\n\nUnlike Invented Alpha, this drags. ${prose.repeat(2)}`;
  assert.equal(trim(roundup).method, 'heading');
  assert.equal(trim(roundup).text, own.trim());
  // Outside mentions alone are not enough: a section that names the show at least as often is its own section.
  const named = `Invented Alpha\n\n${'Invented Alpha is sung well. '.repeat(3)}${prose.repeat(2)}`;
  const chatty = `${lead}\n\n${named}\n\nInvented Beta\n\n${prose.repeat(2)}`;
  assert.equal(trim(chatty).text, named.trim());
  // A very long page is a column or a transcript, so its section stays cut.
  const long = `${lead}\n\n${credits}\n\nInvented Beta\n\n${prose.repeat(35)}`;
  assert.ok(long.length > 25000);
  assert.equal(trim(long).method, 'heading');
});
