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

test('end to end: the gap audit slug gate rejects the other show\'s roundup for Drunk Christmas Carol', () => {
  const audit = require('../audit-show-review-gap.js');
  const show = { id: 'drunk-christmas-carol-nyc-off-broadway-2026', title: 'Drunk Christmas Carol NYC', category: 'off-broadway', venue: 'The Ruby Theatre', openingDate: '2026-11-12' };
  const shows = [show, { id: 'a-christmas-carol-off-broadway-2026', title: 'A Christmas Carol', category: 'off-broadway', openingDate: '2026-11-20' }];
  const u = 'https://playbill.com/article/what-are-the-reviews-for-andy-karl-in-a-christmas-carol-off-broadway';
  assert.equal(audit.namesShorterShowTitleHref(u, show, titleTokens(show.title), shows), 'a-christmas-carol-off-broadway-2026');
});

test('live data: urlMatchesShowTitle no longer takes the Andy Karl roundup for Drunk Christmas Carol', (t) => {
  const fs = require('fs');
  const path = require('path');
  const showsPath = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'data', 'shows.json');
  if (!fs.existsSync(showsPath)) return t.skip('no core data');
  const raw = JSON.parse(fs.readFileSync(showsPath, 'utf8'));
  const show = (Array.isArray(raw) ? raw : raw.shows).find((s) => s.id === 'drunk-christmas-carol-nyc-off-broadway-2026');
  if (!show) return t.skip('show not in this data copy');
  const audit = require('../audit-show-review-gap.js');
  assert.equal(audit.urlMatchesShowTitle('https://playbill.com/article/what-are-the-reviews-for-andy-karl-in-a-christmas-carol-off-broadway', show, { context: 'article' }), false);
  // its own reviews still match, including a slug that names only its venue beside the shared words
  assert.equal(audit.urlMatchesShowTitle('https://example.com/drunk-christmas-carol-review/', show, { context: 'article' }), true);
  assert.equal(audit.urlMatchesShowTitle('https://example.com/christmas-carol-ruby-theatre-review/', show, { context: 'article' }), true);
  // a link inside a roundup already accepted for this show, and census hits, keep their own evidence paths
  const other = 'https://example.com/a-christmas-carol-review/';
  assert.equal(audit.urlMatchesShowTitle(other, show, { context: 'article' }), false);
  assert.equal(audit.urlMatchesShowTitle(other, show, { context: 'article-link' }), true);
  assert.equal(audit.urlMatchesShowTitle(other, show, { context: 'census' }), true);
});
