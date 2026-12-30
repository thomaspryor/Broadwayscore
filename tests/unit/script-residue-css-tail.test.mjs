import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { stripScriptResidue } = require('../../scripts/lib/script-residue.js');
const prose = 'The actors bring warmth and wit to the stage, and the production gives every scene room to breathe. The result is a moving and memorable evening in the theatre.';
const cases = [
  ['ad blocker', 'a[href^="https://example.com/"]{display:none !important;}'],
  ['BWW', '.portus-main-article-block blockquote:before { content: "\\201C"; font-size: 4.625rem; } .portus-main-article-block ol'],
  ['partner feeds', 'table#partner_feeds ul { margin-left: 2.9em; }'],
  ['Blogger archive', '&#9658;&#160; 2017 (40) &#9658;&#160; December (2) &#9658;&#160; November (1)'],
  ['paragraph and page', 'p.p1 {margin: 0.0px 0.0px 0.0px 0.0px;} @page WordSection1 {size:8.5in 11in; margin:1in;}'],
  ['Word span', 'span.BodyTextChar {mso-style-name:"Body Text Char"; mso-style-noshow:yes;}'],
  ['VML', 'v\\:* {behavior:url(#default#VML);}'],
  ['ad container', '.cnx-ad-container .cnx-ad-slot iframe{box-sizing:border-box;border:3px solid #fff !important;}'],
];
for (const [name, residue] of cases) test(name, () => {
  assert.equal(stripScriptResidue(`${prose}\n\n${residue}`), prose);
});
test('ordinary prose mentioning an archive is preserved', () => {
  const text = `${prose} The archive lists 2017 (40) and December (2) among its entries.`;
  assert.equal(stripScriptResidue(text), text);
});

test('truncated page rule is removed at the end of a review', () => {
  assert.equal(stripScriptResidue(`${prose} @page WordSection1 {size:8.5in 11in; margin:1in;`), prose);
});
test('a damaged ad rule before another rule is removed', () => {
  assert.equal(stripScriptResidue(`${prose} a[href^="https://one.example/"]{display:none a[href^="https://two.example/"]{display:none;}`), prose);
});
test('complete ad rules followed by an unterminated last one leave only prose', () => {
  assert.equal(stripScriptResidue(`${prose} a[href^="https://one.example/"]{display:none !important;} a[href^="https://two.example/"]{display:none`), prose);
});
test('a complete BWW list rule leaves no orphan braces', () => {
  const out = stripScriptResidue(`${prose} .portus-main-article-block ol { margin: 0; padding: 0; }`);
  assert.doesNotMatch(out, /[{}]/);
});
test('a longer BWW list selector is left whole, not mangled', () => {
  const text = `${prose} .portus-main-article-block ol li { margin: 0; padding: 0; }`;
  assert.doesNotMatch(stripScriptResidue(text), /\. li \{|theatre\. li/);
});

test('a lone Word section rule and its comment closer are cut from the head (BRO-10198)', () => {
  const prose = 'A couple of weeks ago, a friend remarked that most of my recent reviews have been negative. She asked if I had liked anything at all this season, and I said yes.';
  const out = stripScriptResidue(`div.WordSection1 {page:WordSection1;} --> ${prose}`);
  assert.equal(out.trim(), prose);
});

test('a closed Word style banner ending in a section rule is still cut whole (BRO-10198)', () => {
  const prose = 'A couple of weeks ago, a friend remarked that most of my recent reviews have been negative. She asked if I had liked anything at all this season, and I said yes.';
  for (const css of ['p.MsoNormal {margin:0in; font-size:12.0pt;} ']) {
    const out = stripScriptResidue(`<!-- /* Style Definitions */ ${css}div.WordSection1 {page:WordSection1;} --> ${prose}`);
    assert.equal(out.trim(), prose);
  }
});
