import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { firstName, greeting, voiceProblems } = require('./reader-voice.js');

test('greets by first name only (BRO-9302, Falls for Jodie draft said "Hi Terrence Mosley,")', () => {
  assert.equal(greeting('Terrence Mosley'), 'Hi Terrence,');
  assert.equal(greeting('Dr. Jane Roe'), 'Hi Jane,');
  assert.equal(greeting('TERRENCE MOSLEY'), 'Hi Terrence,');
  assert.equal(greeting('mary-kate o\'neil'), 'Hi Mary-kate,');
  assert.equal(greeting('McKenzie'), 'Hi McKenzie,');
  for (const n of [null, '', 'Anonymous', 'anonymous', 'a@b.com', 'J.', 'J']) assert.equal(greeting(n), 'Hi there,', String(n));
  assert.equal(firstName('  Sam   Lee '), 'Sam');
});

test('voiceProblems flags the old draft and passes a good one', () => {
  const old = 'Hi Terrence Mosley,\n\nThank you for writing in. We fixed it on Broadway Scorecard™ and we value your feedback.\n\nTom';
  const p = voiceProblems(old, { fullName: 'Terrence Mosley' });
  for (const want of ['trademark sign', 'we/us/our', 'corporate phrase', 'full name']) assert.ok(p.some((x) => x.includes(want)), `${want} not caught: ${p}`);
  assert.deepEqual(voiceProblems("Hi Terrence,\n\nThanks so much for writing in. You were right, and I've fixed it. It's live in the US now.\n\nTom", { fullName: 'Terrence Mosley' }), []);
  assert.ok(voiceProblems('Hi Pat,\n\nOur team looked at it.').length);
  assert.ok(voiceProblems('Hi Pat,\n\nFixed — thanks.').includes('em dash'));
});

// BRO-9347: drafts greeted "Hi Jk", "Hi Dj" and "Hi Mosley".
test('initials keep their capitals; surname-first names greet the first name', () => {
  assert.equal(greeting('JK Rowling'), 'Hi JK,');
  assert.equal(greeting('D.J. Smith'), 'Hi DJ,');
  assert.equal(greeting('Mosley, Ann'), 'Hi Ann,');
  assert.equal(greeting('AL GREEN'), 'Hi Al,');
  assert.equal(greeting('Smith, J.'), 'Hi there,');
  assert.equal(greeting('Ann Lee, PhD'), 'Hi Ann,');
  assert.equal(greeting('John Smith, Jr.'), 'Hi John,');
  assert.equal(greeting('LY Nguyen'), 'Hi LY,');
});
