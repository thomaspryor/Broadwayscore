// BRO-9123: a slug that drops the one word setting this title apart and spells another
// same-category show's whole title names that show (Drunk Christmas Carol picked up Playbill's
// Andy Karl "A Christmas Carol" roundup through the n-1 title-word tolerance).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { namesShorterShowTitle } = require('./names-shorter-show-title.js');
const { titleTokens } = require('./show-title-tokens.js');

const slugOf = (u) => titleTokens(decodeURIComponent(new URL(u).pathname));
const list = [
  { id: 'drunk', tokens: titleTokens('Drunk Christmas Carol NYC') },
  { id: 'carol', tokens: titleTokens('A Christmas Carol') },
  { id: 'hp', tokens: titleTokens('Harry Potter and the Cursed Child') },
  { id: 'harry', tokens: titleTokens('Harry Potter') },
];
const drunk = titleTokens('Drunk Christmas Carol NYC');

test('the Andy Karl "A Christmas Carol" roundup names the other show, not Drunk Christmas Carol', () => {
  const u = 'https://playbill.com/article/what-are-the-reviews-for-andy-karl-in-a-christmas-carol-off-broadway';
  assert.equal(namesShorterShowTitle(slugOf(u), drunk, list, 'drunk'), 'carol');
});

test('a slug with every title word is this show', () => {
  const u = 'https://example.com/drunk-christmas-carol-review/';
  assert.equal(namesShorterShowTitle(slugOf(u), drunk, list, 'drunk'), null);
});

test('an extra own word keeps the slug this show (harry-potter-cursed)', () => {
  const u = 'https://example.com/harry-potter-cursed-review/';
  assert.equal(namesShorterShowTitle(slugOf(u), titleTokens('Harry Potter and the Cursed Child'), list, 'hp'), null);
});

test('a shorter title running far from this one (a revival of the same work) does not count', () => {
  const u = 'https://playbill.com/article/what-are-the-reviews-for-andy-karl-in-a-christmas-carol-off-broadway';
  assert.equal(namesShorterShowTitle(slugOf(u), drunk, list, 'drunk', () => false), null);
});

test('two-word titles are left to the full-match rule', () => {
  assert.equal(namesShorterShowTitle(['christmas'], titleTokens('A Christmas Carol'), list, 'carol'), null);
});
