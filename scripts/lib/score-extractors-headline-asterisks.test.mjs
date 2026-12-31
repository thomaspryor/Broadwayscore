// BRO-10410: Little London Whispers prints its rating only as asterisks in the headline of a paywalled post.
// Nothing read it, so reader submission #1271 was dropped as "not a review". Headlines below are the outlet's real ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./shows-json-fixture');
process.on('exit', useShowsFixture([{ id: 'x', title: 'The Lives of Others' }]));
const { extractScore, OUTLET_VERIFIED_SOURCES } = require('./score-extractors');
const { recoverScoreFromHtml } = require('./ingest-html-score');
const { getBestScore } = require('./rebuild-helpers');

const ID = 'littlelondonwhispers';
const page = (h) => `<html><head><title data-rh="true">${h}</title></head><body><h1 class="pencraft"><a href="/"><img alt="Little London Whispers"></a></h1><h1 class="post-title published" dir="auto">${h}</h1><p>A plot teaser.</p></body></html>`;

test('every headline form the outlet uses is read', () => {
  for (const [h, show, want] of [
    ['The Lives of Others ****', 'The Lives of Others', '4/5 stars'],
    ['Theatre Review for The Lives of Others ****', 'The Lives of Others', '4/5 stars'],
    ['London Theatre Review | Hay Fever ***', 'Hay Fever', '3/5 stars'],
    ['London Theatre review | Sinatra, The Musical****', 'Sinatra The Musical', '4/5 stars'],
    ['Our review is in | QUARTET IN AUTUMN ****', 'Quartet in Autumn', '4/5 stars'],
    ['Review in | High Society *****', 'High Society', '5/5 stars'],
    ['One Day - The Musical ***', 'One Day: The Musical', '3/5 stars'],
    ['Who’s Afraid of Virginia Woolf *****', "Who's Afraid of Virginia Woolf?", '5/5 stars'],
    ['Who&#8217;s Afraid of Virginia Woolf *****', "Who's Afraid of Virginia Woolf?", '5/5 stars'],
    ['Les Miserables ****', 'Les Misérables', '4/5 stars'],
    ['Romeo and Juliet ****', 'Romeo & Juliet', '4/5 stars'],
    ['Romeo &amp; Juliet ****', 'Romeo and Juliet', '4/5 stars'],
    ['Hay Fever *', 'Hay Fever', '1/5 stars'],
    ['Hay Fever *** 1/2', 'Hay Fever', '3.5/5 stars'],
  ]) assert.equal(recoverScoreFromHtml(page(h), 'A plot teaser.', ID, show)?.originalScore, want, h);
});

test('the stored text alone is enough', () => {
  const t = 'Culture The Lives of Others **** at The Adelphi Theatre Little London Whispers Nov 06, 2026 ∙ Paid 4 2 It started life as a movie';
  assert.equal(extractScore('', t, ID, 'The Lives of Others')?.originalScore, '4/5 stars');
  // Writers that save text without the page HTML stamp the rating through this path.
  const rec = { showId: 'x', outletId: ID, criticName: 'Little London Whispers', fullText: t };
  const { captureStarFromTextOrPage } = require('./published-star-capture');
  assert.equal(captureStarFromTextOrPage(rec, '', { show: { id: 'x', title: 'The Lives of Others' } }), true);
  assert.equal(rec.originalScore, '4/5 stars');
  const clash = { showId: 'x', outletId: ID, criticName: 'Little London Whispers', fullText: t };
  assert.equal(captureStarFromTextOrPage(clash, page('The Lives of Others ***'), { show: { id: 'x', title: 'The Lives of Others' } }), false);
  assert.equal(clash.originalScore, undefined);
  // A run crossing the window's edge is read whole, never cut to fewer stars.
  assert.equal(extractScore('', `Culture ${' '.repeat(229)}Hay Fever *****`, ID, 'Hay Fever')?.originalScore, '5/5 stars');
});

test('never another title, a mid-text asterisk, a clash, or another outlet', () => {
  assert.equal(extractScore(page('Wild Cats ***'), '', ID, 'Cats'), null);
  assert.equal(extractScore(page('Hay Fever ***'), '', ID, 'The Lives of Others'), null);
  assert.equal(extractScore(page('Hay Fever'), `${'x '.repeat(200)} Hay Fever ***`, ID, 'Hay Fever'), null);
  assert.equal(extractScore(page('Hay Fever ***'), 'Culture Hay Fever ****', ID, 'Hay Fever'), null);
  assert.equal(extractScore(page('Hay Fever ******'), '', ID, 'Hay Fever'), null);
  for (const t of ['Culture Review: **Hay Fever** at Wyndhams', 'Review | *Hay Fever* opens', 'Culture Hay Fever* tickets',
    'Hay Fever **opens tomorrow**', 'Hay Fever\n***\nA plot teaser.'])
    assert.equal(extractScore('', t, ID, 'Hay Fever'), null, t);
  assert.equal(extractScore('', '**Hay Fever**\nA new production', ID, 'Hay Fever'), null);
  assert.equal(extractScore('', 'Hay Fever \\*\\*\\*\\*', ID, 'Hay Fever'), null);
  assert.equal(recoverScoreFromHtml(page('Hay Fever ***'), '', 'variety', 'Hay Fever'), null);
});

test('a paywalled teaser with only the headline rating gets a published score inside the star band', () => {
  const r = extractScore(page('The Lives of Others ****'), '', ID, 'The Lives of Others');
  assert.ok(OUTLET_VERIFIED_SOURCES.has(r.source));
  const best = getBestScore({ outletId: ID, fullText: 'A plot teaser.', contentTier: 'truncated', llmScore: null,
    originalScore: r.originalScore, originalScoreNormalized: r.normalizedScore, originalScoreSource: r.source });
  assert.ok(best && best.score >= 71 && best.score <= 90, JSON.stringify(best));
});
