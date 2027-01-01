// BRO-7140: exercise the shipped card, not a copy of its rating/byline logic.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const unregister = require('tsx/cjs/api').register();
const React = require('react');
const previousReact = globalThis.React;
globalThis.React = React;
after(() => {
  unregister();
  if (previousReact === undefined) delete globalThis.React;
  else globalThis.React = previousReact;
});
const { renderToStaticMarkup } = require('react-dom/server');
const { JSDOM } = require('jsdom');
const ReviewsList = require('../../src/components/ReviewsList.tsx').default;
const { formatOriginalRating } = require('../../scripts/lib/format-original-rating');

function render(patch = {}) {
  const review = {
    outletId: 'test-outlet', outlet: 'Test Outlet', outletBadge: null,
    criticName: 'Test Critic', url: null, publishDate: '2025-11-07',
    reviewScore: 80, originalRating: formatOriginalRating('4/5'),
    ...patch,
  };
  const dom = new JSDOM(renderToStaticMarkup(React.createElement(ReviewsList, { reviews: [review] })));
  const card = dom.window.document.querySelector('[data-testid="review-card"]');
  assert.ok(card);
  return { dom, card };
}

for (const raw of ['4/5', '3.5 out of 5', 'B+']) {
  test(`${raw}: desktop rating shares the date container and leaves the score badge alone`, () => {
    const rating = formatOriginalRating(raw);
    const { dom, card } = render({ originalRating: rating });
    try {
      const badge = card.querySelector('[role="meter"]');
      assert.equal(badge.textContent, '80');
      assert.ok(badge.classList.contains('w-11'));
      assert.ok(badge.classList.contains('sm:w-12'));
      // Score rail (2026-12-07): the badge heads the card's first column, with
      // only the phone date under it; nothing wraps the badge itself.
      assert.equal(badge.parentElement, card.firstElementChild);
      assert.equal(badge.parentElement.firstElementChild, badge);
      const label = card.querySelector('[data-testid="review-original-rating"]');
      assert.equal(label.textContent, `Rated ${rating}`);
      assert.equal(label.parentElement.textContent, `Rated ${rating} · Nov 7, 2025`);
      assert.ok(label.parentElement.classList.contains('hidden'));
      assert.ok(label.parentElement.classList.contains('sm:inline'));
      // Rating + date sit on the header line beside the outlet name.
      assert.ok(label.parentElement.parentElement.contains(card.querySelector('[data-testid="review-outlet"]')));
    } finally { dom.window.close(); }
  });
}

for (const content of [{ quote: 'A review quote.' }, { summary: 'A review summary.' }, { pullQuote: 'A pull quote.' }]) {
  test(`phone: critic name leads, rating then date end the ${Object.keys(content)[0]}`, () => {
    const { dom, card } = render(content);
    try {
      const lead = card.querySelector('[data-testid="review-lead-in"]');
      assert.ok(lead.classList.contains('sm:hidden'));
      assert.equal(lead.textContent, 'Test Critic: ');
      const after = card.querySelector('[data-testid="review-rating-after-quote"]');
      assert.ok(after && after.parentElement.classList.contains('sm:hidden'));
      // BRO-10389: the line sits under the quote, so nothing precedes its first item.
      assert.equal(after.textContent, '4/5 stars');
      assert.ok(after.querySelector('[aria-label="Rated 4/5 stars"]'));
      // BRO-8994: the rating follows the quote text, not the lead-in.
      const body = card.querySelector('[data-testid="review-body"]').textContent;
      assert.ok(body.indexOf('4/5 stars') > body.indexOf(lead.textContent) + lead.textContent.length + 3);
      const date = card.querySelector('[data-testid="review-date-mobile"]');
      assert.equal(date.textContent, ' · Nov \u201925');
      // Owner 2026-12-08: the date follows the rating at the end of the quote.
      assert.equal(date.previousElementSibling, after);
    } finally { dom.window.close(); }
  });
}

test('phone: a review with no quote still shows the critic and the rating', () => {
  const { dom, card } = render({});
  try {
    assert.equal(card.querySelector('[data-testid="review-lead-in"]'), null);
    const byline = card.querySelector('[data-testid="review-byline-mobile"]');
    assert.ok(byline.classList.contains('sm:hidden'));
    assert.equal(byline.textContent, '\u2014 Test Critic · 4/5 stars · Nov \u201925');
  } finally { dom.window.close(); }
});

