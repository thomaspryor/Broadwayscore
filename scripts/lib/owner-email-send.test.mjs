import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';

const require = createRequire(import.meta.url);
const { sendOwnerEmail, findEarlierSend } = require('./owner-email-send');
const { makeTmpDir } = require('./tmpdir-for-tests');
const owner = 'owner@example.invalid';
const input = {
  fromName: 'Example', subject: 'Example report', html: '<p>Example</p>', to: owner,
  keyPrefix: 'weekly', weekKey: '2026-W48', apiKey: 'fixture', retryOpts: { delaysMs: [] },
};
const bad = [null, 'private-canary', {}, { id: 1 }, { id: '' }, { id: ' ' }, { id: 'a\nb' },
  { id: 'a', error: 'private-canary' }, { id: 'a', statusCode: 429 }, { id: 'a', statusCode: '503' },
  { id: '<a>' }, { id: 'a', statusCode: [200] }, { id: 'a/b' }, { id: 'a\u0000b' }, { id: 'a'.repeat(129) }];

test('only one plain mailbox reaches the owner sender', async () => {
  let calls = 0;
  const post = async () => { calls++; return { id: 'unexpected' }; };
  for (const to of [[owner], { toString: () => owner }, '', 'bad', 'bad@@example.invalid',
    owner + '\n', 'name<' + owner + '>', owner + ',' + owner, owner + ';' + owner]) {
    await assert.rejects(sendOwnerEmail({ ...input, to, post }), /exactly one recipient/);
  }
  assert.equal(calls, 0);
});

test('an ambiguous response never counts as provider acceptance or appears in an error', async () => {
  for (const reply of bad) {
    await assert.rejects(sendOwnerEmail({ ...input, post: async () => reply }),
      (e) => /email id/.test(e.message) && !/private-canary/.test(e.message));
  }
  const ok = await sendOwnerEmail({ ...input, post: async () => ({ id: 'ok' }) });
  assert.equal(ok.id, 'ok');
});

test('owner sends retry transient errors with the same key and keep provider details private', async (t) => {
  const seen = [], log = [];
  t.mock.method(console, 'error', (message) => log.push(message));
  const retryOpts = { delaysMs: [0, 0], sleep: async () => {} };
  const post = async (_url, body, headers) => {
    seen.push(headers['Idempotency-Key']);
    assert.deepEqual(body.to, [owner]);
    throw new Error('HTTP 503: private-canary');
  };
  await assert.rejects(sendOwnerEmail({ ...input, post, retryOpts }), (e) => !/private-canary/.test(e.message));
  assert.equal(seen.length, 3);
  assert.equal(new Set(seen).size, 1);
  assert.equal(log.length, 2);
  assert.doesNotMatch(log.join(' '), /private-canary/);
  let n = 0;
  await assert.rejects(sendOwnerEmail({ ...input, retryOpts,
    post: async () => { n++; throw new Error('HTTP 403: private-canary'); } }));
  assert.equal(n, 1);
});

test('ignore malformed receipt history, delivery failures and other recipients', async () => {
  const ok = { id: 'prior', subject: input.subject, to: [owner], last_event: 'delivered' };
  const data = [null, { ...ok, to: 'bad' }, { ...ok, to: ['another@example.invalid'] },
    { ...ok, last_event: 'failed' }, ...bad.map((e) => ({ ...ok, id: null, ...e })), ok];
  const hit = await findEarlierSend({
    subjectNeedle: input.subject, to: owner, apiKey: 'fixture',
    fetchFn: async () => ({ ok: true, json: async () => ({ data }) }),
  });
  assert.equal(hit?.id, ok.id);
});

test('traffic mail cannot promote a checkpoint without a real receipt', async (t) => {
  const dir = makeTmpDir(t, 'traffic-send-');
  const reportPath = path.join(dir, 'report.md');
  fs.writeFileSync(reportPath, '# Example\n\n## What changed\n\nA change.');
  const key = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = 'fixture';
  t.after(() => { if (key == null) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = key; });
  t.mock.method(https, 'request', () => { throw new Error('Network disabled'); });
  let receipt;
  const fake = t.mock.method(require('./email-templates'), 'postJSON', async () => {
    if (receipt instanceof Error) throw receipt;
    return receipt;
  });
  const { sendTrafficReportEmail } = require('./traffic-report-email');
  for (receipt of [...bad, new Error('private-canary'), { id: 'ok' }]) {
    const result = await sendTrafficReportEmail({ reportPath, to: owner });
    assert.equal(result.sent, receipt?.id === 'ok');
    assert.doesNotMatch(result.reason || '', /private-canary/);
  }
  assert.equal(fake.mock.callCount(), bad.length + 2);
});

test('a proven earlier idempotent send stays recognizable without exposing the provider message', async () => {
  const fail = msg => sendOwnerEmail({ ...input, post: async () => { throw new Error(msg); } });
  const marker = 'invalid_idempotent_request';
  const body = JSON.stringify({ statusCode: 409, name: marker, message: 'private-canary' });
  await assert.rejects(fail('HTTP 409: ' + body), e => e.message === marker);
  for (const msg of [
    'HTTP 409: ' + JSON.stringify({ name: 'concurrent_idempotent_requests', message: marker }),
    'HTTP 409: ' + JSON.stringify({ message: marker }),
    'HTTP 409: private-canary',
    'HTTP 409: ' + body.slice(0, -1),
    'HTTP 503: ' + body,
  ]) await assert.rejects(fail(msg), e => !/409|idempotent|private-canary/.test(e.message));
});
