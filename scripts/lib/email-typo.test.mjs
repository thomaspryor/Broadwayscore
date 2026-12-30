// BRO-9313: obvious email typos are suggested at sign-up and fixed in the list sync.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const t = require('../../src/lib/email-typo.js');
const { cleanSubscriberSet, planAudienceCleanup, unsubscribeFrom } = require('../sync-followers.js');

test('certain typos are fixed: bad TLDs and known misspellings', () => {
  assert.equal(t.certainEmailFix('Pat@Gmail.con'), 'Pat@gmail.com');
  assert.equal(t.certainEmailFix('pat@comcast.con'), 'pat@comcast.net');
  assert.equal(t.certainEmailFix('pat@aolo.com'), 'pat@aol.com');
  assert.equal(t.certainEmailFix('pat@gmial.com'), 'pat@gmail.com');
  assert.equal(t.certainEmailFix('pat@outlook.cmo'), 'pat@outlook.com');
  assert.equal(t.certainEmailFix('pat@comcast.nte'), 'pat@comcast.net');
  // .co is a real ending: a hint at sign-up, never a silent fix on the list.
  assert.equal(t.certainEmailFix('pat@yahoo.co'), null);
  assert.equal(t.suggestEmailFix('pat@yahoo.co'), 'pat@yahoo.com');
  assert.equal(t.certainEmailFix('pat@gmail.co'), null);
});

test('the sign-up hint also catches one-letter slips toward big providers', () => {
  assert.equal(t.suggestEmailFix('pat@gmsil.com'), 'pat@gmail.com');
  assert.equal(t.suggestEmailFix('pat@hitmail.com'), 'pat@hotmail.com');
  assert.equal(t.suggestEmailFix('pat@gmail.fr'), 'pat@gmail.com');
  assert.equal(t.suggestEmailFix('pat@icloud.net'), 'pat@icloud.com');
});

test('real domains are left alone', () => {
  for (const d of ['yahoo.ca', 'yahoo.co.jp', 'yahoo.co.in', 'yahoo.fr', 'outlook.de', 'live.co.uk', 'hotmail.it', 'gmail.com', 'yahoo.co.uk', 'hotmail.co.uk', 'hotmail.fr', 'mail.com', 'gmx.com', 'me.com', 'mac.com', 'live.com', 'aol.com', 'aim.com', 'nyu.edu', 'student.lvusd.org', 'moim.com', 'verizon.net', 'hive.com', 'googlemail.com']) {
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

test('audience cleanup retries removals and never re-subscribes an opt-out', () => {
  const { remove, skipAdd } = planAudienceCleanup([
    { email: 'a@gmail.con', unsubscribed: false },
    { email: 'B@Gmail.con', unsubscribed: true },
    { email: 'leave@me.alone', unsubscribed: false },
    { email: 'c@gmail.com', unsubscribed: false },
    { email: 'd@yahoo.co', unsubscribed: false },
  ]);
  assert.deepEqual([...remove].sort(), ['a@gmail.con', 'leave@me.alone']);
  assert.deepEqual([...skipAdd], ['b@gmail.com']);
});

test('an unsubscribe typed with the old typo also removes the corrected address', () => {
  const s = new Set(['a@gmail.com', 'z@gmail.com']);
  assert.equal(unsubscribeFrom(s, 'a@gmail.con'), true);
  assert.deepEqual([...s], ['z@gmail.com']);
  assert.equal(unsubscribeFrom(s, 'nobody@gmail.com'), false);
});

test('every sign-up form with an email field offers the typo hint', async () => {
  const { readFileSync, readdirSync, statSync } = await import('node:fs');
  const { join } = await import('node:path');
  const root = new URL('../../src/', import.meta.url).pathname;
  // Not sign-ups: feedback, review and show submission, critic claims, fantasy leagues, and the email
  // settings "send me my link" box (BRO-9315: it only emails a link to an address already on a list).
  const NOT_SIGNUP = new Set(['app/email-settings/EmailSettingsClient.tsx', 'components/FeedbackForm.tsx', 'components/SubmitReviewForm.tsx', 'components/SubmitShowForm.tsx', 'components/critics/CriticClaimPanel.tsx', 'components/fantasy/FantasyLeaderboardTable.tsx', 'app/fantasy/create-league/page.tsx', 'app/fantasy/draft/page.tsx']);
  const missing = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) { if (name !== '__tests__') walk(p); continue; }
      if (!/\.tsx$/.test(name)) continue;
      const rel = p.slice(root.length);
      const src = readFileSync(p, 'utf8');
      if (!/type="email"/.test(src) || NOT_SIGNUP.has(rel)) continue;
      if (!/useEmailTypoHint\(|<EmailTypoHint|suggestMoneyEmail\(/.test(src)) missing.push(rel);
    }
  };
  walk(root);
  assert.deepEqual(missing, [], `email sign-up forms without the typo hint: ${missing.join(', ')}`);
});
