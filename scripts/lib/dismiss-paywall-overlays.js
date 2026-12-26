'use strict';
/**
 * In-browser paywall-overlay dismissal for collect-review-texts.js's Playwright tier.
 *
 * Runs inside the page via `(${dismissPaywallOverlaysInDocument.toString()})(document)`,
 * so the function must stay self-contained (no closures, no requires).
 *
 * BRO-8349: the old inline version clicked EVERY element matching
 * `[class*="read-more"]`. On Squarespace blogs (Theatre and Tonic) that matches the
 * sidebar's `summary-read-more-link` anchors, which point at OTHER reviews, so the
 * click navigated the browser away from the review. The collector then saved the
 * text of whatever post was newest (Cloud 9's URL came back titled "Ceilidh: A New
 * Musical ... Review"), validateShowMentioned rejected it as url_content_mismatch,
 * and the first pass ended with no text for Cloud 9, The Bridge and others.
 *
 * Rule now: an expand control is clicked only when the click cannot leave the page,
 * i.e. it is not inside a link, or the link points at this same page (hash/JS links).
 */
function dismissPaywallOverlaysInDocument(document) {
  const overlaySelectors = [
    // NYT
    '[data-testid="paywall"]', '[data-testid="inline-message"]',
    '#gateway-content', '.css-mcm29f', '[class*="paywall"]',
    // Condé Nast (Vulture, New Yorker, NY Mag)
    '[class*="PaywallBarrier"]', '[class*="paywall-bar"]',
    '[data-testid="PaywallBarrier"]', '.paywall-bar',
    '[class*="PaywallModal"]', '.paywall-modal',
    '[class*="consumer-marketing-unit"]',
    '[class*="RecircList"]', '.recirc-list-wrapper',
    // WSJ
    '.wsj-snippet-login', '#cx-snippet-overlay', '[class*="snippet"]',
    // WaPo
    '[data-qa="subscribe-promo"]', '.paywall-overlay',
    // Generic
    '[id*="paywall"]', '[class*="subscription-wall"]',
    '[class*="meter-"]', '.overlay-gate', '#piano-modal',
    '[class*="PianoBarrier"]',
  ];
  for (const sel of overlaySelectors) {
    document.querySelectorAll(sel).forEach((el) => el.remove());
  }

  // Unhide article content that may be CSS-hidden behind a paywall.
  const hiddenContentSelectors = [
    'article p[style*="display: none"]',
    'article p[style*="visibility: hidden"]',
    '[class*="article-body"] [hidden]',
    '[class*="ArticleBody"] [hidden]',
    '[data-testid="article-body"] [hidden]',
  ];
  for (const sel of hiddenContentSelectors) {
    document.querySelectorAll(sel).forEach((el) => {
      el.style.display = '';
      el.style.visibility = '';
      el.removeAttribute('hidden');
    });
  }

  if (document.body) document.body.style.overflow = '';
  if (document.documentElement) document.documentElement.style.overflow = '';

  // Expand "continue reading" / "read more" sections, but never follow a link.
  // Same rule as scripts/lib/same-page-url.js pageKey (kept in step by the test).
  const IGNORED_PARAM = /^(utm_.*|fbclid|gclid|mc_cid|mc_eid|ref|amp|page|output)$/i;
  const pageKey = (u, base) => {
    const p = new URL(u, base);
    const q = Array.from(p.searchParams.entries()).filter((kv) => !IGNORED_PARAM.test(kv[0]))
      .map((kv) => `${kv[0]}=${kv[1]}`).sort().join('&');
    return `${p.origin.toLowerCase()}${p.pathname.replace(/\/+$/, '')}${q ? `?${q}` : ''}`;
  };
  const here = (() => {
    try { return pageKey(document.location.href); } catch (e) { return null; }
  })();
  const leavesPage = (el) => {
    const link = el.closest ? el.closest('a[href], area[href]') : null;
    if (!link) {
      // A submit button inside a form also navigates.
      const form = el.closest ? el.closest('form') : null;
      const tag = (el.tagName || '').toLowerCase();
      const type = (el.getAttribute && (el.getAttribute('type') || '')).toLowerCase();
      if (form && ((tag === 'input' && (type === 'submit' || type === 'image'))
        || (tag === 'button' && (type === '' || type === 'submit')))) return true;
      return false;
    }
    const raw = (link.getAttribute('href') || '').trim();
    if (raw === '' || raw.startsWith('#') || /^javascript:/i.test(raw)) return false;
    if (!here) return true;
    try {
      return pageKey(raw, document.location.href) !== here;
    } catch (e) { return true; }
  };
  const expandButtons = document.querySelectorAll(
    '[class*="continue-reading"], [class*="read-more"], [class*="expand"], [data-testid="continue-reading"]'
  );
  let clicked = 0;
  let skipped = 0;
  expandButtons.forEach((btn) => {
    if (leavesPage(btn)) { skipped++; return; }
    // EVALUATE-CLICK-EXEMPT: best-effort in-page expand on third-party sites, not an e2e assertion
    try { btn.click(); clicked++; } catch (e) { /* ignore */ }
  });
  return { clicked, skipped };
}

module.exports = { dismissPaywallOverlaysInDocument };
