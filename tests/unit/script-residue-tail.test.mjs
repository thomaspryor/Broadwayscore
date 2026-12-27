import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { stripScriptResidue } = require('../../scripts/lib/script-residue.js');
const prose = 'The performers bring a thoughtful energy to this production. '.repeat(4).trim();

test('removes Word font-definition stubs while preserving review prose', () => {
  for (const stub of [
    '<!-- /* Font Definitions div.Section1 {page:Section1;} -->',
    '<!-- /* Font Definitions a:link, a:visited, div.WordSection1 {page:WordSection1;}',
    '<!-- /* Font Definitions',
  ]) assert.equal(stripScriptResidue(`${stub} ${prose}`), prose);
});

test('keeps prose mentioning font definitions', () => {
  const text = `${prose} The designer discussed font definitions during the interview.`;
  assert.equal(stripScriptResidue(text), text);
});

// RULE21: exact output catches orphan comment delimiters as well as CSS names.
for (const banner of ['Font', 'Style', 'List']) {
  test(`removes a complete Word ${banner} Definitions block without orphan delimiters`, () => {
    const css = `<!-- /* ${banner} Definitions */ @font-face {font-family:Arial; panose-1:2 4 5 3; mso-font-charset:0;} `
      + '/* Style Definitions */ p.MsoNormal {margin:0in; font-size:12pt; mso-style-qformat:yes;} -->';
    assert.equal(stripScriptResidue(`${css} ${prose}`), prose);
    assert.equal(stripScriptResidue(`${prose} ${css}`), prose);
  });
  test(`removes an unclosed Word ${banner} Definitions stub`, () => {
    assert.equal(stripScriptResidue(`<!-- /* ${banner} Definitions div.Section1 {page:Section1;} --> ${prose}`), prose);
  });
}

for (const arrow of ['►\u00a0', '&#9658;&#160;', '&#x25ba;&nbsp;']) {
  test(`removes a Blogger archive tail with ${arrow} arrows`, () => {
    const widget = `Blog Archive ${arrow} 2026 (15) ${arrow} April (5) ${arrow} March (4) Total Pageviews Powered by Blogger .`;
    assert.equal(stripScriptResidue(`${prose}\n\n${widget}`), prose);
  });
}

test('leaves a prose mention of Blog Archive or a year/month count alone', () => {
  for (const tail of ['The Blog Archive is a useful resource.', 'Blog Archive 2026 (15) April (5)', '► April (5) is the fifth scene in the programme.']) {
    const text = `${prose}\n\n${tail}`;
    assert.equal(stripScriptResidue(text), text);
  }
});

test('removes Blogger rpc_relay and incomplete tooltip CSS without swallowing following prose', () => {
  const call = "BLOG_CMT_createIframe('https://www.blogger.com/rpc_relay.html');";
  const css = '.post-body a.b-tooltip-container { position: relative; display: inline-block; } '
    + '.post-body a.b-tooltip-container .post-body a.b-tooltip-container @media (hover: hover) { .post-body a.b-tooltip-container:hover }';
  for (const residue of [call, `${call} ${css}`, css]) {
    assert.equal(stripScriptResidue(`${prose}\n\n${residue}`), prose);
    assert.equal(stripScriptResidue(`${residue}\n\n${prose}`), prose);
  }
  const fullRule = '.post-body a.b-tooltip-container {position:absolute; display:block; z-index:2;}';
  assert.equal(stripScriptResidue(`${prose}\n\n${fullRule}`), prose);
  const mention = `${prose} The designer wrote .post-body a.b-tooltip-container in the programme.`;
  assert.equal(stripScriptResidue(mention), mention);
});

test('removes glsr/gdpr CSS even when the last declaration has no semicolon', () => {
  for (const css of [
    '.glsr-button,.glsr-form button[type=submit]{background:red!important;color:white!important;cursor:pointer}'
      + '.glsr-button:hover,.glsr-form button[type=submit]:hover{background:blue!important}'
      + '.glsr label,.glsr span,.glsr p{color:white!important}',
    '#gdpr-consent-tool-wrapper{position:fixed;display:none}.gdpr-button{color:white}',
  ]) {
    assert.equal(stripScriptResidue(`${css}\n\n${prose}`), prose);
    assert.equal(stripScriptResidue(`${prose}\n\n${css}`), prose);
  }
});

test('removes a charset stylesheet with nested and partially stripped media rules', () => {
  const css = '@charset "UTF-8"; .il-ic-info-banner-native-play-btn i::before {font-size:0px; color:white;} '
    + 'span.il-ic-info-stretch {margin:0 auto; height:4px;} /* Button Animation Ends */ '
    + '@media screen and (min-width:500px) { @-webkit-keyframes il-ic-ripple {0% {opacity:1;transform:scale(0);} 100% {opacity:0;transform:scale(1);}} } '
    + '/* Styles End */\\ /* Styles Start */ @media screen and (min-width:550px) { '
    + '@media screen and (min-width:728px) { @keyframes il-ic-ripple {0% {opacity:1;transform:scale(0);} 100% {opacity:0;transform:scale(1);}} }';
  assert.equal(stripScriptResidue(`${css}\n\n${prose}`), prose);
  assert.equal(stripScriptResidue(`${prose}\n\n${css}\n\n${prose}`), `${prose}\n\n${prose}`);
});

test('does not consume prose after charset or change ordinary CSS-shaped quotations', () => {
  for (const tail of ['The designer wrote @charset "UTF-8"; in her notes.', 'The verdict {color: red} is printed on the programme.', 'The programme describes GDPR requests and font definitions.']) {
    const text = `${prose}\n\n${tail}`;
    assert.equal(stripScriptResidue(text), text);
  }
  const text = `${prose} .Hello is the name {color: red} printed on the programme.`;
  assert.equal(stripScriptResidue(`@charset "UTF-8"; .banner {color:red;} ${text}`), text);
});

test('one-declaration CSS cousins are removed without mistaking a prose brace for CSS', () => {
  for (const css of ['.wpgmza_map img {max-width:none !important;}', '#masthead-bar-one {display:none}', '.ad-container .ad-slot > div{background-color:rgba(0,0,0,0) !important}']) {
    assert.equal(stripScriptResidue(`${prose}\n\n${css}`), prose);
  }
});
