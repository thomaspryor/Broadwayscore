import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { cutAtProductionHeader, parseRawPdfReviews } = createRequire(import.meta.url)('./tr-pdf-parse.js');

test('historical production header ends the preceding review', () => {
  const first = 'Alpha is a remarkable production at the theatre, with an excellent cast. '.repeat(5).trim();
  const second = 'Beta is a different production at the theatre, with a fine cast. '.repeat(5).trim();
  const issue = ['FIRST THEATRE', '1 May - 30 June 2017', 'ALPHA', 'THE GUARDIAN', '02.05.17', 'Alex Critic', first,
    'SECOND THEATRE', '1 June - 30 July 2017', 'BETA', 'THE TIMES', '02.06.17', 'Sam Critic', second].join('\n');
  const alpha = parseRawPdfReviews(issue, 'Alpha');
  const beta = parseRawPdfReviews(issue, 'Beta');
  assert.equal(alpha.length, 1);
  assert.equal(beta.length, 1);
  assert.equal(alpha[0].fullText, first);
  assert.equal(beta[0].fullText, second);
  assert.deepEqual(cutAtProductionHeader(['A review ends.', 'SECOND THEATRE', '1 June - 30 July 2017', 'BETA', second]), ['A review ends.']);
});

test('a date range in prose without a production title is retained', () => {
  const lines = ['A review ends.', '1 June - 30 July 2017', 'The cast is excellent.'];
  assert.deepEqual(cutAtProductionHeader(lines), lines);
});

test('a repeated header for the same production does not cut the review', () => {
  const lines = ['The review continues.', 'FIRST THEATRE', '1 May - 30 June 2017', 'ALPHA', 'More review text.'];
  assert.deepEqual(cutAtProductionHeader(lines, 'Alpha'), lines);
});
