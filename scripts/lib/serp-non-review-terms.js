'use strict';

/**
 * serp-non-review-terms.js (BRO-9879): does a Google result's title or URL say
 * it is an interview, a box office report, a cast announcement and so on?
 *
 * Was an inline substring list in url-discovery.js. "box office" also matched
 * the suffix Google puts on every London Box Office page ("Review: GREASE at
 * the Dominion Theatre - London Box Office"), so per-outlet discovery threw
 * away every review that outlet wrote. "gross-" ate Linda Gross Theater slugs
 * and "interview" ate reviews of the play Interview. Names that merely contain
 * a term are removed first; what is left decides.
 *
 * PURE. Tested by serp-non-review-terms.test.mjs.
 */

const NON_REVIEW_TERMS = ['interview', 'box-office', 'box office', 'grosses', 'gross-', 'begins-previews',
  'begins-performances', 'begins performances',
  'first-look', 'first look', 'cast-announced', 'cast announced', 'full-cast', 'meet-the-cast',
  'photos:', 'photo-gallery', 'tickets-on-sale', 'lottery', 'rush-policy', 'all-that-chat',
  'allthatchat', '/forum/', 'business-news',
  // Obituaries: high-signal stem ('obituar' covers obituary/obituaries), never
  // in a review slug or headline. Matters most for slugless outlets (FT
  // /content/{uuid}), where this TITLE check is what catches them. (Broader
  // tribute words like 'appreciation' collide with real review headlines.)
  'obituar'];

// Names and section labels that contain a term but say nothing about the page.
const INNOCENT_PHRASES = [
  // Google's site-name suffix only: "London box office: Wicked breaks records" is news.
  /[-|–—·]\s*london box office\s*$/g,
  /linda[\s-]+gross\b/g,
  /\buinterview\b/g,
  // Site sections and taglines: "Reviews & Interviews", /archive-news-reviews-interviews/
  /reviews?(?:\s*(?:,|&|and|\+)\s*|-(?:and-)?)interviews\b/g,
  // Gramilano's headline shape: "Review and photos: La Cage aux Folles"
  /\breview (?:and|&|\+) photos:/g,
];

/**
 * The term that marks this result as not a review, or null.
 * @param {{title?: string, url?: string, showTitle?: string}} args
 * @returns {string|null}
 */
function nonReviewTerm({ title = '', url = '', showTitle = '' } = {}) {
  const clean = (s) => INNOCENT_PHRASES.reduce((out, re) => out.replace(re, ' '), String(s || '').toLowerCase());
  let t = clean(title);
  let u = clean(url);
  // A show whose own name holds a term (Interview, The Lottery): forgive one
  // mention of the name, and only on a result that also calls itself a review.
  const words = String(showTitle || '').toLowerCase().match(/[a-z0-9]+/g) || [];
  if (NON_REVIEW_TERMS.some((x) => words.join(' ').includes(x)) && /\breviews?\b/.test(`${t} ${u}`)) {
    const own = new RegExp(`\\b${words.join('[^a-z0-9]+')}\\b`);
    t = t.replace(own, ' ');
    u = u.replace(own, ' ');
  }
  // 'gross-' is a grosses-page slug; in a headline it is "gross-out comedy".
  return NON_REVIEW_TERMS.find((x) => (x !== 'gross-' && t.includes(x)) || u.includes(x)) || null;
}

module.exports = { nonReviewTerm, NON_REVIEW_TERMS };
