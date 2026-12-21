import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildHtml } = require('./reddit-post-email');
const { toneProblems } = require('./reddit-opening-post');

const draft = { showTitle: 'Example', score: 64, reviewCount: 5, subreddit: 'theatre', title: 'Reviews are in', body: 'I read the reviews.', submitUrl: 'https://example.com', why: 'We can leverage a robust landscape to truly land this.' };
test('email omits promotional rationale and explains what to do', () => {
  for (const kind of ['new', 'update', 'reminder']) {
    const html = buildHtml(draft, kind);
    assert.doesNotMatch(html, /Why it should land|These stop once|We can leverage/);
    assert.match(html, /Reddit/);
  }
});
test('new drafts flag corporate tone outside critic quotes', () => {
  for (const text of ['not a review, but a journey', 'truly compelling', 'genuinely compelling', 'delve into it', 'robust response', 'leverage this', 'the landscape', 'we think it works']) {
    assert.ok(toneProblems({ body: text }).length, text);
  }
  assert.deepEqual(toneProblems({ body: 'The critic wrote "a truly compelling story". I want to see it.' }), []);
  assert.deepEqual(toneProblems({ title: 'I Became We', body: "Not sure it is for me, but we have tickets." }), []);
});
