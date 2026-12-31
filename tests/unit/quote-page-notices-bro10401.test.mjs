// BRO-10401: paywall notices, login prompts, toolbars and page headers must never be displayed as a critic's words.
// Real shapes, invented prose. With the rules removed the first three tests fail.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([{ id: 'some-show-2020', title: 'Some Show' }])); // never the live show list
const { finalizePullQuote } = require('../../scripts/rebuild-all-reviews.js');
const { stripPageNotices, stripCaptionChrome, hasCopyrightChrome } = require('../../scripts/lib/pull-quote-guards.js');

const PROSE = 'The revival is a bright and generous evening that earns its long applause.';

test('a notice after the prose is cut and the prose kept', () => {
  for (const tail of [
    ' Subscribe Continue reading this post for free, courtesy of A Newsletter. Claim my free post Or purchase a paid subscription.',
    ' Continue reading this post for free, courtesy of A Newsletter.',
    ' Please note: To view this review you may need to log in to a free New York Times account.',
    ' To continue reading, please consider subscribing.',
    ' writes Jo Bloggs to continue reading the review, please consider subscribing. Subscribe',
  ]) assert.equal(stripPageNotices(PROSE + tail), PROSE);
});

test('a header or label before the prose is cut and the prose kept', () => {
  for (const head of [
    'Advertisement ', 'Advertisement Advertisement ', 'Advertisement Article continues below this ad ', 'Log in ', 'Share ',
    'Share Facebook Twitter Pinterest Linkedin ',
    'Culture Review in | Some Show ***** at The Theatre A Newsletter Jun 5, 2026 \u2219 Paid 4 1 Share ',
    'Share Button Disabled Subscribe Log in Cancel By Jo Bloggs PUBLISHED: November 15, 2018 at 11:00 PM EST | UPDATED: December 12, 2018 at 4:46 AM EST ',
    'Updated: 12:05, Fri, Mar 9, 2018 PH ', 'All production photos courtesy of Somebody. ',
    'Read more audience reviews of Some Show on Show-Score. ',
    'Review: \u2018Some Show\u2019 fails Jo Bloggs , Staff Writer October 30, 2026 (Courtesy of A Person) ',
  ]) assert.equal(stripPageNotices(head + PROSE), PROSE, head);
  for (const head of ['"Facebook Twitter Pinterest Email ', '\u201cAdvertisement ', '  Log in ']) {
    assert.equal(stripPageNotices(head + PROSE + (/^\s/.test(head) ? '' : '\u201d')), PROSE, head);
  }
});

test('a quote that is only a notice leaves nothing to publish', () => {
  assert.equal(stripCaptionChrome('Subscribe Continue reading this post for free, courtesy of A Newsletter. Claim my free post Or purchase a paid subscription.'), '');
  assert.ok(hasCopyrightChrome('Share this: Share on Facebook (Opens in new window) Facebook Some headline about the show'));
});

test("critics' own sentences with the same words are untouched", () => {
  for (const q of [
    'Share Hamlet\u2019s grief for three hours and you will leave shaken.', 'Share in that joy as the company takes its bow.', 'Close plays these big moments with rare intelligence.',
    'There are moments when it feels like an advertisement for good manners.', 'Save yourself a long drive and see it here.',
    'The updates include buzzwords like \u201cclickbait\u201d and \u201cpaywall\u201d.', 'Written by a newcomer, it is punchy and funny.',
    'Updated by its author to the era of podcasts, it falls between farce and drama.', 'Book tickets for this one while you can get tickets.',
  ]) { assert.equal(stripPageNotices(q), q); assert.equal(hasCopyrightChrome(q), false, q); }
});

const LOGIN = ' Please note: To view this review you may need to log in to a free New York Times account.';
const pick = (d) => finalizePullQuote({ showId: 'some-show-2020', outletId: 'paper', criticName: 'Jo Bloggs', ...d }, 'Some Show', 'closed');

test('the rebuild publishes the prose of a noticed quote, and the critic sentence on hand comes first', () => {
  const HEDGE = 'Even given these lapses, however, this remains the most lucid account of the play that I have ever seen.';
  assert.equal(pick({ llmScore: { score: 85 }, dtliExcerpt: PROSE + LOGIN }), PROSE);
  assert.equal(pick({ llmScore: { score: 85 }, llmPullQuote: HEDGE, dtliExcerpt: PROSE + LOGIN }), HEDGE);
  // An aside is not a critic's sentence, so it does not keep the clean one out.
  assert.equal(pick({ llmScore: { score: 85 }, showScoreExcerpt: '(and the whole evening somehow never takes flight at all in this telling', dtliExcerpt: PROSE + LOGIN }), PROSE);
});