test('tour stop rides with the published rating on phones and desktop', () => {
  const { dom, card } = render({ stopLabel: 'Chicago, IL', quote: 'A review quote.' });
  try {
    assert.equal(card.querySelector('[data-testid="review-lead-in"]').textContent, 'Test Critic (Chicago, IL): ');
    assert.equal(card.querySelector('[data-testid="review-rating-after-quote"]').textContent, '4/5 stars');
    assert.match(card.querySelector('[data-testid="review-quote"]').textContent, /Test Critic · Reviewed in Chicago, IL, 4\/5 stars/);
  } finally { dom.window.close(); }
  const bare = render({ stopLabel: 'Chicago, IL' });
  try {
    assert.equal(bare.card.querySelector('[data-testid="review-byline-mobile"]').textContent, '— Test Critic (Chicago, IL) · 4/5 stars · Nov \u201925');
  } finally { bare.dom.window.close(); }
});

test('a missing date still shows the rating in the header and on phones', () => {
  const { dom, card } = render({ publishDate: '' });
  try {
    const label = card.querySelector('[data-testid="review-original-rating"]');
    assert.equal(label.parentElement.textContent, 'Rated 4/5 stars');
    assert.equal(card.querySelector('[data-testid="review-date-mobile"]'), null);
    assert.equal(card.querySelector('[data-testid="review-byline-mobile"]').textContent, '— Test Critic · 4/5 stars');
    assert.doesNotMatch(card.textContent, /Invalid Date|undefined|null/);
  } finally { dom.window.close(); }
});

test('unrated reviews keep their dates without a rating or dangling separator', () => {
  const { dom, card } = render({ originalRating: undefined, quote: 'A review quote.' });
  try {
    assert.equal(card.querySelector('[data-testid="review-original-rating"]'), null);
    assert.equal(card.querySelector('[data-testid="review-original-rating-mobile"]'), null);
    assert.equal(card.querySelector('[data-testid="review-lead-in"]').textContent, 'Test Critic: ');
    assert.match(card.textContent, /Nov 7, 2025/);
    assert.equal(card.querySelector('[data-testid="review-date-mobile"]').getAttribute('title'), 'Nov 7, 2025');
    assert.doesNotMatch(card.textContent, /Rated|stars/);
    assert.equal(card.querySelector('[data-testid="review-rating-after-quote"]'), null);
    assert.equal(card.querySelector('[data-testid="review-date-mobile"]').textContent, 'Nov \u201925');
  } finally { dom.window.close(); }
});

test('web row mapper and mobile feed writer use the shared published-rating formatter', () => {
  // Call-site guards complement the rendered card tests and the formatter's
  // own behavior tests. The feed must omit absent ratings, not invent a score.
  const web = readFileSync(new URL('../../src/lib/show-review-items.ts', import.meta.url), 'utf8');
  const mobile = readFileSync(new URL('../../scripts/generate-mobile-show-details.js', import.meta.url), 'utf8');
  assert.match(web, /originalRating: formatOriginalRating\(r\.originalRating\) \?\? undefined/);
  assert.match(mobile, /require\('\.\/lib\/format-original-rating'\)/);
  assert.match(mobile, /const rating = formatOriginalRating\(r\.originalRating\);\s*if \(rating\) entry\.or = rating;/);
});

test('quote toggle is one persistent button whose state flips', () => {
  const { dom, card } = render({ quote: 'A review quote.' });
  try {
    // Server render: not measured yet, so no toggle and nothing claims to be expanded.
    assert.equal(card.querySelectorAll('[data-testid="review-quote-toggle"]').length, 0);
  } finally { dom.window.close(); }
  const src = readFileSync(new URL('../../src/components/ReviewsList.tsx', import.meta.url), 'utf8');
  assert.equal((src.match(/data-testid="review-quote-toggle"/g) || []).length, 1, 'a single toggle element');
  assert.match(src, /aria-expanded=\{expanded\}/);
});
