// BRO-6761: curtainup.com table-layout pages returned 0 chars from every generic pattern.
import { test } from 'node:test';
import assert from 'node:assert';
import { extractArticleText, extractCurtainUpBody } from '../../scripts/lib/article-extractor.js';

const para = (n) => `Synthetic review paragraph ${n} about the staging, the performances and the design, long enough to count as prose.`;
const PAGE = `<html><body><table><tr><td class=yellow><a href="index.html">HOME PAGE</a></td><td>
<table><tr><td>Header nav cell</td></tr></table>
<table class="pic" align="left"><tr><td><img src="x.jpg"><div>Caption text</div></td></tr></table>
${[1, 2, 3, 4].map(para).join('\n\n')}
<table class = credit border="0"><tr><td bgcolor="#CCCCCC">Show Title<br>Directed by Someone<br>Reviewed by Critic Name based on press performance.</td></tr></table>
</td></tr></table></body></html>`;

test('extracts the review between the photo table and the credit table', () => {
  const t = extractCurtainUpBody(PAGE);
  assert.ok(t.includes('Synthetic review paragraph 1') && t.includes('paragraph 4'));
  assert.ok(!/HOME PAGE|Header nav|Caption text|Directed by|Reviewed by/.test(t), t);
});

test('extractArticleText dispatches curtainup.com URLs to it', () => {
  const t = extractArticleText(PAGE, 'http://www.curtainup.com/showname15.html');
  assert.ok(t && t.includes('paragraph 2') && !/HOME PAGE/.test(t));
});

test('no credit table or a stub body fails loud (null)', () => {
  assert.equal(extractCurtainUpBody('<html><body><table></table>short</body></html>'), null);
  assert.equal(extractCurtainUpBody(PAGE.replace(/Synthetic review paragraph [1-4][^\n]*/g, 'x')), null);
});

test('credit table with several class tokens still anchors', () => {
  const t = extractCurtainUpBody(PAGE.replace('class = credit', 'class="box credit"'));
  assert.ok(t && t.includes('paragraph 3'));
});

test('a photo table in the middle of the review does not cut the start off', () => {
  const mid = PAGE.replace(para(3), `<table class="pic" align="right"><tr><td><img src="y.jpg"></td></tr></table>${para(3)}`);
  const t = extractCurtainUpBody(mid);
  assert.ok(t.includes('paragraph 1') && t.includes('paragraph 4'));
});

test('curtainup.com is not a dedicated host: pages without a credit table keep the generic fallback', () => {
  const html = `<html><body>${[1, 2, 3, 4, 5].map((n) => `<p>${para(n)}</p>`).join('')}</body></html>`;
  const t = extractArticleText(html, 'http://www.curtainup.com/old.html');
  assert.ok(t && t.includes('paragraph 2'));
});

// BRO-10429: the layouts below returned null, so their reviews were filed with no text. Invented prose throughout.
const LONG = Array.from({ length: 10 }, (_, i) => para(i + 1)).join('<br><br>');
const MENU = '<table cellspacing="0" cellpadding="4" width="100%" border="0"><tr><td class=yellow><a href="index.html">HOME PAGE</a> MISCELLANEOUS</td>';
const PHOTO = '<table class="pic" align="left" width="169"><tr><td>Caption text</td></tr></table>';
const onlyReview = (html) => {
  const t = extractCurtainUpBody(html);
  assert.ok(t, 'no text read');
  assert.ok(t.includes('review paragraph 1 ') && t.includes('review paragraph 10 '), t);
  assert.ok(!/HOME PAGE|MISCELLANEOUS|Caption text|Directed by|Search CurtainUp|Song List/.test(t), t);
};

test('2016-19 layout: the white search cell closes the review', () => {
  onlyReview(`${MENU}</table>${PHOTO}${LONG}<td class=white valign="top" width="290">Search CurtainUp</td></html>`);
});

test('2016-19 layout with a song list: the plain table closes the review before the search cell', () => {
  onlyReview(`${MENU}</table>${PHOTO}${LONG}<table class= "plain" border=0><tr><td>Song List</td></tr></table><td class=white>Search CurtainUp</td>`);
});

test('1990s layout: one wrapping table, heading above, bordered or grey credits below', () => {
  for (const attrs of ['BORDER=4 WIDTH="100%"', 'bgcolor=#CCCCCC']) {
    onlyReview(`${MENU}<td><H2>Show Title</H2>${LONG}<TABLE ${attrs}><tr><td>Directed by Someone</td></tr></TABLE></td></tr></table>`);
  }
});

test('the menu table never closes: the review opens with the center cell', () => {
  onlyReview(`${MENU}<td class="center" valign="top">${LONG}<table class = credit><tr><td>Directed by Someone</td></tr></table></td></tr></table>`);
});

test('a grey cell with only a few lines before it is not taken for a review', () => {
  assert.equal(extractCurtainUpBody(`${MENU}</table>${para(1)}<td class=gray>Search CurtainUp</td>`), null);
});

const END = '<td class=white>Search CurtainUp</td>';

test('a newer review stacked above an older one is refused, not filed as the older one', () => {
  const older = LONG.replaceAll('Synthetic', 'Older');
  assert.equal(extractCurtainUpBody(`${MENU}<td class="center"><table><tr><td>Song List</td></tr></table>${LONG}<table><tr><td>Song List</td></tr></table><h3>Original Review</h3>${older}${END}`), null);
});

test('a heading part-way down does not cut the first half off a review', () => {
  assert.equal(extractCurtainUpBody(`${MENU}</table>${LONG}<h3>The second play</h3>${LONG}${END}`), null);
});

test('the quote from the play that opens a page is not mistaken for a lost review', () => {
  onlyReview(`${MENU}</table><table class="quote"><tr><TD valign="top" align="right">${[1, 2, 3, 4, 5].map((n) => `A line the character says, number ${n}, which goes on for quite some time before it stops.`).join(' ')}</TD></tr></table>${LONG}${END}`);
});

test('a long menu before a grey cell is not a review', () => {
  const menu = Array.from({ length: 60 }, (_, i) => `Etcetera and short term listings ${i}`).join('<br>');
  assert.equal(extractCurtainUpBody(`<table><tr><td>x</td></tr></table>${menu}<td class="gray">Links</td>`), null);
});

test('class lists with several names still mark the end of the review', () => {
  onlyReview(`${MENU}</table>${LONG}<td class="box white">Search CurtainUp</td>`);
});

test('a grey box inside the review does not cut off the second half', () => {
  assert.equal(extractCurtainUpBody(`${MENU}</table>${LONG}<table class="plain"><tr><td>Song List</td></tr></table>${LONG}${END}`), null);
});

test('an unquoted class does not pick up the next attribute', () => {
  assert.equal(extractCurtainUpBody(`<table></table>${LONG}<td class=yellow bgcolor=white>x</td>`), null);
});
