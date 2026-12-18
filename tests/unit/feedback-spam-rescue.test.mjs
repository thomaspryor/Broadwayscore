import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const R = require('../../scripts/lib/feedback-spam-rescue.js');

const sub = (id, message, extra = {}) => ({ _id: id, message, email: 'reader@example.com', _isSpam: true, ...extra });

test('a confident "real" is rescued, anything else is spam, and an unreadable answer waits (BRO-9550)', async () => {
  const replies = {
    a: '{"verdict":"real","confidence":"high","reason":"missing review report"}',
    b: '{"verdict":"real","confidence":"medium","reason":"unclear"}',
    c: 'Sure! {"verdict":"spam","confidence":"high","reason":"seo pitch"}',
    d: 'I cannot tell.',
  };
  const ask = async (prompt) => replies[prompt.match(/msg-(\w)/)[1]];
  const out = await R.settleSpamFlagged([sub('1', 'msg-a'), sub('2', 'msg-b'), sub('3', 'msg-c'), sub('4', 'msg-d')], ask);
  assert.deepEqual(out.rescued.map((s) => s._id), ['1']);
  assert.equal(out.rescued[0]._isSpam, false);
  assert.equal(out.rescued[0]._rescuedFromSpam, true);
  assert.deepEqual(out.spam.map((s) => s._id), ['2', '3']);
  assert.deepEqual(out.unsettled.map((s) => s._id), ['4']);
});

test('an API failure leaves the item for the next run, and the cap defers the rest', async () => {
  const out = await R.settleSpamFlagged([sub('1', 'x'), sub('2', 'y'), sub('3', 'z')], async () => { throw new Error('529 overloaded'); }, { max: 2 });
  assert.deepEqual(out.unsettled.map((s) => s._id), ['1', '2', '3']);
  assert.equal(out.rescued.length + out.spam.length, 0);
});

test('the prompt never carries the email, and the log never carries the message', async () => {
  const s = sub('9', 'secret words here', { show: 'Hamilton', category: 'bug' });
  const prompt = R.buildPrompt(s);
  assert.doesNotMatch(prompt, /reader@example\.com/);
  assert.match(prompt, /Hamilton/);
  const out = await R.settleSpamFlagged([s], async () => '{"verdict":"spam","confidence":"high"}');
  assert.doesNotMatch(out.log.join('\n'), /secret words/);
});

test('process-feedback settles spam-flagged items and never gates the digest issue on them', () => {
  const src = fs.readFileSync(new URL('../../scripts/process-feedback.js', import.meta.url), 'utf8');
  assert.match(src, /settleSpamFlagged\(newFiltered\.filter\(s => s\._isSpam\)/);
  assert.match(src, /has_spam_flagged=false/);
  assert.match(src, /\.\.\.spamSettled\.rescued\]/);
});
