import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { decodeStoredEntities: decode, stripScriptCrumbs: crumbs, hasCodedText } = require('./stored-entity-decode');
const { sanitizeReviewRecord } = require('./review-url-entity-decode');
const { preCleanForStorage } = require('./stored-text-form');

// Synthetic fixtures only.
test('numeric, named and double-escaped entities are decoded', () => {
  assert.equal(decode('&#8216;Hi&#8217; &amp; bye &raquo; 90&deg;'), '‘Hi’ & bye » 90°');
  assert.equal(decode('it&amp;#8217;s&#13;&#160;fine'), 'it’s\n fine');
});

test('plain ampersands are left alone', () => {
  for (const t of ['Q&A night', 'M&S; and AT&T', 'a & b']) assert.equal(decode(t), t);
});

test('Akismet and analytics scripts are cut', () => {
  const a = 'The end. Δ /* <![CDATA[ */ document.getElementById( "ak_js_1" ).setAttribute( "value", ( new Date() ).getTime() ); /* ]]> */';
  assert.equal(crumbs(a), 'The end.');
  const g = 'A Critic © 2020. window.dataLayer = window.dataLayer || []; gtag(\'js\', new Date());\n\n gtag(\'config\', \'UA-1-1\');';
  assert.equal(crumbs(g), 'A Critic © 2020.');
});

test('save and fetch paths clean, once, with a breadcrumb', () => {
  const d = { fullText: 'It&#8217;s &lt;em&gt;good&lt;/em&gt; theatre.' };
  const out = sanitizeReviewRecord(d);
  assert.equal(out.fullText, 'It’s good theatre.');
  assert.equal(out.fullTextTrimmed.fromLength, d.fullText.length);
  assert.equal(sanitizeReviewRecord(out), out);
  assert.equal(hasCodedText(preCleanForStorage('One &raquo; two.')), false);
  const locked = { ...d, _locked: true };
  assert.equal(sanitizeReviewRecord(locked), locked);
});

test('Windows-1252 codes become punctuation, not control characters', () => {
  assert.equal(decode('wait&#151;what&#146;s &#x97;'), 'wait—what’s —');
});

test('a long run of spaces stays fast', () => {
  const t0 = Date.now();
  crumbs('a' + ' '.repeat(100000) + 'b');
  assert.ok(Date.now() - t0 < 2000);
});
