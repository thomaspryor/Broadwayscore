// BRO-9313: obvious email typos are suggested at sign-up and fixed in the list sync.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const t = require('../../src/lib/email-typo.js');
const { cleanSubscriberSet } = require('../sync-followers.js');

test('certain typos are fixed: bad TLDs and known misspellings', () => {
  assert.equal(t.certainEmailFix('Pat@Gmail.con'), 'pat@gmail.com');
  assert.equal(t.certainEmailFix('pat@aolo.com'), 'pat@aol.com');
  assert.equal(t.certainEmailFix('pat@gmial.com'), 'pat@gmail.com');
  assert.equal(t.certainEmailFix('pat@outlook.cmo'), 'pat@outlook.com');
  assert.equal(t.certainEmailFix('pat@comcast.nte'), 'pat@comcast.net');
  assert.equal(t.certainEmailFix('pat@yahoo.co'), 'pat@yahoo.com');
});

test('the sign-up hint also catches one-letter slips toward big providers', () => {
  assert.equal(t.suggestEmailFix('pat@gmsil.com'), 'pat@gmail.com');
  assert.equal(t.suggestEmailFix('pat@hitmail.com'), 'pat@hotmail.com');
  assert.equal(t.suggestEmailFix('pat@gmail.fr'), 'pat@gmail.com');
  assert.equal(t.suggestEmailFix('pat@icloud.net'), 'pat@icloud.com');
});

test('real domains are left alone', () => {
  for (const d of ['gmail.com', 'yahoo.co.uk', 'hotmail.co.uk', 'hotmail.fr', 'mail.com', 'gmx.com', 'me.com', 'mac.com', 'live.com', 'aol.com', 'aim.com', 'nyu.edu', 'student.lvusd.org', 'moim.com', 'verizon.net', 'hive.com', 'googlemail.com']) {
    assert.equal(t.suggestEmailFix(`pat@${d}`), null, d);
    assert.equal(t.certainEmailFix(`pat@${d}`), null, d);
  }
  assert.equal(t.suggestEmailFix('not an email'), null);
  assert.equal(t.suggestEmailFix(''), null);
});

test('test and fake addresses are recognised', () => {
  for (const e of ['leave@me.alone', 'live-verify-1@bsc-test.dev', 'a@b.test', 'a@example.com']) assert.ok(t.isFakeEmail(e), e);
  assert.ok(!t.isFakeEmail('a@gmail.com'));
});

test('list sync corrects typos, drops fakes and reports the originals for removal', () => {
  const s = new Set(['a@gmail.con', 'b@aol.com', 'b@aolo.com', 'leave@me.alone', 'c@gmail.com']);
  const dropped = cleanSubscriberSet(s, 'test');
  assert.deepEqual([...s].sort(), ['a@gmail.com', 'b@aol.com', 'c@gmail.com']);
  assert.deepEqual([...dropped].sort(), ['a@gmail.con', 'b@aolo.com', 'leave@me.alone']);
});
