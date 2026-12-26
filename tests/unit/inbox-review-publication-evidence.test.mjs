import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const R = require('../../scripts/lib/inbox-review.js');

// RULE21 BRO-9706: exercise the real prompt builders, including true failures.
// These assertions protect the evidence instructions, not model compliance.
for (const body of [
  'Example musical opened Friday; 4 of its 7 reviews were published this week.',
  'Example play has 12 reviews, up from 8 last week. Collection dates are unknown.',
  'Example revival: all 5 reviews published after opening night.',
  'Example play has zero reviews two weeks after opening.',
  'Collection failed: 3 published reviews are still missing from the site.',
  'A review published December 11 was first seen December 19; another review was lost.',
]) {
  test(`publication evidence in both model stages: ${body}`, () => {
    const email = { subject: 'Review coverage report', body, at: 0 };
    for (const prompt of [R.buildIssuePrompt(email), R.buildVerifyPrompt({ issue: 'Reviews arrived late', email })]) {
      assert.ok(prompt.includes(body), 'keep the original evidence');
      assert.match(prompt, /Publication timing is not collection timing/);
      assert.match(prompt, /new reviews this week use publishDate, not when the site discovered/);
      assert.match(prompt, /other 3 fall outside that week; it does not mean those 3 were late/);
      assert.match(prompt, /Do not assume all eventual reviews existed at opening/);
      assert.match(prompt, /Unknown collection timestamps are uncertainty/);
      assert.match(prompt, /Still flag[^\n]*zero reviews[^\n]*lost reviews[^\n]*failed collection[^\n]*confirmed collection delay/);
    }
  });
}
