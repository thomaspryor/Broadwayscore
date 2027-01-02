/**
 * BRO-10582: a critic's page opened on one market (Broadway, else West End), so
 * reviews of shows in the other markets looked missing. Renders the real page
 * component and checks what a visitor sees before touching any button.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import CriticDetailClient from '../../src/app/critics/[slug]/CriticDetailClient';
import { criticMarketFilters, filterReviewsByMarket } from '../../src/lib/critic-market';
import type { CriticProfile, ProfileReview } from '../../src/lib/data-types';

// The unit runner compiles JSX to React.createElement, which needs a global.
(globalThis as { React?: typeof React }).React = React;

const reviewsIn = (category: string, n: number): ProfileReview[] => Array.from({ length: n }, (_, i) => ({
  showTitle: `Show ${category} ${i}`, showSlug: `${category}-${i}`, showThumbnail: null, showVenue: 'Example Theatre',
  showOpeningDate: '2026-01-01', showStatus: 'closed', showType: 'play', showCategory: category,
  outletId: 'example', outlet: 'Example Outlet', outletSlug: 'example', criticName: 'Example Critic', criticSlug: 'example-critic',
  url: `https://example.com/${category}-${i}`, publishDate: '2026-01-02', parsedDate: 1767312000000 - i,
  reviewScore: 70, tier: 2, originalRating: null, quote: null,
} as unknown as ProfileReview));

const critic = (reviews: ProfileReview[]): CriticProfile => ({
  name: 'Example Critic', slug: 'example-critic', primaryOutlet: 'Example Outlet', primaryOutletId: 'example',
  outlets: ['Example Outlet'], isFreelancer: false, reviews, reviewCount: reviews.length,
  avgScore: 70, highScore: 70, lowScore: 70, volumeRank: 1, generosityRank: 0,
} as unknown as CriticProfile);

for (const mix of [
  { 'west-end': 4, 'off-west-end': 5 },
  { 'broadway': 4, 'off-broadway': 3 },
  { 'broadway': 3, 'west-end': 6, 'off-west-end': 4, 'off-broadway': 1 },
  { 'off-west-end': 3, 'off-broadway': 5 },
]) {
  test(`critic page opens with every review on it: ${JSON.stringify(mix)}`, () => {
    const reviews = Object.entries(mix).flatMap(([c, n]) => reviewsIn(c, n));
    const html = renderToStaticMarkup(React.createElement(CriticDetailClient, { critic: critic(reviews) }));
    const missing = reviews.filter(r => !html.includes(`${r.showTitle}<`)).map(r => r.showTitle);
    assert.deepEqual(missing, []);
  });
}

test('market buttons still narrow the list, and need two markets with 3+ reviews', () => {
  const reviews = [...reviewsIn('west-end', 4), ...reviewsIn('off-west-end', 3), ...reviewsIn('broadway', 2)];
  const f = criticMarketFilters(reviews);
  assert.deepEqual(f.markets, ['west-end', 'off-west-end']);
  assert.equal(f.counts['broadway'], 2);
  assert.equal(filterReviewsByMarket(reviews, 'off-west-end').length, 3);
  assert.deepEqual(criticMarketFilters(reviewsIn('west-end', 9)).markets, []);
});
