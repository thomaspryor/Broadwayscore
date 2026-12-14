// BRO-7995: the welcome email must stay a plain, personal-looking note.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const w = createRequire(import.meta.url)('./money-welcome.js');

process.env.EMAIL_PREFS_SECRET ||= 'test-secret-for-money-welcome';

test('welcome email is plain text only, signed Tom, with one question and a one-line footer', () => {
  const m = w.buildWelcomeEmail({ email: 'Fan@Example.org' });
  assert.equal(m.html, undefined, 'no HTML part: it must not look like a styled marketing email');
  assert.match(m.text, /\nTom\n/);
  assert.equal((m.text.split('\n--\n')[0].match(/\?/g) || []).length, 1, 'exactly one question');
  assert.doesNotMatch(m.text, /—/, 'no em dashes');
  assert.match(m.text, /--\nYou signed up at broadwayscorecard\.com\/biz\. Unsubscribe: https:\/\/broadwayscorecard\.com\/api\/unsubscribe\?list=money&email=fan%40example\.org&t=1[0-9a-f]{32}\n$/, 'signed link (BRO-9315)');
  assert.match(m.headers['List-Unsubscribe-Post'], /One-Click/);
  assert.doesNotMatch(m.subject, /welcome/i);
  assert.doesNotMatch(w.FROM, /Broadway Scorecard</, 'sender reads as a person');
});

// BRO-9315: an unsigned money link let anyone unsubscribe anyone. Fails if the link loses its token.
test('money unsubscribe link carries the reader\'s own signed token', () => {
  const tok = createRequire(import.meta.url)('../../src/lib/email-prefs-token.js');
  const key = tok.signingKey();
  const url = new URL(w.unsubscribeUrl('Fan@Example.org', key));
  assert.equal(url.searchParams.get('email'), 'fan@example.org');
  assert.equal(tok.verifyToken('fan@example.org', url.searchParams.get('t'), key).ok, true);
  assert.equal(tok.verifyToken('other@example.org', url.searchParams.get('t'), key).ok, false, 'token is not reusable for another reader');
  const header = w.buildWelcomeEmail({ email: 'fan@example.org' }).headers['List-Unsubscribe'];
  assert.match(header, /&t=1[0-9a-f]{32}>/);
});

test('unsigned money links work only inside the grace window', () => {
  const tok = createRequire(import.meta.url)('../../src/lib/email-prefs-token.js');
  assert.equal(tok.unsignedMoneyLinkAllowed(tok.UNSIGNED_MONEY_LINKS_UNTIL - 1), true);
  assert.equal(tok.unsignedMoneyLinkAllowed(tok.UNSIGNED_MONEY_LINKS_UNTIL), false);
});
