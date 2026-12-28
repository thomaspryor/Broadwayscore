/**
 * BRO-8829: recognising a review we hold behind a Google result without a link.
 * Rows are real answers from 2026-12-25 (titles and breadcrumbs as returned).
 * Run: node --test scripts/lib/census-hidden-match.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { reviewIdentity, matchHiddenRow, settleShowArms, isOffShowCode, matchRebuiltUrl } = require('./census-hidden-match.js');

const PJ = 'Private Jones';
const HELD = [
  'https://www.theguardian.com/stage/2026/dec/22/private-jones-star-sniper-nurse-gwenolyn-bsl',
  'https://loureviews.blog/2026/12/23/play-review-private-jones-at-southwark-playhouse-elephant/',
  'https://www.londontheatre.co.uk/reviews/private-jones-review-southwark-playhouse',
  'https://www.broadwayworld.com/westend/article/Review-PRIVATE-JONES-Southwark-Playhouse-Elephant-20261219',
  'https://www.thestage.co.uk/reviews/private-jones-review-southwark-playhouse-elephant-london-james-spence',
  'https://www.bestoftheatre.co.uk/blog/post/private-jones-part-of-the-sound-music-video',
];
const match = (displayed_link, title, held = HELD, showTitle = PJ) => matchHiddenRow({ displayed_link, title }, held, { showTitle });

test('one identity per article: www, slash, .html and tracking do not make a second review', () => {
  const id = reviewIdentity('https://www.nytimes.com/2026/12/17/theater/spring-awakening-review.html');
  assert.equal(reviewIdentity('https://nytimes.com/2026/12/17/theater/spring-awakening-review/'), id);
  assert.equal(reviewIdentity('https://www.nytimes.com/2026/12/17/theater/spring-awakening-review.html?utm_source=x'), id);
  assert.notEqual(reviewIdentity('https://a.com/post.cfm?p=1'), reviewIdentity('https://a.com/post.cfm?p=2'));
});

test('a breadcrumb slug, cut short or not, finds the held review', () => {
  assert.equal(match('https://www.theguardian.com › stage › 2026 › dec › private-jones-star-sniper-nur...', 'Private Jones review: star sniper sets his sights'), HELD[0]);
  assert.equal(match('https://www.thestage.co.uk › reviews › private-jones-review-southwark-playhouse...', 'Private Jones review'), HELD[4]);
});

test('a breadcrumb with only site labels falls back to the headline', () => {
  assert.equal(match('https://loureviews.blog › Theatre', 'Play review: Private Jones at Southwark Playhouse Elephant'), HELD[1]);
  assert.equal(match('https://www.londontheatre.co.uk › Reviews', "'Private Jones' review — this wartime tale is a thoughtful and ..."), HELD[2]);
  assert.equal(match('https://www.broadwayworld.com › westend', 'Review: PRIVATE JONES, Southwark Playhouse Elephant'), HELD[3]);
});

test('other pages are never credited', () => {
  assert.equal(match('https://www.thestage.co.uk › reviews › invisible-me-review-southwark-playhouse-...', 'Invisible Me review at Southwark Playhouse Borough - The Stage'), null, 'another show, same outlet and venue');
  assert.equal(match('https://www.bestoftheatre.co.uk › London Shows', 'Private Jones - Southwark Playhouse Elephant - Best of Theatre'), null, 'a listing, not the held page');
  assert.equal(match('https://www.timeout.com › london', 'Private Jones review'), null, 'an outlet we hold nothing from');
  assert.equal(match('', 'Private Jones review'), null);
  assert.equal(match('https://loureviews.blog › Theatre', 'Hamlet review at Southwark Playhouse Elephant'), null, 'shares only the venue words');
  const earnest = ['https://www.theguardian.com/stage/2026/dec/01/importance-of-being-earnest-review'];
  assert.equal(match('https://www.theguardian.com › stage', 'The Importance of Being Earnest cast announced', earnest, 'The Importance of Being Earnest'), null, 'news, not a review');
  assert.equal(match('https://www.theguardian.com › stage', 'The Importance of Being Earnest review', earnest, 'The Importance of Being Earnest'), earnest[0]);
  const dated = (title) => matchHiddenRow({ displayed_link: 'https://a.example › Reviews', title }, ['https://a.example/spring-awakening-review'], { showTitle: 'Spring Awakening', showYear: 2026 });
  assert.equal(dated('Spring Awakening review (2015)'), null, 'an earlier production');
  assert.equal(matchHiddenRow({ displayed_link: 'https://a.example › 2026 › the-tempest-review', title: 'The Tempest review' }, ['https://a.example/2025/the-tempest-review'], { showTitle: 'The Tempest', showYear: 2025 }), null, 'same slug, another year');
  assert.equal(dated('Spring Awakening review (2026)'), 'https://a.example/spring-awakening-review');
  const two = ['https://nystagereview.com/2026/12/13/a-view-from-the-bridge-great-play-great-acting-great-space/', 'https://nystagereview.com/2026/12/13/a-view-from-the-bridge-an-intimate-look/'];
  assert.equal(match('https://nystagereview.com › 2026/12/13 › a-view-from-the-bridge...', 'A View from the Bridge', two, 'A View From the Bridge'), null, 'two candidates: no guess');
  assert.equal(match('https://nystagereview.com › 2026/12/13 › a-view-from-the-bridge-great-play-gre...', 'A View from the Bridge', two, 'A View From the Bridge'), two[0]);
  assert.equal(match('https://www.londonboxoffice.co.uk › Theatre News › Reviews', "Review: CINDERELLA at Sadler's Wells", ['https://www.londonboxoffice.co.uk/news/post/review-cinderella'], 'Cinderella'), null, 'a one-word title names many productions');
});

test('settleShowArms: one review counts once and wrong-show files count for nothing', () => {
  const out = settleShowArms({
    showTitle: 'Spring Awakening',
    disk: [
      { url: 'https://www.theguardian.com/stage/2026/dec/14/spring-awakening-review', offShow: false },
      { url: 'https://culturesauce.com/spring-awakening-danya-taymor-off-broadway-review/', offShow: false },
      { url: 'https://example.com/spring-awakening-review-2015', offShow: true },
    ],
    arms: [{
      urls: [
        'https://www.theguardian.com/stage/dec/spring-awakening-review', // rebuilt from a breadcrumb that omits the date
        'https://culturesauce.com/spring-awakening-danya-taymor-off-broadway-review',
        'https://example.com/spring-awakening-review-2015',
        'https://new.example/spring-awakening-review',
      ],
      hidden: [
        { displayed_link: 'https://example.com › spring-awakening-review-2015', title: 'Spring Awakening review' },
        { displayed_link: 'https://exeuntnyc.com › Reviews', title: 'Review: Spring Awakening at Studio Seaview' },
        { displayed_link: 'https://tickets.example › events', title: 'Spring Awakening tickets' },
      ],
    }],
  });
  assert.equal(out.disk.length, 2);
  assert.equal(out.offShow, 1);
  assert.deepEqual(out.arms[0].urls, [
    'https://www.theguardian.com/stage/2026/dec/14/spring-awakening-review',
    'https://culturesauce.com/spring-awakening-danya-taymor-off-broadway-review/',
    'https://new.example/spring-awakening-review',
  ]);
  assert.deepEqual(out.arms[0].hiddenUnknown.map((r) => r.displayed_link), ['https://exeuntnyc.com › Reviews'], 'a likely review we do not hold is reported');
});

test('a real URL from another year is its own article, whatever the slug', () => {
  assert.equal(matchRebuiltUrl('https://a.example/2026/spring-awakening-review', ['https://a.example/2015/spring-awakening-review']), null);
  assert.equal(matchRebuiltUrl('https://a.example/stage/dec/spring-awakening-review', ['https://a.example/stage/2026/dec/14/spring-awakening-review']), 'https://a.example/stage/2026/dec/14/spring-awakening-review');
  const out = settleShowArms({ showTitle: 'Spring Awakening', disk: [{ url: 'https://a.example/2015/spring-awakening-review', offShow: true }], arms: [{ urls: ['https://a.example/2026/spring-awakening-review'] }] });
  assert.deepEqual(out.arms[0].urls, ['https://a.example/2026/spring-awakening-review']);
});

test('only an exclusion that means "not this show\'s review" leaves the count', () => {
  for (const code of ['wrongProduction', 'wrongShow', 'isRoundupArticle']) assert.equal(isOffShowCode(code), true, code);
  for (const code of [null, 'duplicateOf', 'noTextOrScoreSignal']) assert.equal(isOffShowCode(code), false, String(code));
});
