import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { prepareFreshEmail } = require('./reddit-post-email.js');

const draft = { showId: 'imaginary-show', showTitle: 'Imaginary Show', score: 59, reviewCount: 12, subreddit: 'Example', title: 'A 59 point show', body: '12 reviews', submitUrl: 'https://example.com', oldRedditSubmitUrl: 'https://example.com' };
const options = live => ({ fetchJson: async () => live, attempts: 1 });

test('stale score or count never renders an email, including the embedded draft', async () => {
  assert.equal(await prepareFreshEmail(draft, 'new', [], options({ cs: 61, rc: 12 })), null);
  assert.equal(await prepareFreshEmail(draft, 'update', [], options({ cs: 59, rc: 13 })), null);
});

test('unavailable or incomplete live data fails closed', async () => {
  assert.equal(await prepareFreshEmail(draft, 'reminder', [], options({ cs: 59 })), null);
  assert.equal(await prepareFreshEmail(draft, 'new', [], { fetchJson: async () => { throw new Error('offline'); }, attempts: 1 }), null);
});

test('matching live data renders the real subject and email', async () => {
  const email = await prepareFreshEmail(draft, 'new', [], options({ cs: 59, rc: 12 }));
  assert.match(email.subject, /59\/100/);
  assert.match(email.html, /12 reviews/);
});
