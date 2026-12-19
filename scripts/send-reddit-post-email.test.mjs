import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { prepareFreshEmail } = require('./lib/reddit-post-email.js');
const draft = {
  showId: 'imaginary-show', showTitle: 'Imaginary Show', score: 59,
  reviewCount: 12, subreddit: 'Example', title: 'Imaginary Show: 59/100',
  body: 'Based on 12 reviews', submitUrl: 'https://example.com',
  oldRedditSubmitUrl: 'https://example.com',
};
const source = live => ({ fetchJson: async () => live, attempts: 1 });

test('email is rendered only when the live score and review count agree', async () => {
  const email = await prepareFreshEmail(draft, 'new', [], source({ cs: 59, rc: 12 }));
  assert.match(email.subject, /59\/100/);
  assert.match(email.html, /Based on 12 reviews/);
  assert.equal(await prepareFreshEmail(draft, 'new', [], source({ cs: 61, rc: 12 })), null);
  assert.equal(await prepareFreshEmail(draft, 'update', [], source({ cs: 59, rc: 13 })), null);
});
