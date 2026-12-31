'use strict';
/**
 * page-rating-view.js (BRO-10182): a review page reduced to what can show THIS review's own printed rating.
 *
 * The star readers in score-extractors.js work outlet by outlet, so a rating at an outlet nobody wrote a reader for
 * was never noticed (Around the Town Chicago prints one on every review; 617 of 619 were stored without it). This
 * view lets one reader cover any outlet: rating markup (icons, filled bars, images, screen-reader labels) becomes
 * plain tokens at the place it stands, and whatever belongs to other articles (related lists, sidebars, comments) is
 * dropped first. That order matters: The Reviews Hub prints no star for Backstroke, but its "Related posts" list
 * shows three other shows at 80%.
 */
const cheerio = require('cheerio');
const { stripOtherStoryStars, stripRelatedReviewItems } = require('./score-extractors');

const RATING_HINT_RE = /star|rating|score|grade|diamond|fa-half/i;
// Class names that say whether the icon counts, kept beside a rating class ("icon-star-full is-empty").
const ICON_STATE_RE = /empty|half|full|fill|grey|gray|outline|open|active|inactive|checked|\boff\b|\bon\b|disabled/i;
const NOT_RATING_RE = /start|starring|startle|scoreboard|scorecard-nav|migrat|integrat|decorat|generat|upgrade|degrade|underscore/i;
// Containers holding other articles or readers' own ratings. "widget" alone is left out: themes wrap whole posts in it.
const OTHER_CONTENT_RE = /(?:^|[-_\s])(?:related|recommend(?:ed|ations?)?|also-like|more-(?:stories|posts|articles|reviews|from)|latest|popular|trending|most-read|sidebar|side-bar|comments?|respond|carousel|slider|site-footer|site-header|mega-menu|navigation|nav-links|post-navigation|newsletter|breadcrumbs?|jp-relatedposts|upprev|next-prev|user-rating|audience-rating|reader-rating)(?=$|[-_\s])/i;
const RELATED_HEADING_RE = /^\W*(?:related(?: (?:posts?|articles?|stories|reviews?|content|shows?))?|you (?:may|might) also (?:like|enjoy).{0,20}|more (?:reviews|stories|articles|from\b.{0,40})|latest (?:reviews|news|posts|stories|articles)|recent (?:reviews|posts|articles)|recommended(?: for you| reading)?|read (?:more|next)|other (?:reviews|articles).{0,30}|also (?:on|in)\b.{0,30}|keep reading|(?:leave a |post a |add a )?comments?|most (?:read|popular)|trending)\W*$/i;
const HEAD_CHARS = 2600;
const TAIL_CHARS = 2600;
const MAX_TOKENS = 40;

const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const words = (s) => squash(s).toLowerCase().replace(/[^\p{L}\p{N} ]/gu, ' ').split(/\s+/).filter((w) => w.length > 2);

/** The token an element's markup stands for, or '' when nothing about it looks like a rating. */
function ratingToken($, el) {
  const a = el.attribs || {};
  // Only the class names that read like a rating: a theme's long class list hides "category-three-diamond-rating".
  const names = String(a.class || '').split(/\s+/);
  const rated = names.filter((c) => RATING_HINT_RE.test(c) && !NOT_RATING_RE.test(c));
  const cls = rated.length ? names.filter((c) => rated.includes(c) || ICON_STATE_RE.test(c)).join(' ') : '';
  const src = String(a.src || a['data-src'] || a['data-lazy-src'] || '').split(/[?#]/)[0].split('/').pop();
  const label = a['aria-label'] || a.alt || a.title || '';
  const iconText = [cls, src, label, a.href && el.tagName === 'use' ? a.href : ''].filter((t) => RATING_HINT_RE.test(t) && !NOT_RATING_RE.test(t));
  if (!iconText.length) return '';
  const parts = [el.tagName];
  if (cls && iconText.includes(cls)) parts.push(`class=${squash(cls).slice(0, 70)}`);
  if (src && iconText.includes(src)) parts.push(`img=${src.slice(0, 60)}`);
  if (label && (iconText.includes(label) || /\d/.test(label)) && label.length < 90) parts.push(`label=${squash(label)}`);
  const width = /width\s*:\s*([\d.]+%)/.exec(a.style || '');
  if (width) parts.push(`filled=${width[1]}`);
  for (const k of ['data-rating', 'data-score', 'data-stars', 'data-value', 'content']) if (a[k] && a[k].length < 12) parts.push(`${k}=${a[k]}`);
  return `⟦${parts.join(' ')}⟧`;
}

const isStarIcon = (el) => /(?:^|\s)fa-star(?:\s|-|$)/.test((el.attribs || {}).class || '');

/** Ratings in the page's structured data, each with the thing it says it rates. */
function structuredRatings(html) {
  const out = [];
  const visit = (n, name) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach((x) => visit(x, name)); return; }
    const item = n.itemReviewed && !Array.isArray(n.itemReviewed) ? n.itemReviewed.name : (n.name || n.headline);
    const r = n.reviewRating;
    if (r && typeof r === 'object' && r.ratingValue != null) {
      out.push(`reviewRating ${r.ratingValue} (best ${r.bestRating ?? 'not stated'}) of "${squash(item || name || 'unnamed').slice(0, 100)}"`);
    }
    for (const [k, v] of Object.entries(n)) if (k !== 'reviewRating' && v && typeof v === 'object') visit(v, item || name);
  };
  for (const m of String(html).matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { visit(JSON.parse(m[1].replace(/[\u0000-\u001f]+/g, ' ')), ''); } catch { /* broken JSON-LD says nothing */ }
  }
  return [...new Set(out)].slice(0, 6);
}

