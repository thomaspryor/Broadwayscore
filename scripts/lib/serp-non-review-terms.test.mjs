import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { nonReviewTerm } = require('./serp-non-review-terms.js');

const keep = [
  ['London Box Office suffix (BRO-9879)', { title: 'Review: GREASE at the Dominion Theatre - London Box Office', url: 'https://www.londonboxoffice.co.uk/news/post/grease-musical-review', showTitle: 'Grease' }],
  ['Linda Gross Theater', { title: 'Infinite Life review', url: 'https://www.thestage.co.uk/reviews/infinite-life-review-linda-gross-theater-new-york-annie-baker', showTitle: 'Infinite Life' }],
  ['the play Interview', { title: 'Interview review', url: 'https://www.standard.co.uk/culture/theatre/interview-riverside-studios-review-robert-sean-leonard-b1245011.html', showTitle: 'Interview' }],
  ['reviews-interviews section', { title: 'Ride', url: 'https://www.londontheatre1.com/archive-news-reviews-interviews/uk-theatre-2023/ride-review/', showTitle: 'Ride' }],
  ['uInterview outlet', { title: 'Aladdin review', url: 'http://uinterview.com/reviews/stage/aladdin-the-musical-review/', showTitle: 'Aladdin' }],
  ['review and photos', { title: 'Review and photos: La Cage aux Folles', url: 'https://www.gramilano.com/2023/08/review-and-photos-la-cage-aux-folles/', showTitle: 'La Cage aux Folles' }],
];
for (const [name, args] of keep) test(`keeps: ${name}`, () => assert.equal(nonReviewTerm(args), null));

test('keeps: a headline with gross-out in it', () => assert.equal(nonReviewTerm({ title: 'Review: gross-out comedy Toxic Avenger', showTitle: 'The Toxic Avenger' }), null));

const drop = [
  ['box office report', { title: 'Broadway box office: Wicked leads', url: 'https://deadline.com/2026/12/broadway-box-office-wicked/', showTitle: 'Wicked' }],
  ['report on a London Box Office page', { title: 'West End box office record - London Box Office', url: 'https://www.londonboxoffice.co.uk/news/post/record', showTitle: 'Wicked' }],
  ['grosses', { title: 'Dear Evan Hansen Broadway Grosses', url: 'https://www.broadwayworld.com/grosses/DEAR-EVAN-HANSEN', showTitle: 'Dear Evan Hansen' }],
  ['interview', { title: 'Lucy Prebble interview', url: 'https://www.telegraph.co.uk/theatre/lucy-prebble-interview-succession-the-effect/', showTitle: 'The Effect' }],
  ['the star of Interview, interviewed', { title: 'Robert Sean Leonard interview', url: 'https://x.com/robert-sean-leonard-interview', showTitle: 'Interview' }],
  ['Interview: an interview, on a review site', { title: 'Interview: an interview with the star | Stage Reviews', url: 'https://x.com/a', showTitle: 'Interview' }],
  ['London box office news', { title: 'London box office: Wicked breaks records', url: 'https://x.com/wicked', showTitle: 'Wicked' }],
  ['interview with the star of Interview', { title: 'Robert Sean Leonard interview: on Interview', url: 'https://x.com/robert-sean-leonard-interview-talks', showTitle: 'Interview the Play' }],
  ['obituary', { title: 'Michael Sanders obituary', url: 'https://www.ft.com/content/abc', showTitle: 'Good' }],
  ['cast news', { title: 'Cast announced for 2:22', url: 'https://x.com/cast-announced-for-222', showTitle: '2:22 A Ghost Story' }],
  ['photos', { title: 'Photos: First look at Oliver!', url: 'https://x.com/oliver', showTitle: 'Oliver!' }],
];
for (const [name, args] of drop) test(`drops: ${name}`, () => assert.ok(nonReviewTerm(args)));

test('per-outlet discovery and RSS both use this rule, not a private word list', async () => {
  const fs = await import('node:fs');
  for (const f of ['url-discovery.js', 'rss-discovery.js']) {
    const src = fs.readFileSync(new URL(`./${f}`, import.meta.url), 'utf8');
    assert.match(src, /nonReviewTerm\(\{ title[^}]*showTitle/, f);
    assert.doesNotMatch(src, /\[[^\]]*'interview'[^\]]*'box[ -]office'/, f);
  }
});
