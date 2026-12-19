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

test('same show, score and subreddit is one event across email kinds', () => {
  const { planScheduledSend } = require('./lib/scheduled-send-guard.js');
  const { buildSubject } = require('./lib/reddit-post-email.js');
  const recipient = 'owner@example.com';
  const history = { dayKey: '2026-12-15', emails: [{ to: [recipient], subject: buildSubject(draft, 'new'), created_at: '2026-12-15T12:00:00Z' }] };
  const plan = (d, kind, h = history) => planScheduledSend({ sender: 'reddit-post-ready', recipient, subject: buildSubject(d, kind), history: h });
  assert.equal(plan(draft, 'update').alreadySent, true);
  assert.equal(plan(draft, 'reminder').alreadySent, true);
  assert.equal(plan({ ...draft, score: 60 }, 'update').alreadySent, false);
  assert.equal(plan({ ...draft, subreddit: 'Elsewhere' }, 'update').alreadySent, false);
  assert.equal(plan({ ...draft, showTitle: 'Fictional Moon' }, 'update').alreadySent, false);
  assert.equal(plan(draft, 'update', { ...history, dayKey: '2026-12-16' }).alreadySent, false);
  assert.equal(plan(draft, 'new').idempotencyKey, plan(draft, 'update').idempotencyKey);
});

test('update intro does not repeat the current score and review count', () => {
  const { buildHtml } = require('./lib/reddit-post-email.js');
  const html = buildHtml({ ...draft, refreshedAt: '2026-12-15', previousScore: 58, previousReviewCount: 10 }, 'update');
  assert.doesNotMatch(html, /now 12 reviews and 59\/100/);
  assert.match(html, /Use this draft instead/);
});
