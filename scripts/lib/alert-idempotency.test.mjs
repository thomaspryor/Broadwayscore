// BRO-4141: parallel CI runners each read a stale cooldown ledger and all sent
// "main test.yml STILL red" (7 emails in 20 min through a 24h cooldown on
// 2026-09-23). Resend's Idempotency-Key now makes the first send win.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';

const require = createRequire(import.meta.url);
const { alertIdempotencyKey } = require('./owner-alert-router.js');
const { classifyResendResponse, defaultIdempotencyKey } = require('./discord-notify.js');

const T = Date.parse('2026-09-23T04:01:00Z');

test('failed alert replies keep the status without printing provider data in CI', async t => {
  const { sendEmailAlert } = require('./discord-notify.js');
  const env = { CI: 'true', RESEND_API_KEY: 'fake', OWNER_EMAIL: 'test@example.invalid' };
  const before = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const log = t.mock.method(console, 'error', () => {});
  const request = t.mock.method(require('node:https'), 'request', (_opts, callback) => {
    const req = new EventEmitter();
    req.setTimeout = req.write = () => {};
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 400;
      callback(res);
      res.emit('data', 'private-canary');
      res.emit('end');
    };
    return req;
  });
  assert.equal(await sendEmailAlert({ title: 'Fixture', severity: 'error', description: 'Fixture' }), false);
  assert.equal(request.mock.callCount(), 1);
  const output = log.mock.calls.map(c => c.arguments.join(' ')).join('\n');
  assert.match(output, /400/);
  assert.doesNotMatch(output, /private-canary/);
});

test('runs minutes apart in one cooldown window share a key', () => {
  const k = 'test-yml:main-streak-escalation';
  assert.equal(alertIdempotencyKey(k, 24, T), alertIdempotencyKey(k, 24, T + 20 * 60e3));
});

test('different conditions never share a key', () => {
  assert.notEqual(alertIdempotencyKey('a', 24, T), alertIdempotencyKey('b', 24, T));
});

test('the next window gets a new key, so a still-open condition can page again', () => {
  assert.notEqual(alertIdempotencyKey('x', 6, T), alertIdempotencyKey('x', 6, T + 6 * 3600e3));
});

test('windows are capped at Resend\'s 24h key lifetime', () => {
  assert.notEqual(alertIdempotencyKey('x', 168, T), alertIdempotencyKey('x', 168, T + 25 * 3600e3));
});

test('a condition that resolved and re-fired in the same bucket gets a new key', () => {
  const k = 'test-yml:main-streak-escalation';
  assert.notEqual(alertIdempotencyKey(k, 24, T), alertIdempotencyKey(k, 24, T, '2026-09-23T03:00:00Z'));
});

test('optional content salt preserves unsalted keys and distinguishes incidents', () => {
  const k = 'owner-decisions:new';
  assert.equal(alertIdempotencyKey(k, 20, T), alertIdempotencyKey(k, 20, T, '', ''));
  assert.notEqual(alertIdempotencyKey(k, 20, T, '', 'cards-a'), alertIdempotencyKey(k, 20, T, '', 'cards-b'));
  assert.notEqual(alertIdempotencyKey(k, 20, T, '', 'cards-a'), alertIdempotencyKey(k, 20, T, 'resolved', 'cards-a'));
});

test('cooldown 0 means a 1h window, not 24h', () => {
  assert.notEqual(alertIdempotencyKey('x', 0, T), alertIdempotencyKey('x', 0, T + 3600e3));
});

test('a missing or zero cooldown still yields a usable key', () => {
  assert.match(alertIdempotencyKey('x', undefined, T), /^owner-alert:[0-9a-f]{20}:\d+$/);
  assert.match(alertIdempotencyKey('x', 0, T), /^owner-alert:[0-9a-f]{20}:\d+$/);
});

test('a very long conditionKey keeps its identity AND its time bucket', () => {
  const a = 'k'.repeat(400) + ':show-a';
  const b = 'k'.repeat(400) + ':show-b';
  assert.ok(alertIdempotencyKey(a, 24, T).length <= 256);
  assert.notEqual(alertIdempotencyKey(a, 24, T), alertIdempotencyKey(b, 24, T));
  assert.notEqual(alertIdempotencyKey(a, 1, T), alertIdempotencyKey(a, 1, T + 3600e3));
});

// Response bodies copied from a live Resend probe on 2026-09-25.
test('Resend replies: sent / duplicate / in-flight / failed', () => {
  assert.equal(classifyResendResponse(200, '{"id":"x"}'), 'sent');
  assert.equal(classifyResendResponse(409, '{"statusCode":409,"name":"invalid_idempotent_request","message":"..."}'), 'duplicate');
  assert.equal(classifyResendResponse(409, '{"name":"concurrent_idempotent_requests"}'), 'in-flight');
  assert.equal(classifyResendResponse(409, '{"name":"conflict"}'), 'failed');
  assert.equal(classifyResendResponse(422, 'invalid_idempotency_key'), 'failed');
  assert.equal(classifyResendResponse(0, 'request error'), 'failed');
});

test('direct senders: only an identical message shares a default key', () => {
  const k1 = defaultIdempotencyKey('[CRITICAL] Image Fetch Failed<p>run 1</p>', T);
  assert.equal(k1, defaultIdempotencyKey('[CRITICAL] Image Fetch Failed<p>run 1</p>', T + 30 * 60e3));
  assert.notEqual(k1, defaultIdempotencyKey('[CRITICAL] Image Fetch Failed<p>run 2</p>', T));
  assert.notEqual(k1, defaultIdempotencyKey('[CRITICAL] Image Fetch Failed<p>run 1</p>', T + 3600e3));
});

test('a malformed or negative receipt never starts the alert cooldown', () => {
  for (const body of ['', 'bad', '{}', '{"error":"failed"}', '{"id":12}', '{"id":" "}',
    '{"id":"one","error":"failed"}', '{"id":"one","statusCode":429}',
    '{"id":"<<>>"}', '{"id":"one","statusCode":[200]}', '{"id":"a/b"}']) {
    assert.equal(classifyResendResponse(200, body), 'failed', body);
  }
  assert.equal(classifyResendResponse(202, '{"id":"one","statusCode":202}'), 'sent');
  assert.equal(classifyResendResponse(409, '{"message":"invalid_idempotent_request"}'), 'failed');
  assert.equal(classifyResendResponse(409, '{"name":"invalid_idempotent_request","statusCode":400}'), 'failed');
});
