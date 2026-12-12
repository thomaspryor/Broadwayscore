// BRO-8647: gap acceptance must not count a news story / preview feature at a
// review's stored url as the review. Fixtures are placeholder prose in the
// three shapes the BRO-8629 audit found among WSJ recoveries (db5511fe4c3).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const TMP = fs.realpathSync(makeTmpDir(after, 'gap-nonreview-'));
const SHOWS = path.join(TMP, 'shows.json');
fs.writeFileSync(SHOWS, JSON.stringify([{ id: 'sample-show-2005', title: 'Sample Show', openingDate: '2005-11-06' }]));
process.env.SHOWS_JSON_PATH = SHOWS;
process.env.REVIEW_TEXTS_LOCK_PATH = path.join(TMP, 'review-texts.lock');

const { acceptRecoveredText } = require('./gap-acceptance.js');
const { newsFeatureTextSignals } = require('./serp-non-review-url.js');

const rep = (s, n) => (s + ' ').repeat(n);
const LAWSUIT = rep('A federal jury found the writers and producers of "Sample Show" liable in a copyright lawsuit, and the plaintiffs said a settlement was possible while the defendants plan to appeal the verdict in court.', 8);
const CLOSING = rep('Before the final curtain falls on "Sample Show", the head electrician takes a seat in a rolling chair backstage, where the crew has run the same cues for years and the producers announced the production will soon close.', 8);
const PREVIEW = rep('In a revival of "Sample Show" opening Sunday, the director has been working with the cast in rehearsal to fine-tune a crucial scene, and the crew is rehearsing the lighting changes backstage.', 8);
const REVIEW = rep('"Sample Show" is a brilliant, stirring revival, and the ensemble is superb. The staging is powerful and the best moments are moving, though the second act is uneven and a little overlong.', 8);

const rec = (url) => ({
  showId: 'sample-show-2005', outletId: 'wsj', criticName: 'Some Critic', url,
  fullText: 'Short excerpt.', contentTier: 'excerpt',
});
const ctx = { showId: 'sample-show-2005' };
const NOREVIEW_URL = 'https://www.wsj.com/articles/some-story-about-the-show-1480551104';

for (const [name, text] of [['lawsuit story', LAWSUIT], ['closing-night feature', CLOSING], ['preview rehearsal feature', PREVIEW]]) {
  test(`refuses a ${name} at a stored non-review url`, () => {
    const d = acceptRecoveredText(rec(NOREVIEW_URL), { rawText: text }, ctx);
    assert.equal(d.accept, false);
    assert.equal(d.code, 'non_review_text');
  });
}

test('a critic-voiced review at the same url shape is still accepted', () => {
  const d = acceptRecoveredText(rec(NOREVIEW_URL), { rawText: REVIEW }, ctx);
  assert.equal(d.accept, true, d.reason);
});

test('a url that says review is never refused on prose alone', () => {
  const u = 'https://www.wsj.com/articles/sample-show-review-1480551104';
  assert.equal(newsFeatureTextSignals(LAWSUIT, u).news, false);
});

test('a human-cleared record (isNonReview:false) is trusted', () => {
  const d = acceptRecoveredText({ ...rec(NOREVIEW_URL), isNonReview: false }, { rawText: LAWSUIT }, ctx);
  assert.notEqual(d.code, 'non_review_text');
});

test('a preview url does not count as a review url (codex: "review" inside "preview")', () => {
  assert.equal(newsFeatureTextSignals(LAWSUIT, 'https://www.wsj.com/articles/sample-show-preview-1480551104').news, true);
});

test('a courtroom-plot review repeating one reporting term is not news (distinct terms)', () => {
  const t = rep('The jury returns, the jury hesitates, and the jury delivers; the direction is superb and the staging is powerful.', 12);
  assert.equal(newsFeatureTextSignals(t, NOREVIEW_URL).news, false);
});

test('nonReviewManualClear is trusted too', () => {
  const d = acceptRecoveredText({ ...rec(NOREVIEW_URL), nonReviewManualClear: true }, { rawText: LAWSUIT }, ctx);
  assert.equal(d.accept, true, d.reason);
});
