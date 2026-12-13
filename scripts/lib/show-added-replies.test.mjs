import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildReplyText, draftLiveRequestReplies } = require('./feedback-reply-drafts.js');

test('live missing-show requests draft once, retry failures, and skip unrelated requests', async () => {
  const entries = [
    { kind: 'missing-show', key: 'a', submissionId: '1', title: 'A' },
    { kind: 'missing-show', key: 'b', submissionId: '2', title: 'B' },
    { kind: 'missing-image', key: 'c', submissionId: '3' },
  ];
  const sent = [];
  const options = {
    lookupReader: (id) => ({ email: `${id}@example.invalid` }),
    env: { OWNER_EMAIL: 'owner@example.invalid' },
    now: () => 'NOW',
    transport: async (payload) => { if (payload.reply_to.startsWith('2@')) throw new Error('temporary'); sent.push(payload); },
  };
  const live = entries.map((entry) => ({ entry, url: 'https://example.invalid/show' }));
  const result = await draftLiveRequestReplies(live, options);
  assert.deepEqual(result.map((r) => r.status), ['drafted', 'failed']);
  assert.deepEqual(sent[0].to, ['owner@example.invalid']);
  assert.match(sent[0].text, /The show is on the site now/);
  assert.equal(entries[0].replyDraftedAt, 'NOW');
  assert.equal(entries[1].replyDraftRetry, true);
  options.transport = async (payload) => sent.push(payload);
  const again = await draftLiveRequestReplies(live, options);
  assert.deepEqual(again.map((r) => r.status), ['skipped', 'drafted']);
  assert.equal(entries[1].replyDraftRetry, undefined);
  assert.match(buildReplyText('show-added', 'Sam', 'A').text, /The show is on the site now/);
});
