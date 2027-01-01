/**
 * BRO-10439: a "Related" box in the middle of a review holds its teaser cards as <article> tags inside the review's own
 * <article>, and the reader stopped at the first </article>. Houston Press on the Mean Girls tour kept 1,039 of its
 * ~5,000 characters, so the models refused it as "not a review". Texts are invented; the markup is the stored pages'.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { extractArticleText } = require('../../scripts/lib/article-extractor.js');

const para = (s) => `<p>${s}</p>`;
const OPENING = para('The Lighthouse Keepers asks for an evening of patience and then repays it in full. The staging is spare and the two leads fill it with weather and regret. '.repeat(3));
const VERDICT = para('The second act sags for ten minutes, but the last scene is as moving as anything on this stage all year. '.repeat(4) + 'See it while you can.');
const CARD = '<article data-post-id="3082" class="tag-homepage type-post"><figure><img src="x.jpg"></figure><h2><a href="/preview">A New Lighthouse Play Arrives in Town</a></h2></article>';
const BOX = `<div class="fdn-in-article-related"><h3 class="wp-block-heading">Related</h3><div class="wp-block-newspack-blocks-homepage-articles"><div data-posts>${CARD}${CARD}</div></div></div>`;
const page = (inner) => `<html><body><article id="post-1">${inner}</article><footer>Contact</footer></body></html>`;

test('a related box in the middle does not end the review', () => {
  const text = extractArticleText(page(OPENING + BOX + VERDICT), 'example-press.com');
  assert.match(text, /See it while you can\./);
  assert.doesNotMatch(text, /New Lighthouse Play Arrives|Related/, 'the box itself is not review text');
});

const LATER = para('The run continues through the spring, and the company has promised a second look at the staging once the lead returns from leave. '.repeat(4));

test('a photo that Drupal wraps in an article tag does not end the review', () => {
  const photo = '<figure><article class="media media--type-image"><div class="field__label">Image</div><img src="a.jpg"></article></figure>';
  assert.match(extractArticleText(page(OPENING + photo + VERDICT), 'example-press.com'), /See it while you can\./);
});

test('a theme that wraps the body in a nested article keeps the body', () => {
  const body = `<article class="body"><a href="/x">Photos</a>${OPENING}${VERDICT}</article>`;
  const text = extractArticleText(page(body + LATER), 'example-press.com');
  assert.match(text, /asks for an evening of patience/);
  assert.match(text, /See it while you can\./);
});

test('a roundup whose short reviews are nested articles keeps them', () => {
  const capsule = `<article class="capsule"><h2><a href="/show">The Lighthouse Keepers</a></h2>${para('A spare, salty two-hander that earns its silences. The second act sags, but the last scene is superb and both leads are never less than gripping. '.repeat(2).trim())}</article>`;
  const text = extractArticleText(page(para('This week in theatre.') + capsule + capsule + LATER), 'example-press.com');
  assert.match(text, /earns its silences/);
});

test('reader comments stay out once the review runs past a related box', () => {
  const comment = '<article id="div-comment-1" class="comment-body"><a href="/u">Pat</a><p>I disagree with all of this.</p></article>';
  const text = extractArticleText(page(OPENING + BOX + VERDICT + LATER + comment + comment), 'example-press.com');
  assert.match(text, /See it while you can\./);
  assert.doesNotMatch(text, /I disagree/);
});

test('a comments section in plain divs is neither review nor let in', () => {
  const comments = `<div id="comments" class="comments-area"><ol><li>${para('My own view is that the critic saw a different evening from the one that I sat through. '.repeat(6).trim())}</li></ol></div>`;
  const after = extractArticleText(page(OPENING + BOX + VERDICT + LATER + comments), 'example-press.com');
  assert.match(after, /See it while you can\./);
  assert.doesNotMatch(after, /My own view/);
  const under = extractArticleText(page(OPENING + VERDICT + BOX + '<div>The Press is free to read.</div>' + comments), 'example-press.com');
  assert.doesNotMatch(under, /My own view|free to read/, 'comments do not count as more review after the box');
});

test('a comment-count badge is not the comments section', () => {
  const badge = '<div class="comments"><a href="#comments">3 comments</a></div>';
  const text = extractArticleText(page(badge + OPENING + BOX + badge + VERDICT + LATER).replace('</article></body>', '</article ></body>'), 'example-press.com');
  assert.match(text, /See it while you can\./);
  assert.match(text, /returns from leave/);
});

test('an unclosed article tag earlier on the page does not turn a later one into a card', () => {
  const html = `<html><body><article class="promo"><article><h2><a href="/a">Capsule</a></h2><p>Short and true.</p></article><main>${OPENING}${VERDICT}<article><a href="/b">A short capsule inside main</a></article>${LATER}</main></body></html>`;
  const text = extractArticleText(html, 'example-press.com');
  assert.match(text, /See it while you can\./);
  assert.match(text, /A short capsule inside main/, 'nothing is cut when the nesting cannot be trusted');
});

test('a BLOX page keeps the headline and the review, without its share and login text', () => {
  const html = `<html class="tncms"><body><article><h1 class="headline"><span>The Lighthouse Keepers shines</span></h1><div>Share this. Sign in past the paywall.</div>`
    + `<div id="article-body"  itemprop="articleBody" class="asset-content"><div class="row">${OPENING}</div>${CARD}<h3>A second act that sags</h3><ul><li><a href="/other">Another story</a></li><li>Three stars</li></ul><blockquote>The sea keeps its own time.</blockquote>${VERDICT}</div><p>Get email notifications daily! Your notification has been saved.</p></article></body></html>`;
  const text = extractArticleText(html, 'example-press.com');
  assert.match(text, /^The Lighthouse Keepers shines/);
  assert.match(text, /See it while you can\./);
  assert.match(text, /A second act that sags[\s\S]*Three stars[\s\S]*The sea keeps its own time\./);
  assert.doesNotMatch(text, /paywall|notification|Another story/);
});

test('a BLOX body with review text in bare divs is not cut down to its paragraphs', () => {
  const bare = `<div>${'The storm scene is staged with two lamps and a bucket, and it is the best thing in the evening. '.repeat(4).trim()}</div>`;
  const html = `<html class="tncms"><body><article><div id="article-body" itemprop="articleBody">${OPENING}${bare}${VERDICT}</div></article></body></html>`;
  assert.match(extractArticleText(html, 'example-press.com'), /two lamps and a bucket/);
});

test('teaser cards on a page with no enclosing article are left as they were', () => {
  const listing = `<html><body><main>${CARD}${CARD}<div>${OPENING}${VERDICT}</div></main></body></html>`;
  const text = extractArticleText(listing, 'example-press.com');
  assert.match(text, /See it while you can\./);
  assert.match(text, /New Lighthouse Play Arrives/);
});

test('cards under the last paragraph still end the review', () => {
  const furniture = '<p>View the calendar and support our work today.</p><div>The Press is free to read. But not to produce.</div>';
  const text = extractArticleText(page(OPENING + VERDICT + BOX + furniture), 'example-press.com');
  assert.match(text, /See it while you can\./);
  assert.doesNotMatch(text, /free to read/);
});
