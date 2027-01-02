// BRO-10507: old Variety review links 404 or redirect to unrelated pages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { fixVarietyUrl, WRONG_LINKS } = require('../../scripts/lib/variety-old-links.js');
const { publishedUrl } = require('../../scripts/lib/review-url-dead.js');

test('.html and index.asp shapes become the bare review id', () => {
  const want = 'https://variety.com/review/VE1117942352';
  for (const old of [
    'https://variety.com/review/VE1117942352.html?categoryId=33',
    'http://www.variety.com/review/VE1117942352.html?categoryid=33&cs=1&nid=2&utm_source=x',
    'http://www.variety.com/review/ve1117942352?refCatId=33',
    'http://www.variety.com/index.asp?layout=print_review&reviewid=VE1117942352&categoryid=33',
  ]) assert.equal(publishedUrl({ url: old }), want, old);
});

test('a link that already opens is left alone', () => {
  for (const ok of [
    'https://variety.com/review/VE1117942352',
    'https://variety.com/2009/legit/reviews/fela-3-1200477297/',
    'https://www.nytimes.com/review/VE1.html?x=1',
    'not a url',
  ]) assert.equal(publishedUrl({ url: ok }), ok);
});

test('wrong pages get the checked replacement or no link', () => {
  assert.equal(publishedUrl({ url: 'https://variety.com/2009/legit/reviews/wishful-drinking-1200476471/' }),
    'https://variety.com/2009/film/awards/wishful-drinking-3-1200477079/');
  assert.equal(publishedUrl({ url: 'https://variety.com/2007/legit/reviews/110-in-the-shade-1200556534/' }), null);
  assert.equal(Object.keys(WRONG_LINKS).length, 13);
  for (const bad of Object.keys(WRONG_LINKS)) {
    const out = fixVarietyUrl(`https://www.variety.com${bad}/?x=1`);
    assert.ok(out === null || !(new URL(out).pathname.replace(/\/$/, '') in WRONG_LINKS), bad);
  }
});

test('a gone marker on the old address does not hide the rewritten one', () => {
  const url = 'https://variety.com/review/VE1117942352.html?categoryId=33';
  assert.equal(publishedUrl({ url, urlDead: true, urlDeadUrl: url }), 'https://variety.com/review/VE1117942352');
});

test('the rebuild fold hands a wrong-link winner its duplicate\'s good link', () => {
  const { inheritUrlFromDuplicateLosers } = require('../../scripts/lib/duplicate-fold-url.js');
  const bad = 'https://variety.com/2011/legit/reviews/seminar-1117946828/';
  const good = 'https://variety.com/2011/legit/reviews/seminar-2-1117946829/';
  const files = { 'a.json': { url: bad, duplicateOf: 'w.json' }, 'b.json': { url: good, duplicateOf: 'w.json' } };
  assert.equal(inheritUrlFromDuplicateLosers('w.json', { url: bad }, ['w.json', 'a.json', 'b.json'], (n) => files[n]), good);
});

test('a wrong own link gives way to a duplicate record\'s link', () => {
  const rec = { url: 'https://variety.com/2011/legit/reviews/seminar-1117946828/' };
  assert.equal(publishedUrl(rec, 'https://variety.com/2011/legit/reviews/seminar-2-1117946829/'),
    'https://variety.com/2011/legit/reviews/seminar-2-1117946829/');
});
