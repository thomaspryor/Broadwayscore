// BRO-9708: old Evening Standard / Daily Mail pages print no star of their own, so
// the raw-HTML fallback read another story's: a photo gallery of other shows (91 of
// 98 such Standard files stored 4/5) and a sidebar headline "except two stars" (2/5).
// Synthetic pages in the live markup shape; no review text is copied.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { extractScore, stripOtherStoryStars } = require('./score-extractors.js');

const body = '<p>The production is brisk and the cast work hard all evening.</p>'.repeat(40);
const text = 'The production is brisk and the cast work hard all evening. '.repeat(40);
const page = (extra, head = '') => `<html><body><h1>Some Play, Some Theatre - review</h1>${head}${body}${extra}</body></html>`;
const score = (html, outlet, t = text) => extractScore(html, t, outlet, 'Some Play')?.originalScore ?? null;

const q = (o) => JSON.stringify(o).replace(/"/g, '&quot;');
const gallery = (item) => '<div data-island-hydrate-component="RichGallery" data-island-hydrate-props="'
  + q({ data: { title: 'Latest theatre reviews', gallery: [{ type: 'image', data: item }] } }) + '"></div>';

test('stars in a gallery of other shows are not this review\'s rating', () => {
  assert.equal(score(page(gallery({ title: 'Other', caption: '\n★★★★, Apollo Theatre' })), 'standard'), null);
  assert.equal(score(page(gallery({ title: 'Other Show ★★★★', caption: '' })), 'standard'), null);
  assert.equal(score(page(`<script>{"caption":"★★★★, Apollo Theatre"}</script>`), 'standard'), null);
});

test('a sidebar headline link that says "two stars" is not a rating', () => {
  const link = '<ul><li><a href="/x.html"><span>Team put entire roster up for trade except two stars... as champs look on</span></a></li></ul>';
  for (const o of ['daily-mail', 'mail-on-sunday']) assert.equal(score(page(link), o), null, o);
});

test('stars in post navigation, comment tooltips and icon sheets are ignored', () => {
  assert.equal(score(page('<div><a rel="prev" href="/y">&larr; Another Show, 1955 &#8211; ★★★</a></div>'), 'loureviews'), null);
  assert.equal(score(page('<td title="Aladdin - City Playhouse ★★★★★ - Another Blog"></td>'), 'east-midlands-theatre'), null);
  assert.equal(score(page('<svg class="glyph" aria-label="★★★" id="icon-rating-6-15"><title>★★★</title></svg>'), 'letterboxd'), null);
});

test('the review\'s own star still reads, with other stories\' stars around it', () => {
  const noise = gallery({ title: 'Other ★★', caption: '★★ Other Theatre' }) + '<a href="/z">Another Long Show Title ★</a>';
  assert.equal(score(page(noise, '<div class="stars">★★★☆☆</div>'), 'standard'), '3/5 stars');
  assert.equal(score(page(noise, '<span title="★★★☆☆">★★★☆☆</span>'), 'standard'), '3/5 stars');
  assert.equal(score(page('<a href="/z">except two stars</a>', '<p>Rating: Four out of five stars</p>'), 'daily-mail'), '4/5 stars');
});

test('the gallery is recognised whatever the attribute order', () => {
  const g = gallery({ title: 'Other Show ★★★★', caption: '' });
  const [, comp, props] = g.match(/(data-island-hydrate-component="[^"]*") (data-island-hydrate-props="[^"]*")/);
  assert.equal(score(page(`<div ${props} id="x" ${comp}></div>`), 'standard'), null);
});

test('a rating in the review\'s own linked headline, star link or labelled tooltip is kept', () => {
  assert.equal(score(page('', '<h1><a href="/me">Some Play at Some Theatre ★★★★☆</a></h1>'), 'standard'), '4/5 stars');
  assert.equal(score(page('', '<a href="#verdict">★★★★☆</a>'), 'standard'), '4/5 stars');
  assert.equal(score(page('', '<i title="Critic rating: ★★★★☆"></i>'), 'standard'), '4/5 stars');
});

test('nothing but glyphs and the word "stars" is touched', () => {
  const html = page('<a class="star-rating rating4" href="/a"><img src="stars.png" alt="4 stars">Read</a>');
  assert.equal(stripOtherStoryStars(html), html);
});
