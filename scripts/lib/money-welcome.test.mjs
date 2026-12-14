// BRO-7995: the welcome email must stay a plain, personal-looking note.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const w = createRequire(import.meta.url)('./money-welcome.js');

test('welcome email is a plain personal note: text only, signed Tom, one question, no unsubscribe', () => {
  const m = w.buildWelcomeEmail({ email: 'Fan@Example.org' });
  assert.equal(m.html, undefined, 'no HTML part: it must not look like a styled marketing email');
  assert.match(m.text, /\nTom\n/);
  assert.equal((m.text.split('\n--\n')[0].replace(/https?:\/\/\S+/g, '').match(/\?/g) || []).length, 1, 'exactly one question');
  assert.doesNotMatch(m.text, /—/, 'no em dashes');
  // Tom, Dec 14 (BRO-9313): a one-to-one note, so no unsubscribe link or header.
  assert.doesNotMatch(m.text, /unsubscribe/i);
  assert.equal(m.headers, undefined);
  assert.match(m.text, /\nTom\n$/);
  assert.doesNotMatch(m.subject, /welcome/i);
  assert.doesNotMatch(w.FROM, /Broadway Scorecard</, 'sender reads as a person');
});
