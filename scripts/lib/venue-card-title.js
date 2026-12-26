// venue-card-title: read a show's title from the listing card around a link,
// never from the link's URL (CLAUDE.md §3 "Never extract metadata from URLs").
//
// Why (BRO-9285): 12 London venue configs used titleFromSlug, which turned
// parktheatre.co.uk/events/dickens-of-a-christmas/ into a made-up title. The
// row went live as "Dickens' Christmas", the image search for that wrong title
// found a restaurant photo, the photo was rejected and the row was marked "no
// reliable art", so the newsletter showed a blank tile. The card on the same
// page says "A Dickens of a Christmas" in its heading.
//
// Pure DOM helper, no I/O (CLAUDE.md §15). Tests: tests/unit/venue-card-title.test.mjs.

const HEADING_SELECTOR = 'h1, h2, h3, h4, h5, [class*="title"], [class*="heading"] > *:first-child';
const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'tickets', 'event', 'events']);
const MAX_ANCESTOR_STEPS = 6;

function norm(text) {
  return String(text || '')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[\u2018\u2019']/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

function slugTokens(slug) {
  return norm(String(slug || '').replace(/-/g, ' ')).split(' ').filter(t => t.length >= 3 && !STOP.has(t) && !/^\d+$/.test(t));
}

/** Last path segment of an href, without query or fragment. */
function hrefSlug(href) {
  return String(href || '').split('#')[0].split('?')[0].split('/').filter(Boolean).pop() || '';
}

/**
 * Some venues set headings in capitals ("NINE NIGHT"). Capitals are styling,
 * and a shouted title is held for review downstream (title-display-case.js),
 * so title-case a heading that has no lowercase letters at all.
 */
function unshout(text) {
  if (/[a-z]/.test(text) || !/[A-Z].*[A-Z]/.test(text)) return text;
  const SMALL = new Set(['a', 'an', 'and', 'as', 'at', 'but', 'by', 'for', 'in', 'of', 'on', 'or', 'the', 'to']);
  return text.toLowerCase().split(' ').map((w, i) => {
    if (/^(ii|iii|iv|vi|vii|viii|ix|xi|xii)$/.test(w)) return w.toUpperCase();
    if (/^[^aeiouy]+$/.test(w) && /[a-z]/.test(w)) return w.toUpperCase(); // MJ, NT, RSC
    if (i > 0 && SMALL.has(w)) return w;
    return w.replace(/^([^a-z]*)([a-z])/, (m, pre, c) => pre + c.toUpperCase());
  }).join(' ');
}

/**
 * The heading text of the card that holds `link`, when it names the same show
 * the link points to (at least half the slug's words appear in it). Looks
 * inside the link first, then up through ancestors until a level holds more
 * than one distinct heading (that level is the listing, not the card).
 * @param {Element} link
 * @param {string} [titleSelector] venue-specific selector for a title element that is not a heading
 * @returns {string|null}
 */
function cardHeadingTitle(link, titleSelector) {
  if (!link) return null;
  const selector = titleSelector ? `${titleSelector}, ${HEADING_SELECTOR}` : HEADING_SELECTOR;
  const tokens = slugTokens(hrefSlug(link.getAttribute('href')));
  const coverage = (text) => {
    const words = new Set(norm(text).split(' '));
    return tokens.filter(t => words.has(t)).length;
  };
  const headingTexts = (root) => {
    const out = [];
    for (const el of root.querySelectorAll(selector)) {
      const t = String(el.textContent || '').replace(/\s+/g, ' ').trim();
      if (t && !out.includes(t)) out.push(t);
    }
    return out;
  };
  if (!tokens.length) return null;
  // The first level (the link, then each ancestor) that holds any heading
  // decides; we never climb past it.
  //  - One heading there: it is this card's, if it shares half the slug's words.
  //  - Several: either a card with a title and subtitle, or we have climbed
  //    into the listing because this card has no heading of its own. Only a
  //    heading holding EVERY slug word is accepted, so a headingless
  //    /events/hamlet-workshop/ link cannot borrow its neighbour's "Hamlet".
  const ownSlug = hrefSlug(link.getAttribute('href'));
  // A heading that another show's link in the same scope matches better is
  // that show's heading, not ours (the listing level of a headingless card).
  const claimedByAnother = (node, text, ownFrac) => {
    for (const a of node.querySelectorAll('a[href]')) {
      const slug = hrefSlug(a.getAttribute('href'));
      if (!slug || slug === ownSlug) continue;
      const theirs = slugTokens(slug);
      if (!theirs.length) continue;
      const words = new Set(norm(text).split(' '));
      if (theirs.filter(t => words.has(t)).length / theirs.length > ownFrac) return true;
    }
    return false;
  };
  let node = link;
  for (let step = 0; node && step <= MAX_ANCESTOR_STEPS; step++, node = node.parentElement) {
    const texts = headingTexts(node);
    if (texts.length === 0) continue;
    if (texts.length === 1) {
      const frac = coverage(texts[0]) / tokens.length;
      if (frac < 0.5 || claimedByAnother(node, texts[0], frac)) return null;
      return unshout(texts[0]);
    }
    const full = texts.filter(t => coverage(t) === tokens.length && !claimedByAnother(node, t, 1 - 1e-9));
    return full.length ? unshout(full[0]) : null;
  }
  return null;
}

module.exports = { cardHeadingTitle, hrefSlug, slugTokens, unshout };