/** Does this element hold the headline, or most of the page's prose? Then it is the review, whatever its class says. */
const holdsReview = ($, node, bodyLen) => $(node).find('h1').length > 0 || $(node).text().length > bodyLen * 0.5;

/**
 * @param {string} html   raw page
 * @param {string} title  the show's title (its headline is where the review starts)
 * @returns {{view: string, hasRatingMarkup: boolean}|null} null when the page has too little text to be a review
 */
function ratingView(html, title) {
  if (typeof html !== 'string' || html.length < 500) return null;
  const structured = structuredRatings(html);
  const $ = cheerio.load(stripRelatedReviewItems(stripOtherStoryStars(html)));
  const metaTitle = squash($('meta[property="og:title"]').attr('content') || $('title').first().text());
  const metaDesc = squash($('meta[property="og:description"]').attr('content') || $('meta[name="description"]').attr('content')).slice(0, 300);
  $('script,style,noscript,nav,footer,form,iframe,template,select').remove();
  const bodyLen = $('body').text().length;
  $('aside').each((_, n) => { if (!holdsReview($, n, bodyLen)) $(n).remove(); });
  $('[class],[id]').each((_, n) => {
    const names = `${$(n).attr('class') || ''} ${$(n).attr('id') || ''}`;
    if (/^(?:html|body|main|article)$/.test(n.tagName) || !OTHER_CONTENT_RE.test(names)) return;
    if (!holdsReview($, n, bodyLen)) $(n).remove();
  });
  // A card linking to another article: its heading is a link, it is short, and it does not name this show's headline.
  const want = words(title);
  $('h2 a[href],h3 a[href],h4 a[href],h5 a[href]').each((_, n) => {
    const heading = $(n).closest('h2,h3,h4,h5');
    const card = heading.closest('li,article,[class*=post],[class*=card],[class*=item],[class*=teaser]');
    if (!card.length || holdsReview($, card[0], bodyLen) || card.text().length > 900) return;
    const names = new Set(words($(n).text()));
    if (want.length && want.every((w) => names.has(w))) return;
    card.remove();
  });
  // Everything after a "Related posts" / "Latest reviews" heading in the last part of the page.
  $('h1,h2,h3,h4,h5,h6,strong,div,p,span').each((_, n) => {
    const t = squash($(n).clone().children().remove().end().text() || $(n).text());
    if (t.length > 60 || !RELATED_HEADING_RE.test(t)) return;
    const box = $(n).parent();
    if (box.length && !holdsReview($, box[0], bodyLen)) { $(n).nextAll().remove(); $(n).remove(); }
  });

  let tokens = 0;
  $('body *').each((_, n) => {
    if (tokens >= MAX_TOKENS) return;
    const tok = ratingToken($, n);
    if (!tok) return;
    // A wrapper around one icon ("rating-star-container" > img "Star") would double the count.
    const kids = $(n).children();
    // Two Font Awesome stars are two stars even when one sits inside the other (London Theatre Reviews leaves a tag
    // unclosed, which read 9 of 55 ratings one star short).
    if (kids.length === 1 && ratingToken($, kids[0]) && !/filled=|label=/.test(tok) && !(isStarIcon(n) && isStarIcon(kids[0]))) return;
    tokens++; $(n).before(` ${tok} `);
  });
  $('p,div,li,h1,h2,h3,h4,h5,br,tr').after('\n');
  const text = countRuns($('body').text().replace(/[^\S\n]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim());
  if (text.replace(/⟦[^⟧]*⟧/g, '').length < 400) return null;
  const h1 = squash($('h1').first().text()).replace(/⟦[^⟧]*⟧/g, '').trim().slice(0, 60);
  const at = h1.length > 5 ? text.indexOf(h1.slice(0, 30)) : -1;
  const from = at > 600 ? at - 600 : 0; // a rating can stand just above the headline
  const body = text.slice(from);
  const cut = body.length > HEAD_CHARS + TAIL_CHARS
    ? `${body.slice(0, HEAD_CHARS)}\n[... middle of the review ...]\n${middleRatings(body.slice(HEAD_CHARS, -TAIL_CHARS))}${body.slice(-TAIL_CHARS)}` : body;
  const view = [`PAGE TITLE: ${metaTitle}`, metaDesc && `PAGE DESCRIPTION: ${metaDesc}`,
    structured.length && `STRUCTURED DATA: ${structured.join('; ')}`, 'PAGE TEXT:', cut].filter(Boolean).join('\n');
  return { view, hasRatingMarkup: structured.length > 0 || tokens > 0 };
}

/**
 * Models miscount runs of stars ("★★★★☆" read as 4.5), so the count is written next to each run:
 * "★★★★☆ (4 filled, 1 empty)", and a row of identical icons becomes one token with its number.
 */
function countRuns(text) {
  return text
    .replace(/(⟦[^⟧]*⟧)(?:\s*\1)+/g, (m, tok) => `${tok}(×${m.split(tok).length - 1})`)
    .replace(/[★⭐🌟✭✮✯☆✩](?:[\s\uFE0F]*[★⭐🌟✭✮✯☆✩])*\s*(½|1\/2|\.5)?(?:[\s\uFE0F]*[☆✩])*/gu, (m, half) => {
      const empty = (m.match(/[☆✩]/gu) || []).length;
      const filled = (m.match(/[★⭐🌟✭✮✯]/gu) || []).length;
      return `${m} (${filled}${half ? '.5' : ''} filled${empty ? `, ${empty} empty` : ''}) `;
    })
    .replace(/(^|[^*\w])(\*(?: ?\*){1,4})(\s?(?:½|1\/2))?(?![*\w])/g, (m, pre, run, half) => `${pre}${run}${half || ''} (${run.replace(/ /g, '').length}${half ? '.5' : ''} asterisks) `);
}

/** Rating-looking lines from the part the view leaves out (a roundup's sections, a verdict before a long cast list). */
function middleRatings(text) {
  const re = /[★☆⭐🌟]|⟦|(?:^|\s)\*{1,5}(?:\s|$|½)|\bout of (?:4|5|10|four|five|ten)\b|\bstars?\b|\bgrade\b|\brating\b|\bverdict\b/iu;
  const hits = text.split('\n').filter((l) => re.test(l)).slice(0, 8).map((l) => {
    const i = l.search(re);
    return l.slice(Math.max(0, i - 120), i + 160);
  });
  return hits.length ? `${hits.join('\n')}\n[...]\n` : '';
}

const TEXT_RATING_RE = /[★⭐🌟]|(?:^|[^*\w])\*(?: ?\*){0,4}(?:\s?(?:½|1\/2))?(?=[\s(),.]|$)|(?<![\d/.])\d{1,2}(?:\.\d)?\s?(?:\/|out of)\s?(?:4|5|10|100|four|five|ten)\b(?![/.]\d)|\b(?:our |my )?(?:rating|grade|score)\s?[:=]|\b(?:one|two|three|four|five)(?: and a half)?[ -]stars?\b|\bNN+\b/iu;

/** The two ends of a stored review text, where a rating is printed. */
const textEnds = (text) => (text.length > HEAD_CHARS + TAIL_CHARS ? `${text.slice(0, HEAD_CHARS)}\n[... middle of the review ...]\n${text.slice(-TAIL_CHARS)}` : text);

/**
 * BRO-10412: 7,400 review pages turn our direct request away, but the text we already hold often carries the printed
 * rating ("The Lives of Others **** at The Adelphi Theatre"). Same question, asked of the stored text.
 * @returns {{view: string}|null} null when the text shows nothing that looks like a rating
 */
function storedTextView(text) {
  const t = String(text || '').replace(/[^\S\n]+/g, ' ').trim();
  if (t.length < 200) return null;
  const ends = textEnds(t);
  return TEXT_RATING_RE.test(ends) ? { view: `PAGE TEXT:\n${countRuns(ends)}` } : null;
}

module.exports = { storedTextView, ratingView, countRuns, structuredRatings };
