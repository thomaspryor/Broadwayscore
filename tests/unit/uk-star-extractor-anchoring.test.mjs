/**
 * BRO-3593: UK structural star extractors must not take a rating from a
 * "related reviews" sidebar. Calls the real extractUKStarRating.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { extractUKStarRating, extractScore } = require('../../scripts/lib/score-extractors.js');

const stars = (filled) => (
  Array.from({ length: 5 }, (_, i) => (i < filled ? '<img src="/img/yellow.png">' : '<img src="/img/star-grey.png">')).join(''));

describe('WhatsOnStage star images', () => {
  test('article with no sidebar: own 5 images are read (unchanged behaviour)', () => {
    const html = `<div id="article-star-rating-container">${stars(4)}</div><div class="news-content">x</div>`;
    const r = extractUKStarRating(html, '');
    assert.equal(r.source, 'wos-star-images');
    assert.equal(r.originalScore, '4/5 stars');
  });

  test('sidebar with its own stars: only the article container counts', () => {
    const html = `<div id="article-star-rating-container">${stars(2)}</div><div class="news-content">review</div>` +
      `<aside class="related">${stars(5)}</aside>`;
    const r = extractUKStarRating(html, '');
    assert.equal(r.source, 'wos-star-images');
    assert.equal(r.originalScore, '2/5 stars');
  });

  test('no container and two rated blocks on the page: abstains (page count is not 5)', () => {
    const html = `<a href="https://www.whatsonstage.com/x">x</a>${stars(3)}${stars(5)}`;
    const r = extractUKStarRating(html, '');
    assert.ok(!r || r.source !== 'wos-star-images');
  });

  test('empty container falls back to the whole-page set of five', () => {
    const html = `<div id="article-star-rating-container"></div><div class="news-content">x</div>${stars(3)}`;
    const r = extractUKStarRating(html, '');
    assert.equal(r.originalScore, '3/5 stars');
  });
});

describe('Daily Mail rating_showbiz gif', () => {
  test('single value is read', () => {
    const r = extractUKStarRating('<img src="rating_showbiz_4.gif">', '');
    assert.equal(r.source, 'dailymail-rating-img');
    assert.equal(r.originalScore, '4/5 stars');
  });
  test('same value repeated is still that value', () => {
    const r = extractUKStarRating('<img src="rating_showbiz_4.gif"><img src="rating_showbiz_4.gif">', '');
    assert.equal(r.originalScore, '4/5 stars');
  });
  test('two different values (sidebar / roundup) abstain', () => {
    const r = extractUKStarRating('<img src="rating_showbiz_4.gif"><img src="rating_showbiz_2.gif">', '');
    assert.ok(!r || r.source !== 'dailymail-rating-img');
  });
});

describe('The Recs: self-confirming verdict line beats a headline star run', () => {
  const { extractRecsScore } = require('../../scripts/lib/score-extractors.js');
  // Kilgallen 2026-12-03: title "★★★★★", verdict "★★★ 3 stars".
  const recs = 'Drama Off Broadway Kilgallen – York Theatre ★★★★★ By The Recs AG ' +
    'body of the review, characters two-dimensional. '.repeat(40) +
    'Murder, politics, and mystery don’t always hit the mark ★★★ 3 stars Kilgallen Tickets ' +
    'Latest entries Ms. Blakk For President ★★★★★ Waiting For Lefty ★★★★';
  test('the run confirmed by its own word count is the rating', () => {
    assert.equal(extractRecsScore('', recs, 'Kilgallen').originalScore, '3/5 stars');
  });
  test('extractScore routes the-recs to it', () => {
    assert.equal(extractScore('', recs, 'the-recs', 'Kilgallen').originalScore, '3/5 stars');
  });
  test('words that disagree with the glyphs do not confirm', () => {
    assert.equal(extractRecsScore('', 'Title ★★★★ text ★★ 3 stars', 'X').originalScore, '4/5 stars');
  });
  test('a suffix of a longer run does not confirm', () => {
    assert.equal(extractRecsScore('', 'Title ★★★ text ★★★★★★ 5 stars', 'X').originalScore, '3/5 stars');
  });
  test('a relayed rating is not confirmation', () => {
    assert.equal(extractRecsScore('', 'Title ★★★★☆ review. The Times gave it ★★ 2 stars, unfairly.', 'X').originalScore, '4/5 stars');
  });
  test('a ratings legend row does not confirm', () => {
    assert.equal(extractRecsScore('', 'Title ★★★ body text ★★★★★ 5 stars (12) more', 'X').originalScore, '3/5 stars');
  });
  test('empty-star scale form confirms: ★★★☆☆ 3 stars', () => {
    assert.equal(extractRecsScore('', 'Title ★★★★★ body ★★★☆☆ 3 stars', 'X').originalScore, '3/5 stars');
  });
  test('other UK outlets keep the first run (a related card cannot outrank the article)', () => {
    assert.equal(extractUKStarRating('', 'Article ★★★★ body. Related: Other Show ★★ 2 stars', 'X').originalScore, '4/5 stars');
  });
});

test('BRO-10032: a Stage review with no star of its own does not read the first "More Reviews" card', () => {
  const star = (n) => '<img src="/19stageStar.svg" />'.repeat(n) + '<img src="/19stageNoStar.svg" />'.repeat(5 - n);
  const card = `<h2 class="aos-ArticleTitle"><a href="/reviews/panto">A Christmas Carol: The Panto review</a></h2><div class="aos-ArticleMetaData"><span class="aos-ArticleLocation aos-NM">Watford Palace Theatre</span></div><div class="aos-StarRating aos-FL">${star(2)}</div>`;
  const noVenue = card.replace(/<span class="aos-ArticleLocation[\s\S]*?<\/span>/, '');
  assert.equal(extractScore(`<h1 class="aos-ArticleTitle">Old Times</h1><p>Body</p>${noVenue}`, '', 'thestage', 'Old Times'), null);
  const own = `<h1 class="aos-ArticleTitle">Old Times</h1><span class="aos-ArticleLocation">Harold Pinter Theatre</span><div class="aos-StarRating aos-FL100">${star(4)}</div>`;
  assert.equal(extractScore(`<h1 class="aos-ArticleTitle">Old Times</h1><p>Body</p><h3>More Reviews</h3>${card}`, '', 'thestage', 'Old Times'), null);
  assert.equal(extractScore(`${own}<p>Body</p><h3>More Reviews</h3>${card}`, '', 'thestage', 'Old Times').originalScore, '4/5 stars');
});

test('BRO-10032: All That Dazzles reads its printed one star, never a related post in the page data', () => {
  const related = '<script>{"excerpt":"⭐️⭐️⭐️⭐️⭐️ A wonderful evening"}</script>';
  assert.equal(extractScore(`<p>Review by Daz Gale</p><p><span>⭐️</span></p>${related}`, '', 'all-that-dazzles-uk', 'Opening Night').originalScore, '1/5');
  assert.equal(extractScore('<p><span>⭐️</span></p><aside>Other show ⭐️⭐️⭐️⭐️⭐️</aside>', '', 'all-that-dazzles-uk', 'Opening Night').originalScore, '1/5');
  for (const html of ['<p><span>★</span><span>★</span><span>★</span></p>', '<p>Text</p><a href="/fav">★</a>']) {
    assert.equal(extractScore(html, '', 'all-that-dazzles-uk', 'Opening Night'), null);
  }
  assert.equal(extractScore(`<p>No verdict here</p>${related}`, '', 'all-that-dazzles-uk', 'Opening Night'), null);
});
