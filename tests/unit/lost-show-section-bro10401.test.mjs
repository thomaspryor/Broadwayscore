/**
 * A long column's short notice of the show being scored must reach the scorer (BRO-10401).
 * Fixture text is synthetic, not a real review (the repo is public).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { getBestTextForScoring, cleanText, restoreLostShowSection } = require('../../scripts/lib/text-quality.js');

const LEAD = 'The headline production is a triumph, played with rare control by a company at the top of its form. '.repeat(14).trim();
const NOTICE = 'Across town, Sample Lantern is a rougher evening, a schoolroom comedy whose jokes arrive late and whose second act wanders. '
  + 'The young cast works hard and earns some goodwill, but the script keeps returning to the same lesson. '.repeat(4).trim();
const COLUMN = `${LEAD}\n\nRecommended for you: Tickets from £20 at the box office.\n\n${NOTICE}`;

test('the fixture reproduces the loss: the clean-up alone drops the notice', () => {
  assert.ok(!cleanText(COLUMN).includes('Sample Lantern'));
});

test('the notice of the show being scored reaches the scorer', () => {
  const text = getBestTextForScoring({ fullText: COLUMN, showTitle: 'Sample Lantern', contentTier: 'complete' }).text;
  assert.ok(text.includes('a rougher evening'));
  assert.ok(text.startsWith('The headline production'));
});

test('nothing changes when the kept text already names the show, or the title is unknown', () => {
  const named = `Sample Lantern opens the season. ${COLUMN}`;
  assert.equal(getBestTextForScoring({ fullText: named, showTitle: 'Sample Lantern' }).text, cleanText(named));
  assert.equal(getBestTextForScoring({ fullText: COLUMN }).text, cleanText(COLUMN));
});

test('a short link or page data naming the show is not a section', () => {
  const link = `${LEAD}\n\nRelated: news\n\nSample Lantern tickets`;
  assert.equal(restoreLostShowSection(link, cleanText(link), 'Sample Lantern'), cleanText(link));
  const json = `${LEAD}\n\nRelated: news\n\n${'{"id":1265306,"title":"Sample Lantern"},'.repeat(20)}`;
  assert.equal(restoreLostShowSection(json, cleanText(json), 'Sample Lantern'), cleanText(json));
});

test('a quoted, possessive or HTML-encoded title still counts as the show', () => {
  for (const name of ['‘Sample Lantern’', 'Sample Lantern’s revival', 'Sample&nbsp;Lantern']) {
    const column = COLUMN.replace('Sample Lantern', name);
    assert.ok(restoreLostShowSection(column, cleanText(column), 'Sample Lantern').includes('a rougher evening'), name);
  }
});

test('a scrape without blank lines gets the notice back, not the whole uncleaned page', () => {
  const flat = `Cookie banner text. ${COLUMN.replace(/\n\n/g, ' ')}`;
  const cleaned = cleanText(flat);
  assert.ok(!cleaned.includes('a rougher evening'), 'fixture must lose the notice');
  const text = restoreLostShowSection(flat, cleaned, 'Sample Lantern');
  assert.ok(text.startsWith(cleaned) && text.includes('a rougher evening'));
  assert.equal(text.split('The headline production').length, cleaned.split('The headline production').length);
});
