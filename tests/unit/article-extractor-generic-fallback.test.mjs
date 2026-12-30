/**
 * BRO-203: article-extractor had no true generic fallback. A domain with no
 * PATTERNS entry AND no <article>/<main> wrapper returned 0 chars, so a
 * genuinely-new outlet stayed uncollectable even after ingest-review-from-url.js
 * started auto-deriving a provisional outlet for unregistered domains
 * (commit 514ed6ccd52) — extraction, not the outlet, was the real blocker.
 *
 * Covers the two new last-resort passes in extractArticleText:
 *   1. extractByCommonClass — common CMS content-container class names
 *      (entry-content, post-content, article-body, …), balanced-div matched.
 *   2. extractByParagraphDensity — collect all <p> prose once nav/header/
 *      footer/form chrome is stripped, for templates with no recognized
 *      wrapper at all.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert';
import { extractArticleText } from '../../scripts/lib/article-extractor.js';

describe('article-extractor: BRO-203 generic fallback for unknown domains', () => {
  test('common-class fallback: unrecognized domain using div.entry-content (no <article>)', () => {
    const html =
      '<html><body>' +
      '<nav>Home | Reviews | About</nav>' +
      '<div class="entry-content">' +
      '<p>' + 'A brand-new outlet reviewing a Broadway show for the first time. '.repeat(20) + '</p>' +
      '</div>' +
      '<footer>Copyright 2026</footer>' +
      '</body></html>';
    const text = extractArticleText(html, 'brand-new-outlet.com');
    assert.ok(text, 'should extract text via common-class fallback');
    assert.ok(text.includes('brand-new outlet reviewing'));
    assert.ok(!text.includes('Home | Reviews'), 'nav chrome should not leak in');
  });

  test('common-class fallback: nested divs inside content class do not truncate the match', () => {
    const html =
      '<html><body>' +
      '<div class="post-content">' +
      '<div class="ad-slot"><div>ad chrome</div></div>' +
      '<p>' + 'Full review prose that continues after a nested ad container. '.repeat(20) + '</p>' +
      '</div>' +
      '</body></html>';
    const text = extractArticleText(html, 'another-new-outlet.com');
    assert.ok(text, 'should extract text');
    assert.ok(text.includes('Full review prose'), `nested div truncated the match: ${text?.slice(0, 100)}`);
  });

  test('paragraph-density fallback: no article/main/common-class wrapper at all', () => {
    const html =
      '<html><body>' +
      '<header><nav>Home | Reviews</nav></header>' +
      '<div class="theme-wrapper">' +
      '<div class="theme-inner">' +
      '<p>' + 'This scrappy new theatre blog has its own bespoke template with no standard class names. '.repeat(10) + '</p>' +
      '<p>' + 'It still deserves to have its reviews collected instead of silently dropped. '.repeat(10) + '</p>' +
      '</div>' +
      '</div>' +
      '<footer>Subscribe to our newsletter</footer>' +
      '</body></html>';
    const text = extractArticleText(html, 'scrappy-new-blog.com');
    assert.ok(text, 'should extract text via paragraph-density fallback');
    assert.ok(text.includes('scrappy new theatre blog'));
    assert.ok(text.includes('deserves to have its reviews'));
    assert.ok(!text.includes('Home | Reviews'), 'header/nav chrome should be stripped before paragraph collection');
    assert.ok(!text.includes('Subscribe to our newsletter'), 'footer chrome should be stripped before paragraph collection');
  });

  test('returns null when there is genuinely no plausible content (nav/footer only)', () => {
    const html =
      '<html><body>' +
      '<nav>Home | Reviews | About | Contact</nav>' +
      '<footer>Copyright 2026 Some Site</footer>' +
      '</body></html>';
    const text = extractArticleText(html, 'empty-shell.com');
    assert.strictEqual(text, null, 'should not fabricate content from chrome alone');
  });

  test('paywall-gated domains still return null on logout, unaffected by the new fallback', () => {
    // thestage.co.uk explicitly returns before reaching the loop/fallbacks —
    // regression guard so the new generic passes never rescue a dead session.
    const html =
      '<html><body>' +
      '<nav>Home | Reviews</nav>' +
      '<div class="paywall-notice">' +
      '<p>' + 'Subscribe now to read this review and hundreds more premium content. '.repeat(20) + '</p>' +
      '</div>' +
      '</body></html>';
    const text = extractArticleText(html, 'thestage.co.uk');
    assert.strictEqual(text, null, 'logged-out Stage HTML must still return null');
  });

  test('WSJ fall-through: failed __NEXT_DATA__ + no PATTERNS match must still return null, not the new fallback', () => {
    // Adversarial review (2026-08-14) caught this: unlike Stage/Times/LaVoce
    // (unconditional return), WSJ/Variety/LSA check-and-conditionally-return,
    // so a failed dedicated extraction used to fall all the way through into
    // the new common-class/paragraph-density passes — reopening the exact
    // "dead paywall session mistaken for a successful recovery" hole the
    // Stage/Times fix exists to prevent. A logged-out WSJ page with no
    // __NEXT_DATA__ article body and no article-body/article-content match
    // must return null, even though it has plausible-looking <p> prose in a
    // generic wrapper (the paywall teaser + navigation chrome).
    const html =
      '<html><body>' +
      '<div class="site-nav"><p>Sign in to continue reading premium WSJ content and support quality journalism today.</p></div>' +
      '<div class="unrecognized-wrapper">' +
      '<p>' + 'This is a subscriber-only teaser paragraph that should never be mistaken for the real review body. '.repeat(10) + '</p>' +
      '</div>' +
      '</body></html>';
    const text = extractArticleText(html, 'wsj.com');
    assert.strictEqual(text, null, 'WSJ with failed dedicated extraction must not fall through to the generic fallback');
  });

  test('a host with a PATTERNS entry that fails to match still returns null, not the new fallback', () => {
    // theatermania.com has 2 dedicated PATTERNS entries (news-content, then
    // legacy article-body). If a redesign breaks BOTH, the outlet is
    // "known but currently broken" — not "genuinely unknown" — and must
    // still surface as null so the stub-rate monitor (audit-outlet-stub-
    // rate.js) catches the redesign, rather than silently degrading to
    // noisier auto-extracted text.
    const html =
      '<html><body>' +
      '<div class="totally-new-wrapper-class">' +
      '<p>' + 'A redesigned TheaterMania page with a wrapper class neither PATTERNS entry recognizes. '.repeat(10) + '</p>' +
      '</div>' +
      '</body></html>';
    const text = extractArticleText(html, 'theatermania.com');
    assert.strictEqual(text, null, 'a known outlet with a broken dedicated pattern must not silently degrade to the generic fallback');
  });
});

// BRO-9899: Once A Week Theatre's tag footer sat inside <article> and was stored as review prose.
const WP_PROSE = '<p>' + 'The strategy is farce rather than satire, and the show ends up silly. '.repeat(8) + '</p>';
const wpPage = `<article><div class="entry-content">${WP_PROSE}
<p class="wp-block-paragraph">Until 25 January 2025</p><p class="wp-block-paragraph">Photos by Manuel Harlan</p></div><!-- .entry-content -->
<footer class="entry-meta"><span class="tag-links"><a rel="tag">Armando Iannucci</a><a rel="tag">Noel Coward Theatre</a></span></footer></article>`;

test('onceaweektheatre: stops at the booking/photo lines, no tag footer (BRO-9899)', () => {
  const text = extractArticleText(wpPage, 'onceaweektheatre.com');
  assert.match(text, /ends up silly\.$/);
});

test('generic <article> fallback drops a WordPress entry footer (BRO-9899)', () => {
  const text = extractArticleText(wpPage, 'some-wordpress-blog.example');
  assert.match(text, /farce rather than satire/);
  assert.doesNotMatch(text, /Armando Iannucci|Noel Coward Theatre/);
});

test('onceaweektheatre: stops at every booking and website line shape (BRO-9933)', () => {
  for (const line of ['Booking until March 2025', 'Until January 2026', 'Booking until 13 February 2025', 'www.example.com', 'Photo credit: A Person', '<a href="https://www.example.com">www.example.com</a>']) {
    const page = wpPage.replace('Until 25 January 2025', line);
    assert.match(extractArticleText(page, 'onceaweektheatre.com'), /ends up silly\.$/, line);
  }
  const prose = wpPage.replace('Until 25 January 2025', 'Until March 2025 it runs, and it should.');
  assert.match(extractArticleText(prose, 'onceaweektheatre.com'), /and it should\.$/);
  const captioned = wpPage.replace('<p class="wp-block', `<p class="wp-caption-text">Photo: A Person</p><p>Second half stays.</p><p class="wp-block`);
  assert.match(extractArticleText(captioned, 'onceaweektheatre.com'), /Second half stays\.$/);
});
