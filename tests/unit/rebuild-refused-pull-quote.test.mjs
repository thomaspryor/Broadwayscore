// LIVE-DATA-LANE: reads data/shows.json (untracked core data, loaded when rebuild-all-reviews.js is required). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// BRO-10401: a quote refused as being about another show is skipped by every rebuild, whichever source it comes back from.
import '../../scripts/lib/skip-file-unless-core-data.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { finalizePullQuote } = require('../../scripts/rebuild-all-reviews.js');
const { quoteHash } = require('../../scripts/lib/pull-quote-show-check.js');

const FIRST = 'The revival is a thoroughly gripping production that deserves every bit of praise it gets from audiences.';
const SECOND = 'The staging is a triumph of wit and nerve, and the company delivers a superb and moving evening of theater.';
const pick = (d) => finalizePullQuote({ showId: 'some-show-2014', outletId: 'ap', criticName: 'A Critic', ...d }, 'Some Show', 'open');

test('the next source wins, and a refused quote does not come back through another field', () => {
  const rec = { dtliExcerpt: FIRST, bwwExcerpt: SECOND };
  const first = pick(rec);
  const next = pick({ ...rec, pullQuoteOtherShow: [quoteHash(first)] });
  assert.ok(first && next && quoteHash(first) !== quoteHash(next));
  assert.equal(pick({ ...rec, showScoreExcerpt: first, pullQuoteOtherShow: [quoteHash(first), quoteHash(next)] }), null);
});

test('a refused quote parked as a last resort is not used either', () => {
  const soft = 'But the production struggles to find its heart in an evening that is otherwise handsome and well sung.';
  const got = pick({ dtliExcerpt: soft });
  if (got) assert.equal(pick({ dtliExcerpt: soft, pullQuoteOtherShow: [quoteHash(got)] }), null);
  else assert.fail('fixture no longer yields a parked quote');
});

const LOGIN = ' Please note: To view this review you may need to log in to a free New York Times account.';
const PROSE = 'The revival is a bright and generous evening that earns its long applause.';

test('the rebuild publishes the prose of a noticed quote, and the critic sentence on hand comes first', () => {
  const HEDGE = 'Even given these lapses, however, this remains the most lucid account of the play that I have ever seen.';
  assert.equal(pick({ llmScore: { score: 85 }, dtliExcerpt: PROSE + LOGIN }), PROSE);
  assert.equal(pick({ llmScore: { score: 85 }, llmPullQuote: HEDGE, dtliExcerpt: PROSE + LOGIN }), HEDGE);
  // An aside is not a critic's sentence, so it does not keep the clean one out.
  assert.equal(pick({ llmScore: { score: 85 }, showScoreExcerpt: '(and the whole evening somehow never takes flight at all in this telling', dtliExcerpt: PROSE + LOGIN }), PROSE);
});
