// LIVE-DATA-LANE: requires rebuild-all-reviews.js, which loads data/shows.json and data/critic-registry.json at import.
/** BRO-9684: the rebuild defers a setup llmPullQuote it cannot extend. */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
describe('rebuild never ships an unextendable setup at top rank', () => {
  test('a later accepted source beats the setup llmPullQuote', () => {
    const { selectBestExcerpt } = require('../../scripts/rebuild-all-reviews.js');
    const setup = 'Annie Baker’s play is not just good.';
    // The payoff sentence is too long to append, so extendThroughPayoff returns null.
    const fullText = `The production at the Dorfman is quietly gripping from the first scene onward, and the cast never puts a foot wrong. ${setup} ${'It is a new sort of good, the kind that lingers for days afterwards and asks you to look again at every ordinary moment of every ordinary shift at work, '.repeat(3)}.`;
    const showScoreExcerpt = 'Baker writes silence better than anyone working today, and this cast makes every pause count.';
    const out = selectBestExcerpt({ showId: 'the-flick-west-end-2016', llmPullQuote: setup, fullText, showScoreExcerpt, llmScore: { score: 90 } }, 'The Flick');
    assert.notStrictEqual(out, setup);
  });
});

describe('rebuild repairs or demotes quotes cut off mid-sentence', () => {
  const body = 'The revival opened last night at the Hayes. The evening offers plenty of musical charm, with a hard-working cast vainly trying to lift a thin book that never earns its big finish. ' + 'The orchestra sounds wonderful throughout and the design is handsome in every scene. '.repeat(6);
  test('a mid-sentence aggregator quote ships as its whole sentence', () => {
    const { selectBestExcerpt } = require('../../scripts/rebuild-all-reviews.js');
    const out = selectBestExcerpt({ showId: 'the-flick-west-end-2016', fullText: body, showScoreExcerpt: 'The evening offers plenty of musical charm, with a hard-working cast vainly trying', llmScore: { score: 60 } }, 'The Flick');
    assert.ok(out && /never earns its big finish\.$/.test(out.trim()), `got: ${out}`);
  });
});
