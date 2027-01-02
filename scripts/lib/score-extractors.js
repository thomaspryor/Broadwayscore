/**
 * Score Extractors - Extract original scores from review HTML/text
 *
 * Outlets with known score formats:
 * - TimeOut: Uses 3-5 stars (retired 1-2 stars), format "X out of 5 stars"
 * - EW (Entertainment Weekly): Letter grades A-F with +/- (e.g., "A", "B+", "C-")
 * - NYSR (New York Stage Review): Unicode stars ★★★☆☆
 * - NY Post: Sometimes letter grades or stars
 * - The Guardian: Star ratings /5
 * - Culture Sauce: Star ratings /5
 * - NY Daily News: Does NOT publish letter grades (extractGenericLetterGrade mapped here was causing false positives)
 *
 * Score normalization:
 * - All scores normalized to 0-100 scale
 * - Return both originalScore (human-readable) and normalizedScore (0-100)
 *
 * IMPORTANT: Avoid false positives from CSS/JS code!
 * Only match patterns that clearly indicate a review rating.
 */

// Bump this when extractors are added or improved.
// recollect-for-scores.js stamps this on _noScoreOnHtml so stale
// "no score found" flags are retried after extractor changes.
const { isGalleryCounterAt } = require('./gallery-counter');

const EXTRACTOR_VERSION = 9;  // v9 (BRO-5644): Daily Mail reads the rating block under this show's own heading

/**
 * Remove star glyphs that sit inside <style>…</style> blocks: icon CSS draws
 * them as `content:"★★★★★"`, never a review's rating. The rest of the CSS is
 * kept (the Guardian extractor resolves filled/empty stars via custom props).
 */
function stripStyleStarGlyphs(html) {
  if (typeof html !== 'string') return html || '';
  if (!/[★☆⭐🌟]/u.test(html)) return html;
  return html.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, block => block.replace(/[★☆⭐🌟]/gu, ''));
}

/**
 * Clean HTML of scripts, styles, and CSS to avoid false positives
 */
function cleanHtmlForScoring(html) {
  if (!html) return '';
  // Extract JSON-LD blocks before stripping scripts (they contain ratingValue)
  const jsonLdBlocks = [];
  const jsonLdRegex = /<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let jsonLdMatch;
  while ((jsonLdMatch = jsonLdRegex.exec(html)) !== null) {
    jsonLdBlocks.push(jsonLdMatch[1]);
  }
  const cleaned = html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/style\s*=\s*"[^"]*"/gi, '')
    .replace(/style\s*=\s*'[^']*'/gi, '')
    .replace(/calc\s*\([^)]*\)/gi, '')
    .replace(/padding[^;:]*[;:][^;]*/gi, '')
    .replace(/margin[^;:]*[;:][^;]*/gi, '');
  // Re-inject JSON-LD so extractors can find ratingValue, bestRating, etc.
  if (jsonLdBlocks.length > 0) {
    return cleaned + '\n' + jsonLdBlocks.join('\n');
  }
  return cleaned;
}

// ===================================================
// CANONICAL SCORE MAPS — single source of truth for scripts.
// Must stay aligned with src/config/scoring.ts (LETTER_GRADE_MAP, BUCKET_SCORE_MAP, THUMB_SCORE_MAP).
// ===================================================

// Letter grade → 0-100
const LETTER_GRADES = {
  'A+': 95, 'A': 90, 'A-': 85,
  'B+': 80, 'B': 76, 'B-': 72,
  'C+': 67, 'C': 62, 'C-': 57,
  'D+': 42, 'D': 35, 'D-': 30,
  'F': 20
};

// BRO-6779: grade/rating keywords in any case, so the letter-grade patterns can
// drop the /i flag and match the LETTER case-sensitively. With /i, the article
// "a" in "asked her for a grade" / "rating a ..." was read as grade A (Cardinal,
// Theatre's Leiter Side: served/stored A→90 on a 36 pan).
const GRADE_ONLY_KW_RE = '(?:[Gg][Rr][Aa][Dd][Ee])';
const GRADE_KW_RE = '(?:[Gg][Rr][Aa][Dd][Ee]|[Rr][Aa][Tt][Ii][Nn][Gg])';
// Letter BEFORE the keyword ("B+ grade"): a bare capital "A" there is usually the
// sentence-initial article ("A grade of 56 ..."), so only A+/A- count in that order.
const LETTER_BEFORE_KW_RE = '(A[+\\-–—]|[B-F][+\\-–—]?)';

// Sentiment bucket → 0-100
const BUCKET_SCORES = {
  'Rave': 90, 'Positive': 82, 'Mixed': 65, 'Negative': 48, 'Pan': 30
};

// Aggregator thumb → 0-100
const THUMB_SCORES = {
  'Up': 80, 'Meh': 60, 'Flat': 60, 'Down': 35
};

// Spelled-out star ratings. "Rating: Four out of five stars" is the Daily
// Mail's verdict line (BRO-6900): read its numerator first, and keep the bare
// "five stars" pattern off its denominator, which read every such review as 5/5.
// BRO-7080: the hyphenated "Four-out-of-five stars" and the digit "4 out of
// five stars" slipped past both patterns and the bare one read the denominator
// as 5/5, so the out/of/five joints also accept a hyphen and the numerator a digit.
const WORD_STAR_NUM = { one: 1, two: 2, three: 3, four: 4, five: 5, 1: 1, 2: 2, 3: 3, 4: 4, 5: 5 };
const GAP = '(?:\\s|&nbsp;|&#160;|<[^>]*>)+';
const WGAP = '(?:\\s|-|&nbsp;|&#160;|<[^>]*>)+';
const OUT_OF_FIVE_WORD_STARS = new RegExp(`(?<![\\d.])\\b(one|two|three|four|five|[1-5])${WGAP}out${WGAP}of${WGAP}(?:five|5)${GAP}stars?\\s*(?:[!.,;:\\)<]|$)`, 'im');
const BARE_WORD_STARS = new RegExp(`(?<!out${WGAP}of${WGAP})\\b(one|two|three|four|five)\\s+stars?\\s*(?:[!.,;:\\)<]|$)`, 'im');

// BRO-6905: a news roundup relays OTHER critics' stars ("The Telegraph awarded
// the production four out of five stars", "The Independent's Tim Bano gave the
// adaption two out of five stars"). Those are not the article's own rating; PA
// syndications of the Game of Thrones: The Mad King roundup and Metro's Romeo
// and Juliet roundup were stored as 5/5 word-stars. A spelled-out star match is
// relayed when its own sentence, before the match, carries a giving verb with a
// non-first-person subject. "I'd give it four stars." stays the critic's own.
// Case-sensitive on purpose: lowercase "awards" is the verb ("he awards the
// play four stars"), capitalised "Awards" is the noun in "the upcoming Tony
// Awards, and it garners four out of five stars" (the critic's own rating).
const RELAYED_STAR_VERB = /\b(?:[Gg]ave|[Gg]ives|[Gg]iven|[Gg]iving|[Aa]warded|awards|[Aa]warding|[Hh]anded|hands|[Bb]estowed|[Rr]ated|rates|[Ss]cored)\b/;
const FIRST_PERSON_SUBJECT = /\b(?:I|I'd|I'm|I'll|I've|we|we'd|we're|we'll|this\s+reviewer|this\s+critic)\b/;
// BRO-7080: relay wordings the giving-verb list missed. "earned/received/got"
// only relay when the clause names another critic or outlet ("The Times
// critic said it earned four out of five stars"); with the show as subject
// ("it garners four out of five stars") they are the critic's own verdict.
// And an outlet label straight before the stars: "The Telegraph, with four out
// of five stars, ..." / "The Stage: four stars."
const RELAYED_PASSIVE_VERB = /\b(?:earned|earns|earning|received|receives|garnered|got|landed|picked\s+up)\b/i;
const OTHER_SOURCE_NAMED = /\b(?:critic|critics|reviewer|reviewers)\b|\b(?:The\s+(?:Times|Sunday\s+Times|Telegraph|Guardian|Observer|Stage|Independent|Evening\s+Standard|Financial\s+Times|Daily\s+Mail|Mail\s+on\s+Sunday|Daily\s+Express|Sun|Arts\s*Desk|New\s+York\s+Times)|Time\s+Out|WhatsOnStage|Variety|Metro|iNews|Broadway\s*World)\b/;
const OUTLET_LABEL_BEFORE = /(?:\bThe\s+(?:Times|Sunday\s+Times|Telegraph|Guardian|Observer|Stage|Independent|Evening\s+Standard|Financial\s+Times|Daily\s+Mail|Arts\s*Desk)|\bTime\s+Out|\bWhatsOnStage|\bVariety|\bMetro|\biNews)(?:'s\s+[A-Z][\w'-]+(?:\s+[A-Z][\w'-]+)?)?\s*(?::|,\s*with|\s+with|\s*\()\s*$/;
// Any capitalised "The <Name>" straight before "(four stars)" is a relayed
// label in a roundup ("The Daily Mirror (five stars): ..."); a critic's own
// verdict line is "Rating:"/"Verdict:", never a parenthesised outlet name.
const NAMED_PAREN_BEFORE = /\bThe(?:\s+[A-Z][\w'&.-]*){1,3}\s*\(\s*$/;
function isRelayedStarRating(source, matchIndex) {
  if (!source || !(matchIndex > 0)) return false;
  const before = source.slice(Math.max(0, matchIndex - 240), matchIndex);
  const sentenceStart = Math.max(before.lastIndexOf('. '), before.lastIndexOf('! '), before.lastIndexOf('? '), before.lastIndexOf('\n'), before.lastIndexOf('>'));
  const clause = sentenceStart >= 0 ? before.slice(sentenceStart + 1) : before;
  if (FIRST_PERSON_SUBJECT.test(clause)) return false;
  if (OUTLET_LABEL_BEFORE.test(clause) || NAMED_PAREN_BEFORE.test(clause)) return true;
  if (RELAYED_STAR_VERB.test(clause)) return true;
  return RELAYED_PASSIVE_VERB.test(clause) && OTHER_SOURCE_NAMED.test(clause);
}

// BRO-7210: "two stars" is also plain cast prose ("with two stars, British actors
// X and Y", "the two stars of the show"). A bare word-star match is not a rating
// when the word before it is a determiner/preposition/verb that makes "stars" a
// noun phrase, or when a nationality/"of the" noun follows ("two stars, British...").
const CAST_STARS_PRECEDER = /(?:^|[\s>])(?:with|the|these|those|both|between)\s*(?:<[^>]*>\s*)*$/i;
// BRO-4318: a performance noun + possessive is cast prose too ("the powerful work of its two
// stars.", Chester Bailey LSA stored 2/5 on a rave). A bare possessive is not: "every one of
// its five stars" is a verdict.
const CAST_STARS_POSSESSIVE = /\b(?:work|performances?|turns?|chemistry|presence|talents?|acting|pairing|charisma)\s+(?:of|from|by|between)\s+(?:its|their|his|her)\s*(?:<[^>]*>\s*)*$/i;
const CAST_STARS_FOLLOWER = /^\s*[,;:]?\s*(?:British|American|English|Irish|Scottish|Welsh|Australian|Canadian|Hollywood|of\s+(?:the|this|that)\b|who\b|whose\b)/i;
function isCastStarsProse(source, matchIndex, matched) {
  if (!source || !/^\s*(?:one|two|three|four|five)\b/i.test(matched) || /out/i.test(matched)) return false;
  const before = source.slice(Math.max(0, matchIndex - 40), matchIndex);
  if (CAST_STARS_PRECEDER.test(before) || CAST_STARS_POSSESSIVE.test(before)) return true;
  // Only a comma-ended match continues the same sentence; "Four stars. Broadway transfer
  // likely." ends in a full stop and its next sentence says nothing about this rating.
  if (!/,\s*$/.test(matched)) return false;
  const after = source.slice(matchIndex + matched.length, matchIndex + matched.length + 40);
  return CAST_STARS_FOLLOWER.test(after);
}

// First spelled-out star rating across `sources` that is not relayed from
// another critic. Pattern order is outer (out-of-five before bare), then
// source order, so callers keep their historical precedence. `anchored`
// limits matches to the verdict positions (first/last 15% of each source).
function findOwnWordStars(sources, { anchored = false } = {}) {
  for (const pat of [OUT_OF_FIVE_WORD_STARS, BARE_WORD_STARS]) {
    for (const source of sources) {
      if (!source) continue;
      const srcLen = source.length;
      for (const m of source.matchAll(new RegExp(pat.source, pat.flags + 'g'))) {
        if (anchored && !(m.index <= srcLen * 0.15 || m.index >= srcLen * 0.85)) continue;
        if (isRelayedStarRating(source, m.index)) continue;
        if (isCastStarsProse(source, m.index, m[0])) continue;
        const rating = WORD_STAR_NUM[m[1].toLowerCase()];
        if (rating) return rating;
      }
    }
  }
  return null;
}

/**
 * Blank out star ratings that belong to ANOTHER story on the page (BRO-9708).
 * Old Evening Standard and Daily Mail reviews no longer print their own stars,
 * so the raw-HTML fallbacks took the first ones they met:
 *   - a photo gallery of other shows, whose captions sit in an attribute's JSON
 *     ("caption":"★★★★, Apollo Theatre"): 91 of 98 such Standard files read 4/5;
 *   - a sidebar headline link ("... trade except two stars... as NBA champs"):
 *     every such Daily Mail page read 2/5.
 *   - a blog's "recent comments" tooltip: title="Aladdin - Playhouse ★★★★★ - Blog".
 * Only the glyphs / the word "stars" are dropped, and only inside gallery
 * captions, worded tooltips and link text, so every structural reader still sees its markup.
 */
const GALLERY_CAPTION_RE = /((?:&quot;|&#34;|")caption(?:&quot;|&#34;|")\s*:\s*(?:&quot;|&#34;|"))([\s\S]{0,2000}?)(?=(?<!\\)(?:&quot;|&#34;|"))/gi;
// The Standard's gallery widget: item titles carry stars too ("The Deep Blue Sea ★★★★").
const ISLAND_PROPS_RE = /\sdata-island-hydrate-props="[^"]*"/gi;
// An icon sheet (Letterboxd) labels its unused star icons "★", "★½", "★★★".
const ICON_SHEET_SVG_RE = /<svg\b[^>]*\sid="icon-[^>]*>[\s\S]{0,4000}?<\/svg>/gi;
// A review's own <h1> may link to itself, so headings are matched first and kept.
const H1_OR_LINK_RE = /<h1\b[^>]*>[\s\S]{0,4000}?<\/h1\s*>|<a\b[^>]*>(?:(?!<a\b)[\s\S]){0,4000}?<\/a\s*>/gi;
const TITLE_ATTR_RE = /\stitle=("[^"]*"|'[^']*')/gi;
const STAR_GLYPHS_RE = /[★☆⭐🌟]/gu;
// Text naming something: a bare "★★★★☆" or "4 stars" can be the review's own widget.
const namesAnotherStory = (t) => (t.match(/\p{L}/gu) || []).length > 12 && !/\brat(?:ed|ing)\b|\bout of (?:5|five)\b/i.test(t);
function stripOtherStoryStars(html) {
  if (typeof html !== 'string' || !/[★☆⭐🌟]|\bstars?\b/iu.test(html)) return html || '';
  const noGlyphs = (t) => t.replace(STAR_GLYPHS_RE, '');
  return html
    .replace(GALLERY_CAPTION_RE, (m, key, value) => key + noGlyphs(value))
    .replace(ISLAND_PROPS_RE, m => (/&quot;gallery&quot;\s*:\s*\[/i.test(m) ? noGlyphs(m) : m))
    .replace(ICON_SHEET_SVG_RE, noGlyphs)
    .replace(TITLE_ATTR_RE, m => (namesAnotherStory(m.slice(7)) ? noGlyphs(m) : m))
    .replace(H1_OR_LINK_RE, (block) => {
      if (/^<h1/i.test(block) || !namesAnotherStory(block.replace(/<[^>]*>/g, ' '))) return block;
      return block.replace(/>[^<]+/g, t => noGlyphs(t).replace(/\bstars?\b/gi, ''));
    });
}

/**
 * BRO-10066: the same gallery once its page is plain text. Evening Standard reviews of 2015-2019 end in a
 * "Latest theatre reviews" list, one item per OTHER show: "1/25 Company ★★★★★ 'Nothing short of a triumph' Read our
 * review". With no star of its own in the text, the first item was stored as this review's: White Teeth (3/5) got
 * 5/5, Hand to God (2/5) and Art (3/5) got 4/5. A star run, a quoted tagline and "Read our review" together are
 * always such an item; a review's own star is never followed by a quoted tagline and that link.
 */
// Tags between the parts are allowed, so page html is covered by the same rule.
const RELATED_REVIEW_ITEM_RE = /[★☆]{1,5}(?![★☆])(?:\s|<[^<>]{0,300}>)*(?:['‘’"“]|&[#\w]{2,6};)(?:<[^<>]{0,300}>|[^★☆<]){3,300}?(?:['’"”]|&[#\w]{2,6};)(?:\s|<[^<>]{0,300}>)*Read our review/gi;
// The older widget prints a venue in place of the tagline: "★★★, National Theatre Read our review of Dear Lupin".
// One of those could follow a review's own verdict line, so only a list of three or more is stripped.
const RELATED_REVIEW_VENUE_ITEM_RE = /[★☆]{1,5}(?![★☆])[^★☆\n]{0,90}?Read our review of/gi;
function stripRelatedReviewItems(text) {
  if (typeof text !== 'string' || !text.includes('★')) return text || '';
  const out = text.replace(RELATED_REVIEW_ITEM_RE, ' ');
  return (out.match(RELATED_REVIEW_VENUE_ITEM_RE) || []).length >= 3 ? out.replace(RELATED_REVIEW_VENUE_ITEM_RE, ' ') : out;
}

// Star rating to numeric (out of 5)
function starsToNumeric(filled, total = 5) {
  return Math.round((filled / total) * 100);
}

/**
 * Extract score from TimeOut review HTML
 * Format: "X out of 5 stars" or star icons
 */
function extractTimeOutScore(html, text) {
  // Try JSON-LD structured data first
  // Note: Reject ratings < 2 — TimeOut retired 1-2 star reviews, so "1/5" from JSON-LD
  // is typically scraped from a guide/info page, not an actual review.
  const jsonLdMatch = html.match(/"ratingValue"\s*:\s*"?(\d+(?:\.\d+)?)"?/i);
  if (jsonLdMatch) {
    const rating = parseFloat(jsonLdMatch[1]);
    if (rating >= 2 && rating <= 5) {
      return {
        originalScore: `${rating}/5`,
        normalizedScore: starsToNumeric(rating, 5),
        source: 'json-ld'
      };
    }
  }

  // TimeOut uses SVG stars: filled SVGs before _unfilledRating_ div, unfilled inside it
  const ratingStarsIdx = html.indexOf('_ratingStars_');
  if (ratingStarsIdx > -1) {
    const unfilledIdx = html.indexOf('_unfilledRating_', ratingStarsIdx);
    if (unfilledIdx > -1) {
      const filledSection = html.slice(ratingStarsIdx, unfilledIdx);
      const filledCount = (filledSection.match(/<svg /g) || []).length;
      if (filledCount >= 1 && filledCount <= 5) {
        return {
          originalScore: `${filledCount}/5`,
          normalizedScore: starsToNumeric(filledCount, 5),
          source: 'timeout-svg-stars'
        };
      }
    }
    // A 5/5 block has no _unfilledRating_ div: five SVGs then an sr-only
    // "5 out of 5 stars" label. Trust the label only when nothing but the N star
    // SVGs sits between the block's opening tag and it, so a label from another
    // widget can't stand in (BRO-4490).
    const block = html.slice(ratingStarsIdx, ratingStarsIdx + 6000);
    const label = block.match(/<span class="sr-only">(\d) out of 5 stars<\/span>/);
    const openEnd = block.indexOf('>');
    if (label && openEnd > -1 && openEnd < label.index) {
      const n = parseInt(label[1], 10);
      const between = block.slice(openEnd + 1, label.index);
      const svgs = (between.match(/<svg /g) || []).length;
      const onlySvgs = between.replace(/<svg [\s\S]*?<\/svg>/g, '').trim() === '';
      if (n >= 1 && n <= 5 && svgs === n && onlySvgs) {
        return {
          originalScore: `${n}/5`,
          normalizedScore: starsToNumeric(n, 5),
          source: 'timeout-svg-stars'
        };
      }
    }
  }

  // Try "X out of 5 stars" pattern
  const outOfMatch = html.match(/(?<!\d|\d\.)(\d+(?:\.\d+)?)\s*out of\s*5\s*stars?/i) ||
                     text.match(/(?<!\d|\d\.)(\d+(?:\.\d+)?)\s*out of\s*5\s*stars?/i);
  if (outOfMatch) {
    const rating = parseFloat(outOfMatch[1]);
    return {
      originalScore: `${rating}/5`,
      normalizedScore: starsToNumeric(rating, 5),
      source: 'text-pattern'
    };
  }

  return null;
}

/**
 * Extract score from BroadwayWorld review
 * Format: Star image filename (e.g., "5stars.png", "4stars.png")
 * BWW uses cloudimages2.broadwayworld.com/Nstars.png images
 */
function extractBWWScore(html, text) {
  if (!html) return null;
  // Match star image: "5stars.png", "4stars.png", etc.
  // The image src contains "Nstars.png" where N is 1-5
  // Also check data-src/data-lazy-src for lazy-loaded images
  const match = html.match(/(?:(?:data-(?:lazy-)?)?src(?:set)?)=["'][^"']*?(\d)stars?\.png/i);
  if (match) {
    const stars = parseInt(match[1]);
    if (stars >= 1 && stars <= 5) {
      return {
        originalScore: `${stars}/5`,
        normalizedScore: starsToNumeric(stars, 5),
        source: 'bww-star-image',
      };
    }
  }
  // Also check for half-star images (e.g., "4halfstars.png" or "4.5stars.png")
  const halfMatch = html.match(/(?:(?:data-(?:lazy-)?)?src(?:set)?)=["'][^"']*?(\d)(?:half|\.5)stars?\.png/i);
  if (halfMatch) {
    const stars = parseInt(halfMatch[1]) + 0.5;
    if (stars >= 0.5 && stars <= 5) {
      return {
        originalScore: `${stars}/5`,
        normalizedScore: starsToNumeric(stars, 5),
        source: 'bww-star-image',
      };
    }
  }
  return null;
}

/**
 * Extract score from London Box Office review
 * Format: CSS class "bstarsN" where N is the star count (1-5)
 * Pattern: <span class="bstars"><span class="bstars4"></span></span>
 */
function extractLBOScore(html, text) {
  if (!html) return null;
  // The FIRST bstarsN element is the review's rating (second may be a different review)
  const match = html.match(/class="bstars(\d)"/);
  if (match) {
    const stars = parseInt(match[1]);
    if (stars >= 1 && stars <= 5) {
      return {
        originalScore: `${stars}/5`,
        normalizedScore: starsToNumeric(stars, 5),
        source: 'lbo-css-stars',
      };
    }
  }
  return null;
}

/**
 * Extract score from All That Dazzles review
 * Format: Star emoji (⭐️ or ⭐) in meta content/description
 * Pattern: content="⭐️⭐️⭐️⭐️⭐️ Review text..."
 */
function extractAllThatDazzlesScore(html, text) {
  if (!html) return null;
  // Look for star emoji in meta content (og:description or description)
  const metaMatch = html.match(/content="([⭐️🌟★]{1,}[^"]{0,200})"/);
  if (metaMatch) {
    // Count star emoji — handle both ⭐️ (star + variation selector) and ⭐
    const starStr = metaMatch[1];
    const starCount = (starStr.match(/⭐️|⭐|🌟|★/g) || []).length;
    if (starCount >= 1 && starCount <= 5) {
      return {
        originalScore: `${starCount}/5`,
        normalizedScore: starsToNumeric(starCount, 5),
        source: 'atd-emoji-stars',
      };
    }
  }
  // Also check article text for star emoji at the start
  if (text) {
    const textMatch = text.match(/^[⭐️🌟★\s]{2,}/);
    if (textMatch) {
      const starCount = (textMatch[0].match(/⭐️|⭐|🌟|★/g) || []).length;
      if (starCount >= 1 && starCount <= 5) {
        return {
          originalScore: `${starCount}/5`,
          normalizedScore: starsToNumeric(starCount, 5),
          source: 'atd-emoji-stars',
        };
      }
    }
  }
  // Check body HTML for emoji star clusters (ATD puts them in <span> tags)
  // Visible page only: the related-posts data in its scripts carries other shows' stars, and a
  // one-star verdict (Opening Night 2024) was skipped for the first five-star one there (BRO-10032).
  const visible = html.replace(/<script\b[\s\S]*?<\/script>/gi, ' ');
  // First verdict in page order. A lone star counts only as the single one in an element of its own
  // (several are one verdict split over elements, which this cannot count), and never as a link.
  const lone = /(?<=<(?!a\b)[a-z][^>]*>\s*)(?:⭐️?|🌟|★)(?=\s*<)/g;
  const loneIsVerdict = (visible.match(lone) || []).length === 1;
  const bodyMatch = visible.match(loneIsVerdict ? new RegExp(`((?:⭐️?|🌟|★){2,5}|${lone.source})`) : /((?:⭐️?|🌟|★){2,5})/);
  if (bodyMatch) {
    const starCount = (bodyMatch[1].match(/⭐️|⭐|🌟|★/g) || []).length;
    if (starCount >= 1 && starCount <= 5) {
      return {
        originalScore: `${starCount}/5`,
        normalizedScore: starsToNumeric(starCount, 5),
        source: 'atd-emoji-stars',
      };
    }
  }
  return null;
}

/**
 * Extract score from Theatre Weekly review
 * Format: Image filename (e.g., "New-5star-350x71.png")
 * Title attribute: "Five Star Review from Theatre Weekly"
 */
function extractTheatreWeeklyScore(html, text) {
  if (!html) return null;
  // Image filename: New-Nstar-
  const match = html.match(/(?:(?:data-(?:lazy-)?)?src(?:set)?)=["'][^"']*?New-(\d)star/i);
  if (match) {
    const stars = parseInt(match[1]);
    if (stars >= 1 && stars <= 5) {
      return {
        originalScore: `${stars}/5 stars`,
        normalizedScore: starsToNumeric(stars, 5),
        source: 'theatre-weekly-star-image',
      };
    }
  }
  // Fallback: title attribute "Five Star Review", "Four Star Review", etc.
  const wordMap = { one: 1, two: 2, three: 3, four: 4, five: 5 };
  const titleMatch = html.match(/title=["'](\w+)\s+Star\s+Review/i);
  if (titleMatch) {
    const stars = wordMap[titleMatch[1].toLowerCase()];
    if (stars) {
      return {
        originalScore: `${stars}/5 stars`,
        normalizedScore: starsToNumeric(stars, 5),
        source: 'theatre-weekly-star-image',
      };
    }
  }
  return null;
}

/**
 * Extract score from Radio Times review
 * Format: Page JSON has "starRatingValue":"N" or "ratingValue":"N"
 * Also has SVG sprites with #star-fill / #star-empty
 */
function extractRadioTimesScore(html, text) {
  if (!html) return null;
  // Page JSON data: "starRatingValue":"5" or "ratingValue":"5"
  const jsonMatch = html.match(/"starRatingValue"\s*:\s*"?(\d(?:\.\d)?)"?/);
  if (jsonMatch) {
    const stars = parseFloat(jsonMatch[1]);
    if (stars >= 1 && stars <= 5) {
      return {
        originalScore: `${stars}/5 stars`,
        normalizedScore: starsToNumeric(stars, 5),
        source: 'radiotimes-page-json',
      };
    }
  }
  // Fallback: count SVG <use> star-fill references (not bare #star-fill,
  // which could match CSS rules or inline SVG <defs> if sprites are inlined)
  const fills = (html.match(/<use[^>]+#star-fill/g) || []).length;
  const halfs = (html.match(/<use[^>]+#star-half/g) || []).length;
  if (fills > 0 || halfs > 0) {
    const total = fills + halfs * 0.5;
    if (total >= 1 && total <= 5) {
      return {
        originalScore: `${total}/5 stars`,
        normalizedScore: starsToNumeric(total, 5),
        source: 'radiotimes-svg-stars',
      };
    }
  }
  return null;
}

/**
 * Extract score from Entertainment Weekly review
 * Format: Letter grades (A+, A, A-, B+, etc.)
 */
function extractEWScore(html, text) {
  // EW puts "Grade: B+" (or "Grade: B–" with em-dash) at the end of reviews.
  // New format (2019+): "Grade: B+" inline in article text or <strong>Grade: B+</strong>.
  // Old format (pre-2019): standalone <strong>B</strong> at end of last paragraph.
  // Search text first (more reliable), then HTML. Handle em/en-dash as minus.
  //
  // NOTE: Pattern class="grade" was REMOVED. Old EW pages have 18+ class="grade" spans
  // from sidebar recommendation widgets (other reviews), ALL outside the <article> element.
  // That pattern returned the first sidebar grade (e.g. A- book review) instead of the
  // actual theater review grade (e.g. B). Only article-scoped patterns are safe for old format.
  const patterns = [
    // \b word boundaries prevent false matches inside words like
    // "frustrating for" (frust-RATING → matches "rating", then "f" from "for" = F)
    // or "operating against" (ope-RATING → "rating", then "A" from "against" = A).
    // BRO-6779: letters are matched case-SENSITIVELY (keywords stay any-case) —
    // with /i the article "a" read as grade A ("asked her for a grade").
    new RegExp(`\\b${GRADE_KW_RE}\\b\\s*:?\\s*([A-F][+\\-–—]?)`),
    new RegExp(`\\b${GRADE_ONLY_KW_RE}\\s+([A-F][+\\-–—]?)\\b`),
    new RegExp(`\\b${LETTER_BEFORE_KW_RE}\\s*${GRADE_KW_RE}\\b`),
    /EW\s+[Gg][Rr][Aa][Dd][Ee]:?\s*([A-F][+\-–—]?)/
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern) || html.match(pattern);
    if (match) {
      const grade = match[1].toUpperCase().replace(/[–—]/g, '-');
      if (LETTER_GRADES[grade] !== undefined) {
        // Reject bare "D" and "D-" — overwhelmingly false positives from page templates.
        // Distribution: D=58, D+=2, D-=1. D+ kept (specific enough to be real).
        if (grade === 'D' || grade === 'D-') continue;
        return {
          originalScore: grade,
          normalizedScore: LETTER_GRADES[grade],
          source: 'letter-grade'
        };
      }
    }
  }

  // Old EW format (pre-2019): standalone letter grade in <strong> immediately before </p>.
  // e.g.: "...it packs a wallop. <strong>B</strong></p>"
  // Scoped to <article> element — all class="grade" sidebar spans are outside <article>.
  const articleMatch = html.match(/<article[^>]*>([\s\S]*?)<\/article>/i);
  if (articleMatch) {
    const articleHtml = articleMatch[1];
    const gradeBeforeClose = articleHtml.match(/<strong>\s*([A-F][+\-–—]?)\s*<\/strong>\s*<\/p>/i);
    if (gradeBeforeClose) {
      const grade = gradeBeforeClose[1].toUpperCase().replace(/[–—]/g, '-');
      if (LETTER_GRADES[grade] !== undefined && grade !== 'D' && grade !== 'D-') {
        return {
          originalScore: grade,
          normalizedScore: LETTER_GRADES[grade],
          source: 'letter-grade'
        };
      }
    }
  }

  return null;
}

/**
 * Extract score from NYSR (New York Stage Review)
 * Format: Unicode stars ★★★☆☆
 */
function extractNYSRScore(html, text) {
  // NYSR embeds stars at the start of the article intro: <p class="text-xl">★★★☆☆...
  // This is the most reliable target — it's THIS review's stars, not sidebar content.
  // html.match() first-occurrence is unreliable because multi-critic show pages embed
  // other critics' stars in og:description and sidebar links before the article body.
  // BRO-7080: read the run with findStarGroups so a half star counts 0.5 and
  // the denominator is 5. Counting glyphs made "★★★½☆" 3/3 = 100.
  const textXlMatch = html.match(/<p[^>]*class="[^"]*\btext-xl\b[^"]*"[^>]*>\s*([★☆][★☆½ ]{0,10})/);
  if (textXlMatch) {
    const g = findStarGroups(textXlMatch[1])[0];
    if (g && g.index === 0) {
      return {
        originalScore: `${g.filled}/${g.total} stars`,
        normalizedScore: starsToNumeric(g.filled, g.total),
        source: 'unicode-stars'
      };
    }
  }

  // Fallback: anchored star occurrence in TEXT ONLY.
  //
  // The primary text-xl extractor (above) is the reliable path. This fallback
  // handles layouts where the text-xl class isn't present but the stars still
  // appear at the start/end of the article text (critics' verdict convention).
  //
  // Do NOT match against html — NYSR multi-critic show pages embed other
  // critics' stars in <meta property="og:description">, sidebar cross-links,
  // and "more from this critic" blocks. The first star sequence in html is
  // often a different critic's rating (P1-2 from 2026-04-24 ship-check).
  //
  // Do NOT match stars mid-body — critics occasionally quote other reviewers'
  // ratings ("The Times gave it ★★★★, but I disagree…"). Anchor to the first
  // or last 15% of text, same convention as KNOWN_STAR_OUTLETS fallthrough.
  // BRO-7080: findStarGroups also reads spaced runs ("★ ★ ★ ★ ☆") and half
  // stars, with denominator 5; the old contiguous count stored "★★½" as 2/2.
  const groups = findStarGroups(text);
  if (groups.length > 0) {
    const len = text.length;
    const anchored = groups.find(g => g.index <= len * 0.15 || g.index >= len * 0.85);
    if (anchored) {
      return {
        originalScore: `${anchored.filled}/${anchored.total} stars`,
        normalizedScore: starsToNumeric(anchored.filled, anchored.total),
        source: 'unicode-stars'
      };
    }
  }

  // Alternative format: "3/5", "4 stars", "3 out of 5". Anchored to start/end
  // AND requires explicit rating context (stars/out-of) for the bare "X/5"
  // form — date headers like "Opens 3/5/2026 in New York" or "On 3/5 we saw
  // the show" otherwise FP at the start of a review template (ship-check
  // 2026-04-25 P1 finding). The "X stars" / "X out of 5" forms are
  // self-disambiguating and don't need the rating-context guard.
  // Order matters: bare "X/5 [keyword]" tried FIRST so its rating digit (3 in
  // "3/5 stars") wins; otherwise the trailing "5 stars" half would match the
  // standalone-stars pattern and return 100. The standalone "X stars" /
  // "X out of 5" patterns also use a negative lookbehind to skip digits
  // preceded by "/" — the second half of any X/Y fraction.
  const numericPatterns = [
    // Bare "X/5" — requires explicit rating keyword immediately after
    // (whitespace + stars/★/☆/rating). "3/5 stars", "3/5 ★", "3/5 rating"
    // accepted; "3/5/2026" and "On 3/5 we saw" rejected.
    /(\d)\s*\/\s*5(?=\s+(?:stars?\b|★|☆|rating\b))/gi,
    // Self-disambiguating word forms.
    /(?<![\d/])(\d)\s*stars?\b/gi,
    /(?<![\d/])(\d)\s*out\s*of\s*5\b/gi,
  ];
  const len = text.length;
  for (const re of numericPatterns) {
    const matches = [...text.matchAll(re)];
    for (const m of matches) {
      const pos = m.index;
      // Anchor to first/last 15% — verdict line convention
      if (!(pos <= len * 0.15 || pos >= len * 0.85)) continue;
      // For the bare X/5 form, double-check the trailing context is not a
      // continued date fragment (e.g. "3/5" followed by "/2026" survived the
      // lookahead because \b matches between 5 and /).
      const tail = text.substring(pos + m[0].length, Math.min(len, pos + m[0].length + 8));
      if (/^\s*\/\s*\d{2,4}/.test(tail)) continue; // "/YYYY" or "/MM" fragment
      const rating = parseInt(m[1]);
      if (rating >= 1 && rating <= 5) {
        return {
          originalScore: `${rating}/5 stars`,
          normalizedScore: starsToNumeric(rating, 5),
          source: 'numeric-stars'
        };
      }
    }
  }

  return null;
}

/**
 * Extract score from Guardian review
 * Format: Star ratings, rendered client-side-hydrated SSR as a row of 5 SVG
 * icon <div>s in the headline block — NOT as text, unicode stars, or JSON-LD.
 *
 * BRO-919: the star widget uses Emotion (CSS-in-JS) generated class names
 * (e.g. "dcr-1we7dfv") that rotate on every Guardian frontend deploy, so a
 * hardcoded class selector breaks the next time Guardian ships. Instead,
 * resolve which class is "filled" vs "empty" at read time via the CSS custom
 * property each one is bound to (--star-rating-background /
 * --star-rating-empty-background) — that binding is stable even though the
 * hash isn't. Verified live 2026-09-15 against both a 2026 and a 2024
 * Guardian review URL: same resolution logic, different (but internally
 * consistent) hashes, correct star count both times. A genuine non-review
 * Guardian article carries neither CSS rule at all, so this cannot false-
 * positive on regular news pages.
 *
 * Guardian star ratings are also available via the Content API
 * (guardianApi.starRating field): node scripts/recover-explicit-ratings.js
 * --outlet=guardian (requires GUARDIAN_API_KEY). Use humanReviewScore for
 * manual per-file corrections when both paths come up empty.
 *
 * Two guards added after adversarial review (Codex, 2026-09-15):
 *  - The class-hash-to-filled/empty resolution below reads the CSS rule,
 *    which lives in the page's bundled <head> stylesheet — far earlier in
 *    the document than the widget itself (measured ~148KB earlier on a real
 *    fetch) — so that lookup stays unscoped. But COUNTING how many elements
 *    use each class is scoped to a window starting at
 *    data-gu-name="headline" (measured: the widget's divs sit 700-2200
 *    chars after that marker), so an unrelated "related reviews" teaser
 *    card elsewhere on the same article page — which would reuse the SAME
 *    Emotion class hashes, since Guardian's CSS-in-JS hashes by style
 *    content, not by instance — can't be counted into this review's total.
 *    Falls back to the full document when the marker is absent rather than
 *    refusing outright, since fixture/API HTML may not include it.
 *  - total MUST equal exactly 5 (not merely <=5), matching the convention
 *    already used by the WhatsOnStage/Stage extractors below. Guardian's
 *    widget is always a fixed 5-icon row; requiring the exact count instead
 *    of an upper bound prevents a short count (e.g. one icon failing to
 *    match either class) from silently inflating the denominator.
 */
function extractGuardianScore(html, text) {
  if (html) {
    const cssPropPattern = (varName) =>
      new RegExp(`\\.(dcr-[a-z0-9]+)\\{[^}]*background-color\\s*:\\s*var\\(--${varName}\\b[^)]*\\)[^}]*\\}`);
    const filledClassMatch = html.match(cssPropPattern('star-rating-background'));
    const emptyClassMatch = html.match(cssPropPattern('star-rating-empty-background'));
    // BRO-6966: 5/5 pages do not render empty stars, so Emotion omits
    // their CSS rule entirely. Still require exactly five icons below.
    if (filledClassMatch && (!emptyClassMatch || filledClassMatch[1] !== emptyClassMatch[1])) {
      const headlineIdx = html.indexOf('data-gu-name="headline"');
      const scoped = headlineIdx > -1 ? html.slice(headlineIdx, headlineIdx + 6000) : html;
      const filledCount = (scoped.match(new RegExp(`class="${filledClassMatch[1]}"`, 'g')) || []).length;
      const emptyCount = emptyClassMatch
        ? (scoped.match(new RegExp(`class="${emptyClassMatch[1]}"`, 'g')) || []).length : 0;
      const total = filledCount + emptyCount;
      if (filledCount >= 1 && total === 5) {
        return {
          originalScore: `${filledCount}/${total} stars`,
          normalizedScore: starsToNumeric(filledCount, total),
          source: 'guardian-star-svg'
        };
      }
    }
  }

  // Try JSON-LD (not present in Guardian HTML — retained as safety net)
  const jsonLdMatch = html.match(/"ratingValue"\s*:\s*"?(\d+)"?/);
  if (jsonLdMatch) {
    const rating = parseInt(jsonLdMatch[1]);
    if (rating >= 1 && rating <= 5) {
      return {
        originalScore: `${rating}/5 stars`,
        normalizedScore: starsToNumeric(rating, 5),
        source: 'json-ld'
      };
    }
  }

  // Guardian uses SVG stars or star rating class.
  // Anchor to class= attribute to avoid matching UUIDs (ub-star-rating-1ae3...)
  // and URL slugs (all-stars-5). Strip <style> blocks first like NY Post fix.
  const htmlNoStyles = html.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '');
  const starClassMatch = htmlNoStyles.match(/class="[^"]*\brating-(\d)\b[^"]*"/i) ||
                         htmlNoStyles.match(/class="[^"]*\bstars-(\d)\b[^"]*"/i);
  if (starClassMatch) {
    const rating = parseInt(starClassMatch[1]);
    if (rating >= 1 && rating <= 5) {
      return {
        originalScore: `${rating}/5 stars`,
        normalizedScore: starsToNumeric(rating, 5),
        source: 'star-class'
      };
    }
  }

  return null;
}

/**
 * Extract score from NY Post review
 * Format: Sometimes letter grades, sometimes stars
 * NOTE: NY Post doesn't consistently publish explicit grades, so we need
 * to be careful to only extract grades with clear context to avoid false positives.
 */
function extractNYPostScore(html, text) {
  // NY Post uses CSS star widgets on newer articles (2019+).
  // rating__star--filled = full star, rating__star--half = half star, on a 4-star scale.
  // IMPORTANT (BRO-922 / Dog Day Afternoon postmortem): NY Post pages carry recirc/
  // "related stories" modules that reuse the exact same rating__stars markup with their
  // OWN star ratings for a different show. Scope strictly to the FIRST rating__stars
  // widget's own DOM boundary so a sidebar widget can never contribute stars to this
  // extraction — a global page-wide count previously double-counted them and inflated
  // scores (33% error rate). A prior fix (3ea7e7d5d32) added scoping via a nearby
  // </section> tag with a fixed-size fallback, but a same-day follow-up (fc2d78f12ab)
  // accidentally dropped it while fixing an unrelated bug. Re-added here anchored on
  // rating__stars (the star row itself, not the wider review-card wrapper) with the
  // actual structural close (`</div></div>` — closes rating__stars then rating) as the
  // boundary, verified against all 40 archived NY Post reviews in the corpus, rather
  // than a fixed character window that could truncate a widget mid-star or run long
  // enough to swallow a nearby recirc widget.
  // Also strip <style> blocks first: each star SVG embeds its own <style> block, and the
  // page stylesheet separately repeats `.rating__star--filled svg{fill:...}` as CSS
  // selector text, not markup — count only actual DOM elements with star classes.
  const htmlNoStyles = html.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '');
  const starsIdx = htmlNoStyles.indexOf('rating__stars');
  if (starsIdx > -1) {
    // Cap the search for the closing boundary — a widget with no close within a
    // generous 8000 chars is not the markup we expect; abstain rather than guess.
    const searchWindow = htmlNoStyles.substring(starsIdx, starsIdx + 8000);
    const closeMatch = searchWindow.match(/<\/div>\s*<\/div>/i);
    const widgetHtml = closeMatch
      ? searchWindow.substring(0, closeMatch.index)
      : null;
    if (widgetHtml !== null) {
      const filled = (widgetHtml.match(/<[a-z][^>]*\bclass="[^"]*\brating__star--filled\b[^"]*"/gi) || []).length;
      const half = (widgetHtml.match(/<[a-z][^>]*\bclass="[^"]*\brating__star--half\b[^"]*"/gi) || []).length;
      if (filled > 0) {
        const rating = filled + (half * 0.5);
        if (rating >= 0.5 && rating <= 4) {
          return {
            originalScore: `${rating}/4 stars`,
            normalizedScore: starsToNumeric(rating, 4),
            source: 'css-stars'
          };
        }
      }
    }
  }

  // Letter grade patterns: "Grade: A" or "rating: B+"
  const gradePatterns = [
    // BRO-6779: case-sensitive letters (see GRADE_KW_RE); \b keeps "frustRATING for" out.
    new RegExp(`\\b${GRADE_KW_RE}\\b\\s*:?\\s*([A-F][+-]?)(?![A-Za-z+])`),
    new RegExp(`\\b${GRADE_ONLY_KW_RE}\\s+([A-F][+-]?)(?![A-Za-z+])`),
    new RegExp(`\\b${LETTER_BEFORE_KW_RE}\\s+${GRADE_KW_RE}\\b`),
    /^([A-F][+-]?)\s*$/m
  ];

  for (const pattern of gradePatterns) {
    const match = text.match(pattern);
    if (match && LETTER_GRADES[match[1].toUpperCase()]) {
      return {
        originalScore: match[1].toUpperCase(),
        normalizedScore: LETTER_GRADES[match[1].toUpperCase()],
        source: 'letter-grade'
      };
    }
  }

  // Star rating in text: "4 stars" or "3 stars out of 5"
  const starMatch = text.match(/(?<![\d/]|\d\.)(\d)\s*stars?\b\s*(?:out\s*of\s*5)?/i);
  if (starMatch) {
    const rating = parseInt(starMatch[1]);
    if (rating >= 1 && rating <= 5) {
      return {
        originalScore: `${rating} stars`,
        normalizedScore: starsToNumeric(rating, 5),
        source: 'numeric-stars'
      };
    }
  }

  return null;
}

/**
 * Extract score from Culture Sauce review
 * Format: a five-glyph star run closing the review, before the production
 * block. The page nests the filled stars in two <strong> tags, so the text
 * often reads "★★★ ★★" or "★★ ☆ ☆☆" (BRO-4486: 128 of 217 files carry one and
 * this extractor read none). Older reviews use "4/5".
 */
const CULTURE_SAUCE_STAR_RUN = /[★☆](?:[  ]*[★☆]){4}/g;

function extractCultureSauceScore(html, text) {
  const runs = (text || '').match(CULTURE_SAUCE_STAR_RUN);
  if (runs) {
    const stars = runs[runs.length - 1].replace(/[  ]/g, '');
    const filled = (stars.match(/★/g) || []).length;
    return {
      originalScore: `${filled}/5 stars`,
      normalizedScore: starsToNumeric(filled, 5),
      source: 'unicode-stars'
    };
  }
  const match = text.match(/(\d(?:\.\d)?)\s*\/\s*5/);
  if (match) {
    const rating = parseFloat(match[1]);
    return {
      originalScore: `${rating}/5`,
      normalizedScore: starsToNumeric(rating, 5),
      source: 'numeric-stars'
    };
  }
  return null;
}

/**
 * Extract score from TheReviewsHub
 * Format: percentage rating in class="number rating" element (e.g., 90%)
 */
/**
 * Extract score from Afridiziak Theatre News
 * Format: star rating image filename (e.g., "4-0-star-rating.jpg")
 */
function extractAfridiziak(html, text) {
  const imgMatch = html.match(/(\d)-0-star-rating\.(?:jpg|png|webp)/i);
  if (imgMatch) {
    const rating = parseInt(imgMatch[1]);
    if (rating >= 1 && rating <= 5) {
      return {
        originalScore: `${rating}/5 stars`,
        normalizedScore: starsToNumeric(rating, 5),
        source: 'afridiziak-star-image'
      };
    }
  }
  return null;
}

// The Reviews Hub prints its own rating as a labelled percentage
// ("The Reviews Hub Star Rating 40 % 40%"). The markup form is the
// `number rating` element; the plain-text form is what survives a
// url-ingest fetch, where only fullText is stored and `html` is empty.
// Anchored on the outlet's own rating LABEL, so a bare percentage in
// prose cannot match. Both forms emit source 'reviewshub-percentage':
// it is the same outlet-published rating, and that value is already in
// OUTLET_VERIFIED_SOURCES here and in backfill-extractor-rescore.js — a
// new source name would have to be synced to both or the rebuild would
// silently discard the score (memory/feedback_verified_sources_gate).
// The outlet's own heading is "The Reviews Hub Star Rating:" — the colon
// survives text extraction on some pages, so tolerate it (and a dash) or the
// published rating is missed. Measured: without this, 14 of the 15 corpus
// bodies carrying the label match; with it, 15 of 15.
const REVIEWSHUB_TEXT_RATING_RE = /Reviews\s+Hub\s+Star\s+Rating\s*[:\-\u2013\u2014]?\s*(\d{1,3})\s*%/i;
const REVIEWSHUB_TEXT_RATING_RE_G = /Reviews\s+Hub\s+Star\s+Rating\s*[:\-\u2013\u2014]?\s*(\d{1,3})\s*%/gi;

// Abstain rather than guess when a body carries MORE THAN ONE distinct
// labelled rating — a roundup column, a "related reviews" sidebar, or a
// quoted rating for a different show. The outlet extractors are dispatched by
// outletId and never receive showTitle, so unlike extractUKStarRating there is
// no way to pick the right one; the established idiom in this file is to
// return null instead of taking the first match (see the COMBINED_ROUNDUP
// tests). Measured 2026-09-05 across 42,684 review files: ZERO bodies carry
// the label twice, so this guards a future shape rather than a live defect.
function reviewsHubTextRating(haystack) {
  if (!haystack) return null;
  const values = [...haystack.matchAll(REVIEWSHUB_TEXT_RATING_RE_G)].map((m) => m[1]);
  if (!values.length) return null;
  if (new Set(values).size > 1) return null;
  return haystack.match(REVIEWSHUB_TEXT_RATING_RE);
}

// The Reviews Hub verdict box comes in two shapes:
//   percent : <span class="number rating"><span class="value"> 60<span class="percent">%</span></span> ...
//   points  : <span class="number rating"><span class="value"> 9</span> <span class="best"><span class="value-title" title="10">
// The points form has no "%" at all. The old markup regex let a lazy
// [\s\S]*? run past it to the first "NN%" anywhere later on the page (a CSS
// width in a sidebar), so a 9/10 rave was stored as 20% (BRO newsletter
// review 2026-12-06, jack-and-the-beanstalk-off-west-end-2026 / Clare Doyle).
// Read the value span directly and scale by its own "best" denominator; the
// percent regex may only cross whitespace and tags, never text.
const RH_VALUE_RE = /class="[^"]*number\s+rating[^"]*"[^>]*>\s*<span[^>]*class="value"[^>]*>\s*(\d{1,3})\s*(<span[^>]*class="percent")?/i;
const RH_BEST_RE = /class="best"[^>]*>\s*<span[^>]*class="value-title"[^>]*title="(\d{1,3})"/i;

function reviewsHubMarkupRating(html) {
  if (!html) return null;
  const v = html.match(RH_VALUE_RE);
  if (v) {
    const value = parseInt(v[1]);
    if (v[2]) return value;
    // No percent sign: a points scale. Only trust an explicit denominator
    // found inside the same verdict box.
    const box = html.slice(v.index, v.index + 800);
    const b = box.match(RH_BEST_RE);
    const best = b ? parseInt(b[1]) : null;
    if (best && (best === 5 || best === 10) && value >= 1 && value <= best) {
      return Math.round((value / best) * 100);
    }
    if (best === 100) return value;
    return null; // a value with no readable scale: abstain, never scan further
  }
  const legacy = html.match(/class="[^"]*number\s+rating[^"]*"[^>]*>(?:\s|<[^>]*>)*(\d{2,3})\s*(?:<[^>]*>)*\s*%/i);
  return legacy ? parseInt(legacy[1]) : null;
}

function extractReviewsHubScore(html, text) {
  const markupPct = reviewsHubMarkupRating(html || '');
  const pctMatch = (markupPct != null ? [null, String(markupPct)] : null)
    // Text fallback: check `text` first, then `html`, because url-ingested
    // reviews carry the article body in whichever argument the caller had.
    || reviewsHubTextRating(text)
    || reviewsHubTextRating(html);
  if (pctMatch) {
    const pct = parseInt(pctMatch[1]);
    if (pct >= 10 && pct <= 100) {
      return {
        originalScore: `${pct}%`,
        normalizedScore: pct,
        source: 'reviewshub-percentage'
      };
    }
  }
  return null;
}

// BRO-3593: the slice of a WhatsOnStage page that holds the article's own
// rating widget: from #article-star-rating-container to the start of the
// review body (div.news-content), capped so a missing body marker cannot pull
// in the rest of the page. Returns '' when the container is absent.
function wosStarScope(html) {
  const start = html.search(/id=["']article-star-rating-container["']/);
  if (start < 0) return '';
  const rest = html.slice(start, start + 3000);
  const body = rest.search(/class=["'][^"']*news-content/);
  return body > 0 ? rest.slice(0, body) : rest;
}

/**
 * Extract star rating from UK outlets that use /5 star systems.
 * Checks JSON-LD ratingValue, CSS star classes, and text patterns.
 * Used by: WhatsOnStage, The Stage, Telegraph, Evening Standard,
 *          The Independent, The Times, Financial Times, Daily Mail, The Arts Desk,
 *          Musical Theatre Review, London Theatre, All That Dazzles, etc.
 */
// BRO-7221: only The Times prints one star group per show in a combined column; other
// UK outlets' extra groups are related-review chrome, so they keep the first-group rule.
const extractTimesColumnStarRating = (html, text, showTitle) => extractUKStarRating(html, text, showTitle, { multiShowColumn: true });

const extractMailStarRating = (html, text, showTitle) => extractUKStarRating(html, text, showTitle, { bundledPage: true });

const MAIL_PROMO_RE = /Your weekly entertainment guide[^\n]*?to your inbox/gi;
const UNICODE_STAR_GROUP_RE = /(?:[★☆]\s*){2,5}/g;
// BRO-8350: a roundup item can print a LONE glyph ("Show Venue ☆"). The 2+ regex
// above skips it, so the next item's ★★★★ looked like the only group and was
// taken as this show's rating (Sunday Times / Tortured Each Other: 4/5 for a 1/5).
// Counting singles keeps the abstain-when-several-groups rule from being fooled.
const ANY_STAR_GLYPH_GROUP_RE = /(?:[★☆]\s*){2,5}|(?<=[A-Za-z0-9][ \t])[★☆][ \t]*$/gm;

function countWord(hay, w) {
  const re = new RegExp(`(?<![a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'g');
  return (hay.match(re) || []).length;
}

/** True when the text prints 2+ star groups that disagree: a bundled page, one verdict per show. */
function hasConflictingStarGroups(text) {
  if (typeof text !== 'string') return false;
  const groups = (text.match(UNICODE_STAR_GROUP_RE) || []).map((g) => g.replace(/\s/g, ''));
  return new Set(groups.map((g) => `${(g.match(/★/g) || []).length}/${g.includes('☆') ? g.length : 5}`)).size >= 2;
}

function hasMultipleStarGroups(text) {
  return typeof text === 'string' && (text.match(ANY_STAR_GLYPH_GROUP_RE) || []).length >= 2;
}

// Mail on Sunday prints title, venue, and running time on their own lines above the stars.
const HEADING_LINES = 4;

/** The star group whose lead-in (text since the previous group) names showTitle; null unless exactly one. */
function pickUnicodeStarsForShow(text, showTitle, { headingOnly = false } = {}) {
  if (!showTitle || !hasMultipleStarGroups(text)) return null;
  // The Mail's newsletter advert sits between a show's heading and its stars (BRO-8973).
  text = text.replace(MAIL_PROMO_RE, ' ');
  const { normalizeShowLabel } = require('./known-show-titles');
  const wants = showTitleWants(showTitle);
  if (!wants.length) return null;
  const groups = [...text.matchAll(UNICODE_STAR_GROUP_RE)];
  // Scraped headers glue words ("The Front PageThe Broadhurst"): split at lower->Upper so whole-word matching still sees the title.
  const segOf = (m, i) => text.slice(i > 0 ? groups[i - 1].index + groups[i - 1][0].length : 0, m.index).replace(/([a-z])([A-Z])/g, '$1 $2');
  // 1) "Title (★★☆☆☆)" style: exactly one group whose immediate lead-in names the show.
  // A heading line OPENS with its show's name. "Boyband kidnap musical pops with energy" above "Fangirls (Lyric ...)
  // ★★★☆☆" gave Kidnap the stars of Fangirls, and "Michael Fentiman's direction" gave Michael another show's (BRO-8973).
  // An earlier line that ends like a sentence is the previous review's last words, unless it is a title ("Oliver!").
  const opensLine = (seg) => seg.split(/\n+/).map((l) => l.trim()).filter((l) => normalizeShowLabel(l)).slice(-HEADING_LINES)
    .some((raw, i, all) => {
      const l = normalizeShowLabel(raw);
      if (i < all.length - 1 && /[.!?]["'’”)]*$/.test(raw) && !wants.includes(l)) return false;
      return wants.some((w) => `${l} `.startsWith(`${w} `));
    });
  const named = groups.filter((m, i) => {
    if (headingOnly) return opensLine(segOf(m, i));
    const nb = normalizeShowLabel(segOf(m, i).replace(/\s+/g, ' ').trim().slice(-100));
    return wants.some((w) => countWord(nb, w) > 0);
  });
  if (named.length === 1) return [named[0][0], named[0][0]];
  if (named.length > 1 || headingOnly) return null;
  // 2) "review text ... ★★★★★ Venue, dates" style: the verdict ends its own section,
  //    so the section that mentions the show most (unique maximum) is this show's.
  const counts = groups.map((m, i) => {
    const nb = normalizeShowLabel(segOf(m, i));
    return Math.max(...wants.map((w) => countWord(nb, w)));
  });
  const best = Math.max(...counts);
  if (best < 2 || counts.filter((c) => c === best).length !== 1) return null;
  const g = groups[counts.indexOf(best)][0];
  return [g, g];
}

/**
 * BRO-10032: the star on a Times / Sunday Times page with at most one star group in its text. A paywalled column
 * prints its stars only in the page description, which quotes the FIRST show's review ("BeginnersUnicorn, London
 * SE1 ★★★★★The Unicorn ..."); reading it for a show reviewed further down gave Ruthless! Beginners' 5/5. When the
 * headline lists several shows ("A; B; C"), a star counts only if its own words name this show.
 * @returns {string[]|null|false} the star match; null when there is no star; false when it is another show's
 */
function columnStar(html, text, showTitle) {
  const anyStar = text.match(/((?:[★☆]\s*){2,5})/) || html.match(/((?:[★☆]\s*){2,5})/);
  if (!anyStar || !showTitle) return anyStar;
  const { decodeHtmlEntities } = require('./text-cleaning');
  const headline = decodeHtmlEntities((html.match(/<title[^>]*>([^<]*)/i) || [])[1] || '');
  if (!/;\s*\S/.test(headline)) return anyStar;
  const { normalizeShowLabel } = require('./known-show-titles');
  const wants = showTitleWants(showTitle);
  // Descriptions glue words ("THEATREUncle VanyaHarold", "1984Playhouse"): look at them glued and split.
  const names = (str) => [str, str.replace(/([a-z0-9!?.])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')]
    .some((v) => wants.some((w) => countWord(normalizeShowLabel(v), w) > 0));
  const inText = text.match(/((?:[★☆]\s*){2,5})/);
  // The headline names every show, so it does not count.
  if (inText) return names(text.split(headline.trim()).join(' ')) ? inText : false;
  const meta = (html.match(/<meta\s[^>]*>/gi) || []).find((t) => /\bname=["']description["']/i.test(t)) || '';
  const desc = decodeHtmlEntities((meta.match(/\bcontent="([^"]*)"/i) || meta.match(/\bcontent='([^']*)'/i) || [])[1] || '');
  const groups = [...desc.matchAll(/(?:[★☆]\s*){1,5}/g)];
  const named = groups.filter((m, i) => names(desc.slice(i > 0 ? groups[i - 1].index + groups[i - 1][0].length : 0, m.index).slice(-100)));
  return named.length === 1 ? [named[0][0], named[0][0]] : false;
}

/** Normalized forms of showTitle to look for in a heading: the full title and its pre-subtitle head. */
function showTitleWants(showTitle) {
  const { normalizeShowLabel } = require('./known-show-titles');
  // "Beaches, A New Musical" is named "Beaches" in prose: try the pre-subtitle head too.
  const head = String(showTitle).split(/[,:–—-]\s/)[0];
  return [...new Set([showTitle, head.trim().split(/\s+/).length >= 2 || head.trim().length >= 6 ? head : null].filter(Boolean).map(normalizeShowLabel).filter(Boolean))];
}

const DM_RATING_BLOCK_RE = /mol-ratings[^"]*"[^>]*>([\s\S]*?)<\/p>/gi;
const DM_HEADING_EL_RE = /<(p|h[1-6])\b([^>]*)>([\s\S]*?)<\/\1>/gi;
const DM_BYLINE_RE = /^(verdict|by|rating|reviewed by)\b/i;
const DM_VENUE_LINE_RE = /\b\d+\s*hrs?\b|\b\d+\s*mins\b|\buntil\b/i;
// Words a production title adds to the show's name: "The Hunger Games On Stage"
// is headed "The Hunger Games (Troubadour ...)".
const DM_TITLE_FORMAT_SUFFIX = new Set(['on stage', 'the musical', 'musical', 'the play', 'live', 'in concert', 'live on stage']);

/**
 * BRO-5644: Daily Mail bundles several reviews in one article. Each opens with
 * a short title line ("Backstairs Billy (Duke Of York's Theatre, London)"),
 * optional "By ..." / "Verdict: ..." lines, and its own <p class="mol-ratings">
 * block (a rating_showbiz_N.gif image, or five rating-star spans). Mail on
 * Sunday puts a venue/run-time line between the title and the block.
 * Returns each block's stars (null when unreadable), its title line, and the
 * whole heading run above it. Image captions are never heading lines.
 */
function dailyMailRatingSections(html) {
  const sections = [];
  let prevEnd = 0;
  for (const m of html.matchAll(DM_RATING_BLOCK_RE)) {
    const inner = m[1];
    const gif = inner.match(/rating_showbiz_(\d)\.gif/);
    let stars = null;
    if (gif) stars = Number(gif[1]);
    else {
      const selected = (inner.match(/rating-star selected/g) || []).length;
      const total = (inner.match(/rating-star[\s"]/g) || []).length;
      if (selected > 0 && total === 5) stars = selected;
    }
    const start = html.lastIndexOf('<', m.index);
    const before = html.slice(Math.max(prevEnd, start - 6000), start);
    const els = [...before.matchAll(DM_HEADING_EL_RE)]
      .filter((e) => !/caption/i.test(e[2]))
      .map((e) => ({
        text: e[3].replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/\s+/g, ' ').trim(),
        bold: /^h/i.test(e[1]) || /mol-style-bold|<strong|<b>/i.test(e[2] + e[3]),
      }))
      .filter((e) => e.text);
    const short = (e) => e && e.text.length <= 200;
    // Walk back over "By ..." / "Verdict: ..." lines to the title line. A venue
    // line ("Olivier Theatre, London 1hr 55mins, until July 24") takes the bold
    // line above it as the title; never a plain prose line (the previous
    // review's tail, "Elektra is at the Duke of York's until March 29").
    let i = els.length - 1;
    const run = [];
    while (short(els[i]) && DM_BYLINE_RE.test(els[i].text) && run.length < 3) run.unshift(els[i--].text);
    let title = '';
    if (short(els[i])) {
      title = els[i].text;
      run.unshift(title);
      const up = els[i - 1];
      if (DM_VENUE_LINE_RE.test(title) && short(up) && up.bold && !DM_BYLINE_RE.test(up.text) && !DM_VENUE_LINE_RE.test(up.text)) {
        title = up.text;
        run.unshift(title);
      }
    }
    sections.push({ stars: stars >= 1 && stars <= 5 ? stars : null, gif: !!gif, title, heading: run.join(' ') });
    prevEnd = m.index + m[0].length;
  }
  return sections;
}

/**
 * The Daily Mail rating whose section title line names showTitle.
 * undefined = no showTitle or no readable rating block (caller keeps the page-level rules);
 * null = blocks exist but none (or several disagreeing) name the show, so any star would be a guess;
 * otherwise { stars, source }.
 */
function pickDailyMailRatingForShow(html, showTitle) {
  if (!showTitle) return undefined;
  const sections = dailyMailRatingSections(html).filter((s) => s.stars);
  // No heading above any block: not the bundled-column layout, keep the page-level rules.
  if (!sections.length || sections.every((s) => !s.heading)) return undefined;
  const { normalizeShowLabel } = require('./known-show-titles');
  const norm = (s) => normalizeShowLabel(String(s).replace(/([a-z])([A-Z])/g, '$1 $2')).replace(/^the /, '');
  // DM names a production by its show: "Cabaret (Playhouse Theatre)" for
  // "Cabaret at the Kit Kat Club" (multi-word or 6+ char heads only).
  const atHead = String(showTitle).split(/\s+at the\s+/i)[0].trim();
  const wants = [...new Set([...showTitleWants(showTitle), atHead !== String(showTitle).trim() && (atHead.split(/\s+/).length >= 2 || atHead.length >= 6) ? atHead : null]
    .filter(Boolean).map(norm).filter(Boolean))];
  if (!wants.length) return undefined;
  const full = norm(showTitle);
  // Only the title line counts, never "Verdict:" prose. "Title (Venue)" must
  // be our title exactly (or it plus a format suffix: "On Stage"), so "Peter
  // Pan Goes Wrong (Apollo)" never heads "Peter Pan". Without the "(" the venue
  // follows the name ("Cabaret Playhouse Theatre Until ..."): our title must
  // open the line.
  const namesShow = (title) => {
    if (!title) return false;
    if (title.includes('(')) {
      // "Name (Venue)" or "Name, Venue (City)".
      const head = title.split('(')[0];
      return [head, head.split(',')[0]].map(norm).some((t) => t && (wants.includes(t)
        || (full.startsWith(t + ' ') && t.split(' ').length >= 2 && DM_TITLE_FORMAT_SUFFIX.has(full.slice(t.length + 1)))));
    }
    const t = norm(title);
    return wants.some((w) => t === w || t.startsWith(w + ' '));
  };
  let named = sections.filter((s) => namesShow(s.title));
  // A single-review article heads its block with the venue only ("London
  // Palladium"): the page title names the show. Only when no heading names
  // any production ("Verdict:" or "Title (Venue)"), so another show's block
  // under a lead review that carries no stars of its own is never taken.
  // A critics' round-up of the show heads each block with an outlet: only the
  // Mail's own ("The Daily Mail") is this review's.
  if (!named.length && sections.every((s) => !/verdict|\(/i.test(s.heading))) {
    const pageTitle = norm((html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || '');
    if (wants.some((w) => countWord(pageTitle, w) > 0)) {
      const own = sections.filter((s) => /^(daily mail|mail on sunday)$/.test(norm(s.title)));
      named = own.length ? own : sections;
    }
  }
  if (new Set(named.map((s) => s.stars)).size !== 1) return null;
  return { stars: named[0].stars, source: named[0].gif ? 'dailymail-rating-img' : 'dailymail-css-stars' };
}

// A ★/☆ run immediately followed by its own count spelled out ("★★★ 3 stars",
// "★★★★☆ four stars"). Returns a rating only when the words and the filled
// glyphs agree; relayed ratings ("The Times gave it ★★★★ 4 stars") are skipped.
const SELF_CONFIRMING_STARS = /(?<![★☆][ \u00a0]?)((?:[★☆][  ]?){1,5})[  ]*[(\-–—:]?[  ]*(one|two|three|four|five|[1-5])[  ]+stars?\b/gi;
function findSelfConfirmingStarVerdict(source) {
  if (!source || !/[★☆]/.test(source)) return null;
  for (const m of String(source).matchAll(SELF_CONFIRMING_STARS)) {
    const run = m[1].replace(/\s/g, '');
    const filled = (run.match(/★/g) || []).length;
    const empty = (run.match(/☆/g) || []).length;
    const words = WORD_STAR_NUM[m[2].toLowerCase()];
    if (!filled || filled !== words) continue;
    if (empty && filled + empty !== 5) continue;
    if (isRelayedStarRating(source, m.index)) continue;
    // A legend/histogram row ("★★★★★ 5 stars (12)", "5 stars 40%") is not a verdict.
    if (/^\s*(?:\(\s*\d|\d+\s*%|ratings?\b|reviews?\b|votes?\b)/i.test(String(source).slice(m.index + m[0].length, m.index + m[0].length + 20))) continue;
    return {
      originalScore: `${filled}/5 stars`,
      normalizedScore: starsToNumeric(filled, 5),
      source: 'unicode-stars'
    };
  }
  return null;
}

/**
 * The Recs (therecs.co.uk): the critic's verdict line is "★★★ 3 stars", but the
 * headline can carry a different run (Kilgallen 2026-12-03: title "★★★★★",
 * verdict "★★★ 3 stars", stored 5/5 and scored 91; Speculations 5/5 vs "4 stars").
 * Scoped to this outlet: on other sites a related-review card's
 * "Other Show ★★ 2 stars" could otherwise outrank the article's own run.
 */
function extractRecsScore(html, text, showTitle, opts) {
  const own = findSelfConfirmingStarVerdict(text) || findSelfConfirmingStarVerdict(stripStyleStarGlyphs(html || ''));
  return own || extractUKStarRating(html, text, showTitle, opts);
}

function extractUKStarRating(html, text, showTitle, opts) {
  html = stripStyleStarGlyphs(html || ''); // BRO-305: icon CSS stars are not a rating
  // 1. Structured data: JSON-LD ("ratingValue": 5) or meta/itemprop ("ratingValue" content="5")
  const jsonLdMatch = html.match(/"ratingValue"\s*:\s*"?(\d+(?:\.\d+)?)"?/) ||
                      html.match(/"ratingValue"\s+content="(\d+(?:\.\d+)?)"/);
  if (jsonLdMatch) {
    const rating = parseFloat(jsonLdMatch[1]);
    if (rating >= 1 && rating <= 5) {
      return {
        originalScore: `${rating}/5 stars`,
        normalizedScore: starsToNumeric(rating, 5),
        source: 'json-ld'
      };
    }
  }

  // 2a. WhatsOnStage: yellow.png (filled) vs star-grey.png (empty) images
  if (html.includes('article-star-rating-container') || html.includes('whatsonstage.com')) {
    // BRO-3593: when the article's own rating container is present, count only
    // the star images inside it (a "related reviews" sidebar carries its own
    // yellow.png/star-grey.png). No container, or no complete 5-star set in it:
    // fall back to the whole page, whose count must still be exactly five.
    const wosScope = wosStarScope(html);
    let yellow = (wosScope.match(/yellow\.png/g) || []).length;
    let grey = (wosScope.match(/star-grey\.png/g) || []).length;
    if (yellow + grey !== 5) {
      yellow = (html.match(/yellow\.png/g) || []).length;
      grey = (html.match(/star-grey\.png/g) || []).length;
    }
    if (yellow > 0 && yellow + grey === 5) {
      return {
        originalScore: `${yellow}/5 stars`,
        normalizedScore: starsToNumeric(yellow, 5),
        source: 'wos-star-images'
      };
    }
  }

  // 2b. The Stage: stageStar.svg (filled) vs stageNoStar.svg (empty)
  // Extract from FIRST StarRating block only (page has related articles with their own ratings)
  // Never on a /news/ page: its only StarRating blocks belong to related
  // reviews in the sidebar, which is how kiss-of-the-spider-woman-1993 and
  // mamma-mia-2001 got 4/5 and 3/5 from news of later revivals (2026-09-25).
  const stageNewsPage = (html.match(/<(?:link|meta)\b[^>]*>/gi) || []).some((tag) =>
    /\b(?:rel=["']canonical["']|property=["']og:url["'])/i.test(tag)
    && /\b(?:href|content)=["']https?:\/\/(?:www\.)?thestage\.co\.uk\/news\//i.test(tag));
  if (!stageNewsPage && (html.includes('StarRating') || html.includes('stageStar.svg'))) {
    const blockMatch = html.match(/StarRating[^"]*">((?:<img[^>]*>[\s]*){1,5})/);
    // BRO-10032: an older review with no star of its own starts with the "More Reviews" list. Old Times 2013
    // read A Christmas Carol: The Panto's 2/5 that way. A list card's headline is a link to the other review;
    // the article's own headline is not.
    const headBefore = blockMatch && html.slice(0, blockMatch.index).match(/<h\d[^>]*ArticleTitle[^>]*>(?![\s\S]*<h\d[^>]*ArticleTitle)\s*(<a\b)?/);
    const inOtherReviewCard = !!(headBefore && headBefore[1]);
    if (blockMatch && !inOtherReviewCard) {
      const block = blockMatch[1];
      const filled = (block.match(/stageStar\.svg/g) || []).length;
      const empty = (block.match(/stageNoStar\.svg/g) || []).length;
      if (filled > 0 && filled + empty === 5) {
        return {
          originalScore: `${filled}/5 stars`,
          normalizedScore: starsToNumeric(filled, 5),
          source: 'stage-star-svg'
        };
      }
    }
  }

  // 2c. Telegraph: e-rating__text "N/5" within article-review__rating section
  // Must anchor to article-review__rating to avoid sidebar/related article ratings
  if (html.includes('e-rating') || html.includes('review-rating')) {
    // Best: find main review section by article-review__rating class, then read its rating text
    // Use data-test attribute which survives HTML cleaning better than class matching
    const mainReviewMatch = html.match(/article-review__rating[^>]*>[\s\S]*?data-test="review-rating-text"[^>]*>\s*(\d\.?\d?)\s*\/\s*5/);
    if (mainReviewMatch) {
      const rating = parseFloat(mainReviewMatch[1]);
      if (rating >= 1 && rating <= 5) {
        return {
          originalScore: `${rating}/5 stars`,
          normalizedScore: starsToNumeric(rating, 5),
          source: 'telegraph-svg-stars'
        };
      }
    }
    // Fallback: count active SVG stars in the review-rating section
    const ratingIdx = html.indexOf('article-review__rating');
    if (ratingIdx > -1) {
      const block = html.substring(ratingIdx, ratingIdx + 5000);
      const active = (block.match(/e-rating__star--active/g) || []).length;
      const half = (block.match(/e-rating__star--half/g) || []).length;
      const total = (block.match(/e-rating__star--large/g) || []).length;
      if (active > 0 && total === 5) {
        const rating = active + half * 0.5;
        return {
          originalScore: `${rating}/5 stars`,
          normalizedScore: starsToNumeric(rating, 5),
          source: 'telegraph-svg-stars'
        };
      }
    }
  }

  // 2d0. Daily Mail with a known show (BRO-5644): take the rating block whose
  // section heading names the show. A bundled column's only block can belong to
  // another show (elektra-west-end-2025's page carries just The Double Act's
  // 3/5), and a lead review's block disagrees with the bundled ones below it.
  // Blocks present but none naming the show: never guess.
  if (showTitle && (html.includes('rating_showbiz_') || html.includes('mol-ratings'))) {
    const dm = pickDailyMailRatingForShow(html, showTitle);
    if (dm === null) return { __skipGeneric: true };
    if (dm) {
      return {
        originalScore: `${dm.stars}/5 stars`,
        normalizedScore: starsToNumeric(dm.stars, 5),
        source: dm.source
      };
    }
  }

  // 2d. Daily Mail: star rating in image filename (rating_showbiz_N.gif) — old format
  // BRO-3593: distinct values on one page (sidebar / roundup) are ambiguous,
  // so abstain instead of taking the first, as the CSS branch below does.
  const dailyMailAll = [...html.matchAll(/rating_showbiz_(\d)\.gif/g)].map(m => m[1]);
  const dailyMailMatch = new Set(dailyMailAll).size === 1 ? [null, dailyMailAll[0]] : null;
  if (dailyMailMatch) {
    const rating = parseInt(dailyMailMatch[1]);
    if (rating >= 1 && rating <= 5) {
      return {
        originalScore: `${rating}/5 stars`,
        normalizedScore: starsToNumeric(rating, 5),
        source: 'dailymail-rating-img'
      };
    }
  }

  // 2d2. Daily Mail: CSS star classes (new format) — mol-ratings-solid with rating-star selected
  if (html.includes('mol-ratings') || html.includes('rating-star')) {
    // BRO-305: a combined multi-show column carries one block per show; taking the
    // first handed another show's stars to this one (elektra-west-end-2025 3/5 vs
    // its 1/5 rave-less pan). Blocks that disagree = ambiguous, so extract nothing.
    const ratingBlocks = html.match(/mol-ratings[^"]*"[^>]*>[\s\S]*?<\/p>/gi) || [];
    const selectedCounts = new Set(ratingBlocks.map(b => (b.match(/rating-star selected/g) || []).length));
    const ratingBlock = selectedCounts.size === 1 ? [ratingBlocks[0]] : null;
    if (ratingBlock) {
      const selected = (ratingBlock[0].match(/rating-star selected/g) || []).length;
      // Count individual star spans: "rating-star " (with space/quote, not "rating-stars")
      const total = (ratingBlock[0].match(/rating-star[\s"]/g) || []).length;
      if (selected > 0 && total === 5) {
        return {
          originalScore: `${selected}/5 stars`,
          normalizedScore: starsToNumeric(selected, 5),
          source: 'dailymail-css-stars'
        };
      }
    }
  }

  // 2e. Arts Desk: Drupal fivestar widget (editorRating block with <span class="on">N</span>)
  if (html.includes('editorRating') || html.includes('fivestar-widget')) {
    const fivestarMatch = html.match(/editorRating[\s\S]{0,500}?<span\s+class="on">(\d)<\/span>/);
    if (fivestarMatch) {
      const rating = parseInt(fivestarMatch[1]);
      if (rating >= 1 && rating <= 5) {
        return {
          originalScore: `${rating}/5 stars`,
          normalizedScore: starsToNumeric(rating, 5),
          source: 'fivestar-widget'
        };
      }
    }
  }

  // 3. CSS star rating classes (common in UK review sites)
  // Be more specific to avoid false positives from CSS/text
  const starClassMatch = html.match(/class="[^"]*(?:rating|review-score|star-count)[\s_-]*(\d)[^"]*"/i);
  if (starClassMatch) {
    const rating = parseInt(starClassMatch[1]);
    if (rating >= 1 && rating <= 5) {
      return {
        originalScore: `${rating}/5 stars`,
        normalizedScore: starsToNumeric(rating, 5),
        source: 'star-class'
      };
    }
  }

  // 4. Spelled-out star ratings: "Five stars!", "Three Stars</p>", "star rating: five stars"
  //
  // Anchored to the first/last 15% of TEXT (verdict position), same convention
  // as the bare "X/5" pattern below. Unanchored, this false-positives on prose
  // mentioning star billing mid-review — e.g. "billed with two stars, the cast
  // is packed with talent" (celebrity headliners, not a 2-star rating) matched
  // at the 75% mark and corrupted iceboy-regional-2026's Allie and the After
  // Party rating (card #806, 2026-08-02).
  // BRO-6905: skips stars relayed from another critic (findOwnWordStars).
  {
    const rating = findOwnWordStars([html, text], { anchored: true });
    if (rating) {
      return {
        originalScore: `${rating}/5 stars`,
        normalizedScore: starsToNumeric(rating, 5),
        source: 'word-stars'
      };
    }
  }

  // 5. Unicode stars in text or HTML (consecutive or space-separated)
  // BRO-7221: a combined multi-show column (The Times "State of Broadway") prints
  // one "Title (★★☆☆☆)" group per show. Taking the first group gave Beaches
  // Schmigadoon!'s 5/5. With 2+ groups and a known show, take only the group
  // whose lead-in names this show, else abstain from this step.
  // BRO-8973: the Mail bundles several reviews on one page. Taking the first group gave Bagdad Cafe
  // (3/5) the 5/5 of Hymn above it, so disagreeing groups must be attributed by title or not at all.
  // Heading match only: the Mail prints "heading stars body", so counting mentions reads the next show's stars.
  // Raw HTML glues tags to the title ("<p>Hamlet"), so block ends become lines before headings are matched.
  const { decodeHtmlEntities } = require('./text-cleaning');
  const bundledSource = text || decodeHtmlEntities(String(html || '').replace(/<(?:br|\/?(?:p|div|h[1-6]|li|section|article))\b[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' '));
  const bundled = !!(opts && opts.bundledPage) && hasMultipleStarGroups(bundledSource);
  const bundledMatch = bundled ? pickUnicodeStarsForShow(bundledSource, showTitle, { headingOnly: true }) : null;
  if (bundled && !bundledMatch) return { __skipGeneric: true };
  const unicodeMatch = bundledMatch || (opts && opts.multiShowColumn ? pickUnicodeStarsForShow(text, showTitle) : null) || (opts && opts.multiShowColumn && hasMultipleStarGroups(text) && showTitle ? null : (opts && opts.multiShowColumn ? columnStar(html, text, showTitle) : (text.match(/((?:[★☆]\s*){2,5})/) || html.match(/((?:[★☆]\s*){2,5})/))));
  if (unicodeMatch === false) return { __skipGeneric: true }; // another show's star: the generic scan must not take it either
  if (unicodeMatch) {
    const stars = unicodeMatch[1].replace(/\s/g, '');
    const filled = (stars.match(/★/g) || []).length;
    const empty = (stars.match(/☆/g) || []).length;
    // If both filled and empty are present, scale = filled + empty.
    // If only filled stars (no ☆), default to 5-star scale (UK standard).
    const total = (empty > 0) ? (filled + empty) : 5;
    if (filled >= 1 && filled <= 5) {
      return {
        originalScore: `${filled}/${total} stars`,
        normalizedScore: starsToNumeric(filled, total),
        source: 'unicode-stars'
      };
    }
  }

  // 6. Text patterns: "X/5", "X out of 5", "X stars"
  //
  // Anchored + URL-context-filtered. The bare "X/5" pattern is ambiguous:
  // it matches CDN URL path fragments like "/2026/01/23/12/50/Render-Final.jpg"
  // where "2/5" or "5/5" appears between date components and image dimensions
  // (proven FP on arcadia-west-end-2026/standard--nick-curtis.json, 2026-04-24).
  // Two guards:
  //   (a) Reject matches whose ±30 char context contains URL signals (http,
  //       common asset extensions, CDN hostnames, or a date-path pattern).
  //   (b) Anchor to the first or last 15% of text — critics publish the
  //       rating at the verdict line, not mid-body. Same convention as the
  //       KNOWN_STAR_OUTLETS fallthrough guard in extractScore().
  const textPatterns = [
    // BRO-8350: a verdict alone on its own line ("3 / 5 stars", Express / Hex) needs no position anchor;
    // mid-prose "we gave Cats 1/5 stars" still does.
    { re: /^[ \t]*(\d(?:\.\d)?)[ \t]*\/[ \t]*5[ \t]*stars?[ \t]*$/gim,   needsAnchor: false },
    { re: /(\d(?:\.\d)?)\s*\/\s*5\b/g,            needsAnchor: true  },
    { re: /(\d(?:\.\d)?)\s*out\s*of\s*5\b/gi,    needsAnchor: false },
    // BRO-8350: "3 / 5 stars" (spaced fraction) must not read its denominator as "5 stars"
    // (Express / Hex: stored 5/5 for a 3/5 review), so also reject a "/ " before the digit.
    { re: /(?<![\d/]|\d\.|out\s+of\s+|\/\s+)(\d(?:\.\d)?)\s*stars?\b/gi,   needsAnchor: false },
  ];
  const len = text.length;
  for (const { re, needsAnchor } of textPatterns) {
    const matches = [...text.matchAll(re)];
    for (const match of matches) {
      const rating = parseFloat(match[1]);
      if (!(rating >= 1 && rating <= 5)) continue;
      const pos = match.index;
      const ctx = text.substring(Math.max(0, pos - 30), Math.min(len, pos + match[0].length + 30));
      // URL / asset-path filter
      if (/https?:\/\/|\.(jpg|jpeg|png|webp|gif|svg)\b|\bcdn\b|\bstatic\b|\bassets\b|\/\d{4}\/\d{2}\/\d{2}\/|\/\d{2,4}x\d{2,4}\b/i.test(ctx)) continue;
      // Position anchor for the bare "X/5" form
      if (needsAnchor && !(pos <= len * 0.15 || pos >= len * 0.85)) continue;
      // BRO-305: a "1/5" alone on its line is a gallery slide counter.
      if (needsAnchor && isGalleryCounterAt(text, pos, match[0].length)) continue;
      return {
        originalScore: `${rating}/5 stars`,
        normalizedScore: starsToNumeric(rating, 5),
        source: 'text-pattern'
      };
    }
  }

  return null;
}

/**
 * Extract letter grade (A+/A/A-/B+/.../F) from USA Today and similar outlets.
 * USA Today uses a numeric 0-100 scale internally, but some reviews show letter grades.
 */
function extractUSATodayScore(html, text) {
  // USA Today sometimes embeds the score in structured data
  // Check bestRating first to determine scale
  const bestRatingMatch = html.match(/"bestRating"\s*:\s*"?(\d+(?:\.\d+)?)"?/);
  const jsonLdMatch = html.match(/"ratingValue"\s*:\s*"?(\d+(?:\.\d+)?)"?/);
  if (jsonLdMatch) {
    const rating = parseFloat(jsonLdMatch[1]);
    const bestRating = bestRatingMatch ? parseFloat(bestRatingMatch[1]) : null;

    // If bestRating is available, use it to determine scale
    if (bestRating && bestRating <= 5 && rating >= 1 && rating <= bestRating) {
      return {
        originalScore: `${rating}/${bestRating} stars`,
        normalizedScore: starsToNumeric(rating, bestRating),
        source: 'json-ld'
      };
    }
    // If ratingValue <= 5, it's almost certainly a star rating (USA Today uses 4-star scale)
    if (rating >= 1 && rating <= 5 && !bestRating) {
      return {
        originalScore: `${rating}/4 stars`,
        normalizedScore: starsToNumeric(rating, 4),
        source: 'json-ld'
      };
    }
    // Only treat as 0-100 scale if value is clearly above star range
    if (rating > 5 && rating <= 100) {
      return {
        originalScore: `${rating}/100`,
        normalizedScore: Math.round(rating),
        source: 'json-ld'
      };
    }
  }

  // Try star ratings (USA Today sometimes uses stars)
  const starMatch = text.match(/(?<!\d|\d\.)(\d(?:\.\d)?)\s*(?:out\s+of\s+)?4\s*stars?\b/i);
  if (starMatch) {
    const rating = parseFloat(starMatch[1]);
    return {
      originalScore: `${rating}/4 stars`,
      normalizedScore: starsToNumeric(rating, 4),
      source: 'numeric-stars'
    };
  }

  return null;
}

/**
 * Generic star rating extractor for any outlet
 * Handles common patterns: "X/5", "X stars", "X out of 5"
 *
 * The X/5 pattern requires context validation to avoid false positives:
 * - Dates like "4/5/04" or "3/5/10" match the regex but aren't ratings
 * - Forum metadata like "Joined: 4/5/04" matches but isn't a rating
 * - Incidental fractions like "2/5 of the cast" aren't ratings
 *
 * Validation: X/5 must appear near rating-related context, near
 * the start/end of the text, or NOT be followed by date/prose patterns.
 */
/**
 * A run of star EMOJI ("⭐⭐⭐⭐") in the review's opening 300 characters, as Staged Theatre,
 * Reviews Gate, Pink Prince Theatre ("⭐️ 3 Stars") and a dozen other London blogs print their
 * verdict under the headline ("A Beautifully Performed Production but Less Is Not Always More
 * ⭐⭐⭐⭐ What's it about?"). Only the ★/☆ glyphs were read before, so ~100 emoji-rated reviews
 * were scored with no star anchor (Martin Guerre / Staged Theatre: 4 stars, originalScore null).
 * One contiguous run: 2 to 5 stars stand on their own; a LONE ⭐ is a bullet or nav icon ("Celeb
 * news ⭐ U.S. Politics" scraped from USA Today) unless the number follows it ("⭐️ 3 Stars").
 * A second separate run in the lead (a quoted rating of another show) is ambiguous: null.
 * @returns {{originalScore: string, normalizedScore: number, source: string} | null}
 */
/** A printed half star right after a run of whole ones: "½" or "1/2", not "1/2 price" or a date. */
const HALF_AFTER = /^\s*(?:½|1\/2(?!\s*[\d/]|\s*(?:hours?|price)\b))/i;

/** The star-emoji verdict at the head of a review, on the outlet's own scale when `outletId` is given. */
function extractLeadEmojiStars(text, outletId = null) {
  return onOutletScale(leadEmojiStars(text), outletId);
}

function leadEmojiStars(text) {
  if (!text) return null;
  const lead = String(text).slice(0, 300);
  const re = /(?:⭐️?[\s\u00a0]*){1,6}/gu;
  const runs = [...lead.matchAll(re)];
  if (runs.length !== 1) return null;
  const run = runs[0];
  // BRO-8985: the WordPress/Jetpack rating block prints whole emoji stars
  // then its own label, "⭐ ⭐ ⭐ ⭐ Rating: 3.5 out of 5." The half star is an
  // image, so counting emoji read 3.5 as 4 (and 4.5 as 5): Lilithia's Elf
  // (3.5, "one of the worst") was stored as 4/5. The printed label wins.
  const emojiCount = (run[0].match(/⭐/gu) || []).length;
  const label = /^\s*Rating:\s*(\d(?:\.5)?)\s*out\s+of\s+5(?:\.0)?(?![\d.]*\d)/i.exec(String(text).slice(run.index + run[0].length, run.index + run[0].length + 60));
  if (label && emojiCount >= 2 && emojiCount <= 5) {
    const rating = Number(label[1]);
    // The half star is an image, so the label is the emoji count or half a star
    // under it; a label that disagrees with the stars is not this block.
    if (rating >= 0.5 && rating <= 5 && Math.abs(rating - emojiCount) <= 0.5) {
      const labelled = {
        originalScore: `${rating}/5 stars`,
        normalizedScore: starsToNumeric(rating, 5),
        source: 'unicode-stars',
      };
      scaleShown.add(labelled);
      return labelled;
    }
  }
  let count = (run[0].match(/⭐/gu) || []).length;
  if (count === 1) {
    const num = /^\s*([1-5])(?:\.0)?\s*(?:\/\s*5\s*)?stars?\b/i.exec(lead.slice(run.index + run[0].length));
    if (!num) return null;
    count = Number(num[1]);
  }
  let tail = String(text).slice(run.index + run[0].length);
  const half = emojiCount > 1 && count < 5 ? HALF_AFTER.exec(tail) : null;
  if (half) {
    count += 0.5;
    tail = tail.slice(half[0].length); // the printed scale sits after the half star
  }
  if (count < 1 || count > 5) return null;
  const result = {
    originalScore: `${count}/5 stars`,
    normalizedScore: starsToNumeric(count, 5),
    source: 'unicode-stars',
  };
  // Five is stated only right beside the stars; a date further on ("until 4/5") says nothing.
  if (/^\s*(?:(?:Rating:?\s*)?\d(?:\.\d)?\s*(?:stars?\s*)?)?\(?\s*(?:out\s+of|\/|of)\s*(?:5|five)\b(?![/.]\d)/i.test(tail)) scaleShown.add(result);
  return result;
}

/** The scale written right after a rating: "out of 4", "(out of a possible four)", "/5", "of 5"; null when none is. */
const SCALE_AFTER = /^[½☆]*\s*\(?\s*(?:out\s+of|\/|of)\s*(?:a\s+possible\s+)?(?:(4|four)|(5|five))(?:\.0)?\b(?![/.]\d)/i;
function scaleAfter(match) {
  const end = match.index + match[0].length;
  const m = SCALE_AFTER.exec(String(match.input).slice(end, end + 36));
  return m ? (m[1] ? 4 : 5) : null;
}

/** Ratings whose own scale the page shows, so an outlet's usual scale must not replace it. */
const scaleShown = new WeakSet();
/** A "/5" result, or the scale the review prints (BRO-10182: "2.5 stars out of 4" used to be stored as 2.5/5). */
function ratingOnPrintedScale(match, rating) {
  const own = /\/\s*(\d)/.exec(match[0]);
  const printed = own ? Number(own[1]) : /out\s*of\s*5/i.test(match[0]) ? 5 : scaleAfter(match);
  const usable = printed >= 4 && printed <= 6 && rating <= printed;
  const scale = usable ? printed : 5;
  const result = { originalScore: `${rating}/${scale}`, normalizedScore: starsToNumeric(rating, scale), source: 'numeric-stars' };
  if (usable) scaleShown.add(result);
  return result;
}

let fourStarOutlets = null;
/** A bare "3 stars" or "★★★" is out of four at an outlet the registry says rates out of four. */
function onOutletScale(result, outletId) {
  const m = /^(\d(?:\.\d)?)\/5( stars)?$/.exec((result && result.originalScore) || '');
  if (!m || Number(m[1]) > 4 || scaleShown.has(result)) return result;
  if (!fourStarOutlets) {
    const { outlets } = require('../../data/outlet-registry.json');
    fourStarOutlets = new Set(Object.keys(outlets).filter((id) => outlets[id].starScale === 4));
  }
  if (!fourStarOutlets.has(outletId)) return result;
  return { ...result, originalScore: `${m[1]}/4${m[2] || ''}`, normalizedScore: starsToNumeric(Number(m[1]), 4) };
}

function extractGenericStarRating(html, text) {
  const emojiLead = extractLeadEmojiStars(text);
  if (emojiLead) return emojiLead;
  // "X stars" and "X out of 5" are unambiguous — try them first
  const unambiguousPatterns = [
    // "4/5 stars" or "4.0/5.0 stars" — X/Y stars format, unambiguous with "stars" keyword
    // (never "⭐⭐⭐ 1/2 STARS", a half star after drawn ones)
    /(?<!\d|\d\.)(\d(?:\.\d)?)\s*\/\s*[4-9](?:\.\d)?\s*stars?\b/i,
    // "4 out of 5" — explicit wording, safe. Tried BEFORE the bare "N stars"
    // form: in "4.0 out of 5.0 stars" the bare form would read the trailing
    // "5.0 stars" as the rating (shinylife served 5/5 for a 4.0 review).
    /(?<!\d|\d\.)(\d(?:\.\d)?)\s*out\s*of\s*5(?!\d)/i,
    // "4 stars" or "4.5 stars". Rejects a digit that is the tail of a longer
    // number or the denominator of a fraction/"out of" (handled above), and
    // needs a word boundary after "star(s)" so "1992 starring ..." and
    // "© 2014 StarTribune" are not "2 stars" / "4 stars" (BRO-5295).
    /(?<!\d|\d\.|\d\s*\/\s*|\d\s*(?:out\s+)?of\s+|out\s+of\s+)(\d(?:\.\d)?)\s*stars?\b(?:\s*(?:out\s+of|\/)\s*5)?/i,
    // Unicode stars — visual, unambiguous
    /([★☆]{3,5})/
  ];

  // BRO-7080 ship-check: a run of only empty stars is skipped, so the unicode
  // pattern must try every run (text first, then html), not just the first.
  const firstFilledStarRun = (pattern) => {
    const g = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g');
    for (const src of [text, html]) {
      for (const m of String(src || '').matchAll(g)) if (/★/.test(m[1])) return m;
    }
    return null;
  };
  for (const pattern of unambiguousPatterns) {
    const isStarRun = pattern.source === '([★☆]{3,5})';
    const match = isStarRun ? firstFilledStarRun(pattern) : (text.match(pattern) || html.match(pattern));
    if (match) {
      if (match[1].includes('★') || match[1].includes('☆')) {
        let filled = (match[1].match(/★/g) || []).length;
        // BRO-7080: a run of only empty stars ("☆☆☆☆") is page decoration or a
        // site that draws its filled star as ☆ (theatre-south-east, Camden New
        // Journal), never a 0-star verdict. It pinned three published reviews
        // to a 0-30 band (Beetlejuice WE 21, "the wait was worth it").
        // findStarGroups already refuses full === 0.
        if (filled === 0) continue;
        const hasEmpty = match[1].includes('☆');
        // London Pub Theatres prints "★★★ ½"; the half was dropped and 13 reviews stood half a star low (BRO-10412).
        const half = !hasEmpty && filled < 5 ? HALF_AFTER.exec(match.input.slice(match.index + match[0].length)) : null;
        if (half) filled += 0.5;
        // The scale ("out of 4") and a trailing ☆ sit after the half star, so read on from there.
        const run = { 0: match[0] + (half ? half[0] : ''), index: match.index, input: match.input };
        // If both filled and empty stars shown, total = filled + empty
        // If only filled stars (no ☆), assume /5 scale (standard for theatre reviews)
        const total = hasEmpty ? match[1].length : (scaleAfter(run) === 4 && filled <= 4 ? 4 : 5);
        const result = {
          originalScore: `${filled}/${total} stars`,
          normalizedScore: starsToNumeric(filled, total),
          source: 'unicode-stars'
        };
        const end = run.index + run[0].length;
        const after = match.input.slice(end, end + 2);
        if (hasEmpty || after.includes('☆') || scaleAfter(run) === 5) scaleShown.add(result);
        return result;
      } else {
        const rating = parseFloat(match[1]);
        if (rating >= 1 && rating <= 5) {
          return ratingOnPrintedScale(match, rating);
        }
      }
    }
  }

  // Spelled-out star ratings: "Five stars!", "Three Stars</p>"
  // BRO-6905: a star relayed from another critic is skipped, not taken.
  {
    const rating = findOwnWordStars([text, html]);
    {
      if (rating) {
        const result = {
          originalScore: `${rating}/5 stars`,
          normalizedScore: starsToNumeric(rating, 5),
          source: 'word-stars'
        };
        if ([text, html].some((t) => OUT_OF_FIVE_WORD_STARS.test(t || ''))) scaleShown.add(result);
        return result;
      }
    }
  }

  // "X/5" is ambiguous — could be a date (4/5/04), fraction (2/5 of the cast),
  // or forum metadata (Joined: 4/5/14). Apply targeted rejection rules.
  // BRO-6779: the lookbehind rejects a digit that is the tail of a longer number —
  // the run-dates line "Through 11/5: Thu-Sat 8 PM" read as "1/5" (Chicago Reader,
  // Botticelli in the Fire: served 20 on a 60 review). (?!\d) keeps "4/50" out.
  const xOf5Regex = /(?<!\d|\d\.)(\d(?:\.\d)?)\s*\/\s*5(?!\d)/g;
  let xOf5Match;
  while ((xOf5Match = xOf5Regex.exec(text)) !== null) {
    const rating = parseFloat(xOf5Match[1]);
    if (rating < 1 || rating > 5) continue;

    const pos = xOf5Match.index;
    const matchEnd = xOf5Match.index + xOf5Match[0].length;
    const afterMatch = text.slice(matchEnd, matchEnd + 20);
    const beforeMatch = text.slice(Math.max(0, pos - 40), pos);

    // REJECT: followed by /YY or /YYYY — it's a date like "4/5/04" or "3/5/2010"
    if (/^\s*\/\s*\d{2,4}\b/.test(afterMatch)) continue;

    // REJECT: followed by "of the/those/these/all/his/her/them" — prose fraction
    if (/^\s+of\s+(?:the|those|these|all|his|her|them|its)\b/i.test(afterMatch)) continue;

    // REJECT: preceded by forum/metadata patterns — "Joined: X/5" or "Member since X/5"
    if (/\b(?:joined|member\s+since|registered|posted|replied)\s*:?\s*\d{0,2}\s*\/?\s*$/i.test(beforeMatch)) continue;

    // REJECT (BRO-6779): a run-dates listing — "Through 3/5: Thu-Sat", "runs until 2/5",
    // "opens 4/5" — is a month/day date, not a rating.
    if (/\b(?:through|thru|until|till|closes|closing|opens|opening|runs?|extended\s+to)\s*$/i.test(beforeMatch)) continue;

    // REJECT (BRO-305): "1/5" alone on its line is a photo-gallery slide counter.
    if (isGalleryCounterAt(text, pos, xOf5Match[0].length)) continue;

    const result = {
      originalScore: `${rating}/5`,
      normalizedScore: starsToNumeric(rating, 5),
      source: 'numeric-stars'
    };
    scaleShown.add(result);
    return result;
  }

  return null;
}

/**
 * Generic letter grade extractor
 * Handles patterns: "Grade: B+", "B+", etc.
 */
function extractGenericLetterGrade(html, text) {
  // Only look for letter grades with clear context
  // NOTE: Pattern 1 uses \b before the alternation to avoid matching "rating" as a
  // substring inside words like "celebrating", "operating", "frustrating".
  // BRO-6779: letters case-sensitive (see GRADE_KW_RE) — /i read "for a grade" as A.
  // BRO-4318: \b after the keyword. HuffPost's ratings list runs "no ratingA Month In The
  // Country" together, and the bare keyword read the next title's "A" as grade A (Misery, Wolf Hall: stored A).
  const patterns = [
    new RegExp(`\\b${GRADE_KW_RE}\\b\\s*:?\\s*([A-F][+-]?)(?![A-Za-z+])`),
    new RegExp(`\\b${GRADE_ONLY_KW_RE}\\s+([A-F][+-]?)(?![A-Za-z+])`),
    new RegExp(`\\b${LETTER_BEFORE_KW_RE}\\s+${GRADE_KW_RE}\\b`),
    // "garners an A rating" (Digital Journal's verdict line). Only "rating": the
    // "an A grade" form is plot as often as verdict ("offer her an A grade",
    // Oleanna), so it stays out.
    /\b[Aa]n\s+(A)\s+[Rr][Aa][Tt][Ii][Nn][Gg]\b/
  ];

  // BRO-8350: a bare "A" that opens a capitalised title is the article, not a grade:
  // HuffPost's list "Da no rating A Month In The Country" stored Misery/Old Times as A.
  // An explicit colon ("Grade: A Raisin In The Sun") is a label, not a list run-on.
  const articleBeforeTitle = (m, src) => m[1] === 'A' && !/:/.test(m[0]) && /^[ \t]+[A-Z][a-z]+[ \t]+(?:[A-Z][a-z]+|of|the|in|and)\b/.test(src.slice(m.index + m[0].length));
  // BRO-10359: "providing Grade A rollercoaster entertainment" (Plays To See) and "a grade A Johnny Cash" praise something; no grade.
  const gradeAsAdjective = (m, src) => /^grade\s+[A-F]$/i.test(m[0]) && /^[ \t]+[A-Za-z]/.test(src.slice(m.index + m[0].length));
  const firstGrade = (src) => {
    const g = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g');
    for (const m of String(src || '').matchAll(g)) if (!articleBeforeTitle(m, src) && !gradeAsAdjective(m, src)) return m;
    return null;
  };
  let pattern;
  for (pattern of patterns) {
    const match = firstGrade(text) || firstGrade(html);
    if (match) {
      const grade = match[1].toUpperCase();
      if (LETTER_GRADES[grade] !== undefined) {
        return {
          originalScore: grade,
          normalizedScore: LETTER_GRADES[grade],
          source: 'letter-grade'
        };
      }
    }
  }

  return null;
}

/**
 * One Minute Critic (1minutecritic.com) - star ratings as "X out of 5 stars"
 * Also appears as img alt text "1 minute critic N-star rating"
 */
function extractOneMinuteCriticScore(html, text) {
  // 1. Alt text in star rating images (most reliable when HTML available).
  // Check both html and text — some pipelines store HTML fragments in fullText
  // (collect-review-texts stores rendered article HTML, not plain text).
  const altPattern = /1\s*minute\s*critic\s*(\d(?:\.\d)?)\s*-?\s*star/i;
  const altMatch = html.match(altPattern) || text.match(altPattern);
  if (altMatch) {
    const rating = parseFloat(altMatch[1]);
    if (rating >= 1 && rating <= 5) {
      return { originalScore: `${rating}/5`, normalizedScore: starsToNumeric(rating, 5), source: 'omc-alt-text' };
    }
  }
  // 1b. BRO-919: OMC's rating-image alt text dropped the "1 minute critic"
  // prefix at some point in 2026 — the current template is just
  // alt="N star review" (verified live against a 2026-04 review; the older
  // "1 minute critic N-star rating" template above still matches older
  // archived reviews). Scoped to the alt="" attribute so ordinary prose
  // mentioning "a 3 star review" elsewhere on the page can't match. Checks
  // both html and text for the same reason as pattern 1 above.
  //
  // Adversarial review (Codex, 2026-09-15) flagged a filename-based fallback
  // ("N-stars.png" under the outlet's uploads path) that was here originally
  // — removed: matching a rating out of an image URL is exactly the
  // "extract metadata from URLs" anti-pattern this project's data rules
  // forbid (URLs are inconsistent), and it could also match an unrelated
  // <link rel=preload>/related-post reference that happens to share the
  // filename shape. The alt-text patterns above are attribute content, not
  // URL structure, and are sufficient — OMC pairs its uploaded rating image
  // with descriptive alt text on every review checked live.
  const altReviewPattern = /alt="(\d(?:\.\d)?)\s*-?\s*star\s+review"/i;
  const altReviewMatch = html.match(altReviewPattern) || text.match(altReviewPattern);
  if (altReviewMatch) {
    const rating = parseFloat(altReviewMatch[1]);
    if (rating >= 1 && rating <= 5) {
      return { originalScore: `${rating}/5`, normalizedScore: starsToNumeric(rating, 5), source: 'omc-alt-text' };
    }
  }
  // 2. Text pattern: "N out of 5 stars" (appears at end of review)
  const textMatch = text.match(/(?<!\d|\d\.)(\d(?:\.\d)?)\s*out\s*of\s*5\s*stars?/i)
                 || html.match(/(?<!\d|\d\.)(\d(?:\.\d)?)\s*out\s*of\s*5\s*stars?/i);
  if (textMatch) {
    const rating = parseFloat(textMatch[1]);
    if (rating >= 1 && rating <= 5) {
      return { originalScore: `${rating}/5`, normalizedScore: starsToNumeric(rating, 5), source: 'omc-star-rating' };
    }
  }
  return null;
}

/**
 * Return special marker for outlets that DON'T publish explicit scores
 * This prevents generic extractors from finding false positives
 */
function noScoreExtractor() {
  return { __skipGeneric: true };
}

// londontheatre.co.uk prints no stars in the article body, but every review page embeds the
// critic's own rating in its Next.js page data: pageProps.initialState.content.pageContent
// .ourCriticsRating (a "1".."5" string). Verified 2026-10-10 on 28 of 30 sampled review pages
// spanning 2021-2026, and it equals the JSON-LD reviewRating (worstRating 1, bestRating 5) on
// every page that also carries one (BRO-3139). Only pageContent counts: the same blob also
// holds relatedArticles[] and a product.review block, whose ratings belong to OTHER articles.
// The NO_CRITIC_RATING_OUTLETS entry below stays for londontheatre.co.uk's PRODUCT pages
// ("Show-Score Rating" is an audience average there), so this source is the one exemption.
const LONDON_THEATRE_PAGE_SOURCE = 'londontheatre-page-json';

function extractLondonTheatreRating(html) {
  const m = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html || '');
  if (m) {
    try {
      const pc = JSON.parse(m[1])?.props?.pageProps?.initialState?.content?.pageContent;
      const raw = pc && pc.ourCriticsRating;
      const n = typeof raw === 'string' ? parseInt(raw, 10) : raw;
      if (pc && pc.contentSubType === 'Reviews' && Number.isInteger(n) && n >= 1 && n <= 5 && String(raw).trim() === String(n)) {
        return { originalScore: `${n}/5 stars`, normalizedScore: starsToNumeric(n, 5), source: LONDON_THEATRE_PAGE_SOURCE };
      }
    } catch { /* unparseable page data: no rating */ }
  }
  return { __skipGeneric: true }; // never fall through to generic extractors on this outlet
}

// UK Theatre Web (uktw.co.uk) prints its rating as <span class='stars' title='N stars'>N</span>
// right after the <h1> title. The page body has no star glyphs, so without this the pipeline
// read no rating and the LLM guessed a score (a 5-star review landed at 70, a 4-star at 86).
// Other reviews' stars appear in sidebars, so only the span directly after THIS review's <h1> counts.
const UKTW_STARS_SOURCE = 'uktw-star-span';
function extractUKTWScore(html, _text, showTitle) {
  if (!html) return null; // placeholder probes call extractors with ('', ''): an empty page is "no input", not "outlet has no rating"
  const decode = (t) => String(t || '').replace(/<[^>]+>/g, ' ').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&(?:amp|nbsp|quot|apos|rsquo|lsquo|ldquo|rdquo);/gi, (e) => ({ '&amp;': '&', '&nbsp;': ' ' }[e.toLowerCase()] || ''));
  const norm = (t) => decode(t).normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const want = norm(showTitle);
  const blocks = [];
  // Tempered h1 body (never spans an earlier </h1>); the span may follow after whitespace, <br/> or a comment.
  const re = /<h1\b[^>]*>((?:(?!<\/h1>)[\s\S])*)<\/h1>(?:\s|<br\s*\/?>|<!--[\s\S]*?-->)*<span\b(?=[^>]*\bclass=['"][^'"]*\bstars\b)(?=[^>]*\btitle=['"](\d) stars?['"])/gi;
  let m;
  while ((m = re.exec(html))) blocks.push({ title: norm(m[1]), n: parseInt(m[2], 10) });
  // With a known show title the h1 must match it (a roundup or wrong-show page must not lend its stars);
  // without one, a lone block is the only candidate.
  const matching = want ? blocks.filter((b) => b.title === want) : (blocks.length === 1 ? blocks : []);
  const ratings = new Set(matching.map((b) => b.n));
  if (ratings.size === 1) {
    const n = [...ratings][0];
    if (n >= 1 && n <= 5) return { originalScore: `${n}/5 stars`, normalizedScore: starsToNumeric(n, 5), source: UKTW_STARS_SOURCE };
  }
  return { __skipGeneric: true }; // none, conflicting, or foreign stars: never guess from sidebar/other-review stars
}

// BRO-8633 class guard: some outlets print their rating ONLY as markup next to the
// review title (UK Theatre Web: <span class='stars' title='5 stars'>), never as ★ text,
// so an outlet without its own extractor was scored by the LLM from prose alone (a
// 5-star review landed at 70). Read an attribute rating (title / aria-label / alt /
// data-rating) only inside the short window right after an <h1> naming THIS show, and
// only when that window holds exactly one rating value: sidebars and other shows' stars
// sit outside it.
const TITLE_ADJACENT_STAR_SOURCE = 'title-adjacent-star-attr';
function _decodeTitle(t) {
  return String(t || '').replace(/<[^>]+>/g, ' ').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&(?:amp|nbsp|quot|apos|rsquo|lsquo|ldquo|rdquo);/gi, (e) => ({ '&amp;': '&', '&nbsp;': ' ' }[e.toLowerCase()] || ''))
    .normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
function extractTitleAdjacentStarAttr(html, showTitle) {
  const want = _decodeTitle(showTitle);
  if (!html || !want) return null;
  const values = [];
  const h1 = /<h1\b[^>]*>((?:(?!<\/h1>)[\s\S])*)<\/h1>/gi;
  let m;
  while ((m = h1.exec(html))) {
    if (_decodeTitle(m[1]) !== want) continue;
    // Comments and scripts are not page markup a reader sees.
    const win = html.slice(m.index + m[0].length, m.index + m[0].length + 400)
      .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ').replace(/<script\b[\s\S]*?(?:<\/script>|$)/gi, ' ');
    // The whole attribute value must be the rating ("5 stars", "4 out of 5 stars", "Rated 3.5 out of 5
    // stars"): "5 star cast" or "4 stars from 120 audience members" is not the critic's verdict.
    const attr = /\b(?:title|aria-label|alt|data-rating)=(["'])\s*(?:rated\s+|rating:?\s+)?(\d(?:\.5)?)\s*(?:(?:out\s+of|\/)\s*5\s*)?stars?\s*\1/gi;
    let a;
    while ((a = attr.exec(win))) values.push(parseFloat(a[2]));
  }
  // Exactly one rating element: two (even with the same value) may be critic + audience.
  if (values.length !== 1) return null;
  const n = values[0];
  if (!(n >= 0.5 && n <= 5)) return null;
  return { originalScore: `${n}/5 stars`, normalizedScore: starsToNumeric(n, 5), source: TITLE_ADJACENT_STAR_SOURCE };
}

// Map outlet IDs to their extractors
// The Observer (UK) is published on theguardian.com. Its "The week in theatre"
// column reviews several shows on one page and prints one rating per show in a
// "Star ratings (out of five)" list ("Oedipus ★★★ Elektra ★★"), so the rating
// must be the one next to THIS show's title; picking the first glyph group
// would hand every show the first show's stars. A single-show Observer review
// carries the Guardian headline stars. outletId 'observer' also covers the New
// York Observer (observer.com), which prints no ratings: anything not served
// from theguardian.com is skipped (BRO-5081: Theatre Record texts carry no
// stars, so 187 live Observer reviews were scored unanchored).
function _normShowTitle(t) {
  return String(t || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[‘’'`]/g, '').replace(/&amp;/g, '&').replace(/[^a-z0-9&]+/g, ' ').replace(/^the /, '').trim();
}
// The page's own canonical/og:url host, never a domain mentioned anywhere in
// the HTML (an observer.com page can link to theguardian.com).
function _pageHost(html) {
  const head = String(html || '').slice(0, 200000);
  const tags = head.match(/<(?:link|meta)\b[^>]*>/gi) || [];
  for (const t of tags) {
    if (!/rel=["']?canonical\b|property=["']?og:url\b/i.test(t)) continue;
    const m = t.match(/(?:href|content)=["']?(?:https?:)?\/\/([^/"'\s>]+)/i);
    if (m) return m[1].toLowerCase().replace(/^www\./, '');
  }
  return '';
}
function extractObserverScore(html, text, showTitle) {
  if (_pageHost(html) !== 'theguardian.com') return { __skipGeneric: true };
  const plain = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&#x27;|&#39;|&rsquo;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');
  const at = plain.search(/star ratings \(out of (?:five|5)\)/i);
  if (at !== -1) {
    const want = _normShowTitle(showTitle);
    if (!want) return { __skipGeneric: true };
    const seg = plain.slice(at, at + 600).replace(/^star ratings \(out of (?:five|5)\)\s*/i, '');
    const entries = [...seg.matchAll(/([^\u2605\u2606]{2,120}?)\s*(\u2605{1,5})(\u2606*)/g)]
      .map(m => ({ name: _normShowTitle(m[1]), filled: m[2].length }));
    // Exact title only: a suffix rule let "Lady Macbeth" lend its stars to
    // "Macbeth" when the column never rated Macbeth.
    const hit = entries.find(e => e.name === want);
    if (hit) return { originalScore: `${hit.filled}/5 stars`, normalizedScore: starsToNumeric(hit.filled, 5), source: 'observer-column-stars' };
    return { __skipGeneric: true }; // a multi-show column without this show: never guess
  }
  return extractGuardianScore(html, text) || { __skipGeneric: true };
}

// britishtheatre.com (BritishTheatre.com, Paul T. Davies, Julian Eaves...) prints
// "<p>N Stars</p>" in the article header. Its own id is 'britishtheatrecom'
// since BRO-5128; files still labelled 'british-theatre' (British Theatre Guide,
// britishtheatreguide.info, which prints no ratings) until the rebuild relabels
// them use it too, so only a page served from britishtheatre.com is read (BRO-5081).
function extractBritishTheatreScore(html) {
  if (_pageHost(html) !== 'britishtheatre.com') return { __skipGeneric: true };
  const head = html.slice(0, 120000);
  const m = head.match(/<p>\s*([1-5])\s+Stars?\s*<\/p>/i);
  if (!m) return { __skipGeneric: true };
  const n = Number(m[1]);
  return { originalScore: `${n}/5 stars`, normalizedScore: starsToNumeric(n, 5), source: 'britishtheatre-com-stars' };
}

// BRO-10410: Little London Whispers (a paid Substack) prints its rating only as asterisks after the show's
// name in the headline ("The Lives of Others ****", "London Theatre Review | Hay Fever ***"). The public
// part of the post is a plot teaser, so without the headline the scorer rejects it as "not a review".
// Out of five: Who's Afraid of Virginia Woolf, High Society and Shadowlands carry "*****".
const HEADLINE_ASTERISK_SOURCE = 'headline-asterisk-stars';
// What may stand before the show's name in a headline: a review label, or the section name the stored
// text starts with. Anything else ("Wild Cats ***" for Cats) is another title.
const HEADLINE_LABEL_RE = /^$|(?:^|\s)(?:review(?: for| in| is in)?|culture)$/;
const _headlineTitle = (t) => _decodeTitle(String(t || '').normalize('NFKD').replace(/\p{M}/gu, '').replace(/&(?:amp;)?(?!#?\w+;)/gi, ' and '));
function headlineAsteriskValues(heading, want, { minStars = 1, within = Infinity } = {}) {
  const out = [];
  if (/\\\*/.test(heading)) return out; // Markdown escapes, not a rating
  const re = /(?<!\*)(\*{1,5})(?![*\w])(?:[ \t\u00a0]*(½|1\/2)(?![\d/]))?/g; // no letter after: that opens emphasis
  let m;
  while ((m = re.exec(heading))) {
    // An earlier asterisk means emphasis ("Review: **Hay Fever**"); this run closes it.
    if (m.index > within || heading.slice(0, m.index).includes('*')) break;
    // On a line of its own it is a divider.
    if (m[1].length < minStars || /\n\s*$/.test(heading.slice(0, m.index))) continue;
    const before = _headlineTitle(heading.slice(0, m.index));
    if (before !== want && !before.endsWith(` ${want}`)) continue;
    if (!HEADLINE_LABEL_RE.test(before.slice(0, before.length - want.length).trim())) continue;
    out.push(m[1].length + (m[2] ? 0.5 : 0));
  }
  return out;
}
function extractHeadlineAsteriskStars(html, text, showTitle) {
  const want = _headlineTitle(showTitle);
  if (!want) return null;
  const { decodeHtmlEntities } = require('./text-cleaning');
  const headings = [...String(html || '').matchAll(/<(h1|title)\b[^>]*>([\s\S]*?)<\/\1>/gi)]
    .map((m) => decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' '));
  // The stored text opens with the same headline; past its first lines an asterisk is a footnote or a divider.
  // A lone "*" there is a footnote mark as often as a one-star verdict, so only a real heading may carry one.
  const values = new Set([...headings.flatMap((h) => headlineAsteriskValues(h, want)),
    ...headlineAsteriskValues(String(text || ''), want, { minStars: 2, within: 250 })]);
  if (values.size !== 1) return null; // none, or two that disagree: never guess
  const n = [...values][0];
  if (n > 5) return null;
  return { originalScore: `${n}/5 stars`, normalizedScore: starsToNumeric(n, 5), source: HEADLINE_ASTERISK_SOURCE };
}

const OUTLET_EXTRACTORS = {
  // Outlets WITH explicit score formats
  'timeout': extractTimeOutScore,
  'time-out': extractTimeOutScore,
  'time-out-new-york': extractTimeOutScore,
  'timeoutny': extractTimeOutScore,
  'broadwayworld': extractBWWScore,
  'ew': extractEWScore,
  'entertainment-weekly': extractEWScore,
  'nysr': extractNYSRScore,
  'ny-stage-review': extractNYSRScore,
  'new-york-stage-review': extractNYSRScore,
  'nystagereview': extractNYSRScore,
  'guardian': extractGuardianScore,
  'the-guardian': extractGuardianScore,
  'nypost': extractNYPostScore,
  'ny-post': extractNYPostScore,
  'new-york-post': extractNYPostScore,
  'culturesauce': extractCultureSauceScore,
  'culture-sauce': extractCultureSauceScore,
  'nydailynews': noScoreExtractor,   // NYDN does not publish letter grades; extractGenericLetterGrade produced false positives
  'ny-daily-news': noScoreExtractor,
  'nydn': noScoreExtractor,

  // USA Today
  'usatoday': extractUSATodayScore,
  'usa-today': extractUSATodayScore,

  // UK outlets with star rating systems (/5 stars)
  'whatsonstage': extractUKStarRating,
  'whats-on-stage': extractUKStarRating,
  'thestage': extractUKStarRating,
  'the-stage': extractUKStarRating,
  'the-stage-uk': extractUKStarRating,
  'stage-uk': extractUKStarRating,
  'telegraph': extractUKStarRating,
  'the-telegraph': extractUKStarRating,
  'the-telegraph-uk': extractUKStarRating,
  'evening-standard': extractUKStarRating,
  'standard': extractUKStarRating,
  'the-independent': extractUKStarRating,
  'the-independent-uk': extractUKStarRating,
  'independent': extractUKStarRating,
  'the-times': extractTimesColumnStarRating,
  'the-times-uk': extractTimesColumnStarRating,
  'times-uk': extractTimesColumnStarRating,
  'the-times-clive-davis': extractTimesColumnStarRating,
  'financial-times': extractUKStarRating,
  'financial-times-uk': extractUKStarRating,
  'financialtimes': extractUKStarRating,
  'daily-mail': extractMailStarRating,
  'mail-on-sunday': extractMailStarRating, // BRO-5373 split
  'dailymail': extractMailStarRating,
  'the-arts-desk': extractUKStarRating,
  'artsdesk': extractUKStarRating,
  'musical-theatre-review': extractUKStarRating,
  'uktw': extractUKTWScore, // BRO-8633
  'london-theatre': extractLondonTheatreRating, // critic stars live in embedded page data, not the body (BRO-3139)
  'all-that-dazzles-uk': extractAllThatDazzlesScore,
  'all-that-dazzles': extractAllThatDazzlesScore,
  'london-box-office': extractLBOScore,
  'lbo': extractLBOScore,
  'everything-theatre': extractUKStarRating,
  'everything-theatre-uk': extractUKStarRating,
  'theatre-weekly': extractTheatreWeeklyScore,
  'theatre-bee-uk': extractUKStarRating,
  'radio-times': extractRadioTimesScore,
  'radiotimes': extractRadioTimesScore,
  'timeout-london': extractTimeOutScore,
  'i-newspaper': extractUKStarRating,
  'i-paper': extractUKStarRating,
  'the-express': extractUKStarRating,
  'express': extractUKStarRating,
  'cityam': extractUKStarRating,
  // BRO-5675: review files carry the registry id 'city-am'; 'cityam' alone never
  // matched them, so the weekly recollect exited "No extractor" for City A.M.
  'city-am': extractUKStarRating,
  'the-recs': extractRecsScore,
  'thereviewshub': extractReviewsHubScore,
  'the-reviews-hub': extractReviewsHubScore,
  'afridiziak-theatre-news': extractAfridiziak,
  'afridiziak': extractAfridiziak,
  'lost-in-theatreland': extractUKStarRating,
  'digital-journal': extractUKStarRating,
  'rollingstone': noScoreExtractor,    // RS theater reviews don't have star ratings
  'rolling-stone': noScoreExtractor,
  'british-theatre': extractBritishTheatreScore, // britishtheatre.com prints stars; britishtheatreguide.info does not
  'britishtheatrecom': extractBritishTheatreScore, // BRO-5128: BritishTheatre.com's own id since the split
  'britishtheatreguide': noScoreExtractor,
  'rolling-stone': noScoreExtractor,
  'theater-life': extractUKStarRating,
  'londontheatre1': noScoreExtractor,    // Same as london-theatre — no star ratings
  'sunday-times': extractTimesColumnStarRating,
  'the-scotsman': extractUKStarRating,
  'the-sun': extractUKStarRating,
  'express-uk': extractUKStarRating,
  'jks-theatre-scene': extractGenericLetterGrade,

  // One Minute Critic — star ratings ("X out of 5 stars")
  'one-minute-critic': extractOneMinuteCriticScore,
  '1-minute-critic': extractOneMinuteCriticScore,
  'oneminutecritic': extractOneMinuteCriticScore,
  '1minutecritic': extractOneMinuteCriticScore,

  'littlelondonwhispers': extractHeadlineAsteriskStars, // BRO-10410

  // Outlets WITHOUT explicit scores - return null to prevent false positives
  'variety': noScoreExtractor,
  'deadline': noScoreExtractor,
  'hollywood-reporter': noScoreExtractor,
  'thr': noScoreExtractor,
  'nytimes': noScoreExtractor,  // NYT uses Critics' Pick designation, not scores
  'nyt': noScoreExtractor,
  'vulture': noScoreExtractor,
  'wsj': noScoreExtractor,
  'wapo': noScoreExtractor,
  'washpost': noScoreExtractor,
  'washington-post': noScoreExtractor,
  'theatermania': noScoreExtractor,  // Uses "Must See" designation, not scores
  'dailybeast': noScoreExtractor,
  'daily-beast': noScoreExtractor,
  'broadwaynews': noScoreExtractor,
  'broadway-news': noScoreExtractor,
  'observer': extractObserverScore,
  'thewrap': noScoreExtractor,
  'the-wrap': noScoreExtractor,
  'theater-news-online': noScoreExtractor,  // Site-wide 4.6/5, not per-review ratings
  'theatre-news-online': noScoreExtractor,  // Variant spelling
  'front-row-center': noScoreExtractor,     // Unreliable score extraction
  'nytg': noScoreExtractor,                 // NYTG hacked/replaced with jewelry spam; "D" is diamond color grade
  'new-york-theatre-guide': noScoreExtractor,
  'newyorker': noScoreExtractor,            // New Yorker doesn't publish letter grades
  'new-yorker': noScoreExtractor,
  'nbcny': noScoreExtractor,               // Extracted "D" from page template, not a rating
  'wnbc': noScoreExtractor,
  'new-jersey-newsroom': noScoreExtractor,  // Extracted "D" from page template
  'new-jersey-news-room': noScoreExtractor,
  'cititour': noScoreExtractor,             // 0/5 from empty star widget
  'slantmagazine': noScoreExtractor,        // Theater reviews have no star ratings; film uses stars but theater doesn't
  'slant-magazine': noScoreExtractor,
};

// One printed rating: 1-5 star glyphs, contiguous or separated by spaces on the
// same line ("★★★☆☆", "★ ★ ★ ★ ☆", "★★ ★★★" from a wrapped run), with an
// optional half ("½" or "(★)") that may sit before the empty stars
// ("★★★½☆"). The old /[★☆]{3,5}/ missed every 1★/2★ verdict and every spaced
// run, so the harshest ratings were exactly the ones never stored (BRO-4838:
// Affluenza, Theatre and Tonic "★" scored 42). Separators stop at a line break
// so a rating and a decoration on the next line never merge. U+200D (ZWJ)
// pads some spaced runs in the corpus.
const STAR_GAP = '[ \\t\\u00a0\\u200d]*';
const STAR_GROUP_RE = new RegExp(
  `(?<![★☆])[★☆](?:${STAR_GAP}[★☆])*(?:${STAR_GAP}(?:½|\\(★\\))(?:${STAR_GAP}☆)*)?(?![★☆])`, 'g');
// The critic's own sign-off right after the stars marks the verdict line.
const SIGN_OFF_AFTER_STARS = /^\s*(?:written|reviewed)\s+by\b/i;
// "star rating: ★★", "Rating: ★", "Stars: ★★": a label right before the stars.
const RATING_LABEL_BEFORE_STARS = /\b(?:star\s+)?rating\s*:?\s*$|\bstars?\s*:\s*$/i;

/**
 * Every printed star rating in `text`, in order.
 * @param {string} text
 * @returns {Array<{index:number, raw:string, filled:number, total:number, isShortBareRun:boolean}>}
 *   filled may be fractional (3.5); total is 5 unless empty stars spell it out.
 *   Groups with no filled star or more than five glyphs are not ratings and are
 *   skipped. isShortBareRun marks a lone ★/★★ with no ☆ or half, which is also
 *   what a bullet or badge looks like.
 */
function findStarGroups(text) {
  const groups = [];
  for (const m of (text || '').matchAll(STAR_GROUP_RE)) {
    const raw = m[0];
    const half = /½|\(★\)/.test(raw) ? 0.5 : 0;
    const core = raw.replace(/½|\(★\)/, '');
    const full = (core.match(/★/g) || []).length;
    const empty = (core.match(/☆/g) || []).length;
    const glyphs = full + empty + (half ? 1 : 0);
    if (full === 0 || glyphs > 5) continue;
    groups.push({
      index: m.index,
      raw,
      filled: full + half,
      total: empty ? glyphs : 5,
      isShortBareRun: !empty && !half && full <= 2,
    });
  }
  return groups;
}

/** A group whose surrounding text says it is the critic's verdict. */
function hasRatingContext(text, g) {
  const after = text.slice(g.index + g.raw.length, g.index + g.raw.length + 40);
  const before = text.slice(Math.max(0, g.index - 30), g.index);
  return SIGN_OFF_AFTER_STARS.test(after) || RATING_LABEL_BEFORE_STARS.test(before);
}

// ---------------------------------------------------------------------------
// BRO-5223: page chrome around the review (a "More reviews" / "Related" rail,
// a headline list of other articles) carries star ratings for OTHER shows.
// Time Out's Orphans (2013) page ended with "Theater review: Well, I'll Let
// You Go (★★★★★) is a mourning glory" and the fallthrough stored 5/5 (100)
// for a 2/5 review. Two defences: narrow the scan to the review's own HTML
// element when one can be identified, and refuse groups whose label names
// some other title.
// ---------------------------------------------------------------------------

const HTML_ENTITY_MAP = { amp: '&', nbsp: ' ', lt: '<', gt: '>', quot: '"', apos: "'", starf: '★', star: '☆', bigstar: '★', frac12: '½', half: '½' };

function htmlFragmentToText(fragment) {
  return fragment
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => { const c = parseInt(h, 16); return c <= 0x10ffff ? String.fromCodePoint(c) : m; })
    .replace(/&#(\d+);/g, (m, d) => { const c = parseInt(d, 10); return c <= 0x10ffff ? String.fromCodePoint(c) : m; })
    .replace(/&([a-z0-9]+);/gi, (m, n) => (HTML_ENTITY_MAP[n.toLowerCase()] ?? m))
    .replace(/\s+/g, ' ')
    .trim();
}

/** Balanced [start, end) extent of the `tag` element whose open tag starts at `openIndex`. */
function elementExtent(html, tag, openIndex) {
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
  re.lastIndex = openIndex;
  let depth = 0;
  let m;
  while ((m = re.exec(html)) !== null) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return [openIndex, m.index + m[0].length];
  }
  return null; // unclosed: not a usable region
}

/**
 * The text the star fallthrough should scan. When `html` has an element that
 * holds the review body, scan only that element's text; otherwise `text`.
 *
 * An element counts as the review body only when its text is at least half
 * the length of `text` or contains the opening of `text`, so a related-show
 * <article> card ("<article><h3>Another Show</h3><p>★★★★☆</p></article>") is
 * never chosen just because it is an <article>. Preference: the <article>
 * holding the page's <h1> (keeps header stars that sit beside the headline),
 * then [itemprop=articleBody], then the longest qualifying <article>.
 *
 * @returns {string}
 */
function fallthroughReviewText(html, text) {
  if (!html || !text || !/<article\b|itemprop\s*=\s*["']?articleBody/i.test(html)) return text;
  const stripped = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, ' ');
  const normText = text.replace(/\s+/g, ' ').trim();
  const opening = normText.slice(0, 200);
  // A region longer than the text is not a narrowing of it.
  const holdsBody = (regionText) => regionText.length <= normText.length * 1.1
    && (regionText.length >= normText.length * 0.5 || (opening.length >= 40 && regionText.includes(opening)));

  const candidates = [];
  for (const m of stripped.matchAll(/<article\b[^>]*>/gi)) {
    const ext = elementExtent(stripped, 'article', m.index);
    if (!ext) continue;
    const fragment = stripped.slice(ext[0], ext[1]);
    candidates.push({ kind: /<h1\b/i.test(fragment) ? 'article-h1' : 'article', regionText: htmlFragmentToText(fragment) });
  }
  for (const m of stripped.matchAll(/<([a-z][a-z0-9]*)\b[^>]*\bitemprop\s*=\s*["']?articleBody\b[^>]*>/gi)) {
    const ext = elementExtent(stripped, m[1], m.index);
    if (!ext) continue;
    candidates.push({ kind: 'articleBody', regionText: htmlFragmentToText(stripped.slice(ext[0], ext[1])) });
  }
  const qualifying = candidates.filter(c => c.regionText && holdsBody(c.regionText));
  const pick = qualifying.find(c => c.kind === 'article-h1')
    || qualifying.find(c => c.kind === 'articleBody')
    || qualifying.sort((a, b) => b.regionText.length - a.regionText.length)[0];
  return pick ? pick.regionText : text;
}

// Section headings that open page chrome after the review ends.
const CHROME_SECTION_RE = /\b(?:more\s+(?:theat(?:er|re)\s+)?reviews|related\s+(?:articles|reviews|stories|posts|content|shows)|you\s+(?:may|might)\s+also\s+(?:like|enjoy)|recommended\s+(?:for\s+you|reading|reviews))\b/gi;
// "Theater review: Well, I'll Let You Go (" : an article headline.
const REVIEW_HEADLINE_BEFORE_STARS = /\breview\s*:\s*([^★☆]{1,100}?)[\s(\[:\-–—]*$/i;
// "Verdict ★★★★", "Our rating: ★★", "Score: ★★★★☆": the review's own verdict.
const VERDICT_LABEL_BEFORE_STARS = /\b(?:verdict|(?:our\s+|star\s+)?rating|score|stars?)\s*[:\-–—(]*\s*$/i;

/** A heading, not prose: capitalised, and at a line start or followed by a title (not "More reviews are coming"). */
function isChromeHeading(text, m) {
  if (!/^[A-Z]/.test(m[0])) return false;
  const prev = text.slice(Math.max(0, m.index - 2), m.index);
  if (m.index === 0 || /[\n\r|•·]\s*$/.test(prev)) return true;
  return /^\s*[:\-–—]?\s*['‘"“]?[A-Z0-9★☆]/.test(text.slice(m.index + m[0].length, m.index + m[0].length + 6));
}

/** True when a group has its own verdict context: the critic's sign-off after it or a Verdict/Rating/Score label before it. */
function hasOwnVerdictContext(text, g) {
  const after = text.slice(g.index + g.raw.length, g.index + g.raw.length + 40);
  const before = text.slice(Math.max(0, g.index - 30), g.index);
  return SIGN_OFF_AFTER_STARS.test(after) || VERDICT_LABEL_BEFORE_STARS.test(before);
}

/**
 * True only with positive evidence that a star group rates some OTHER show:
 *  - it follows a "More reviews" / "Related ..." / "You may also like"
 *    heading in the back half of the text (applies with or without a show
 *    title), or
 *  - this show's title is known and the label right before the stars is
 *    exactly another shows.json title that neither contains nor is
 *    contained in this one ("Cursed Child" still counts as Harry Potter and
 *    the Cursed Child). For a "Review: <title>" headline any known title
 *    counts; for a bare label the title must be 10+ characters, so a
 *    common-word title ("Summer", "The End", "Company") is never evidence.
 * A label that merely fails to match this show (a byline, a venue) is never
 * evidence, and a group with its own verdict context is always the review's.
 */
function isForeignStarGroup(text, g, prevGroupEnd, wantedTitle, normalizeLabel) {
  if (hasOwnVerdictContext(text, g)) return false;

  for (const m of text.matchAll(CHROME_SECTION_RE)) {
    if (m.index >= g.index) break;
    if (m.index >= text.length * 0.5 && isChromeHeading(text, m)) return true;
  }

  if (!wantedTitle) return false;
  const known = require('./known-show-titles').knownShowTitles();
  const isOtherShow = (label, minLength) => {
    const t = normalizeLabel(label);
    return !!t && t.length >= minLength && known.has(t) && !t.includes(wantedTitle) && !wantedTitle.includes(t);
  };
  const before = text.slice(Math.max(prevGroupEnd, g.index - 120), g.index);
  const headline = before.match(REVIEW_HEADLINE_BEFORE_STARS);
  if (headline) return isOtherShow(headline[1], 1);
  const tail = before.split(/[.!?|\n•·]\s/).pop().replace(/[\s(\[:\-–—]+$/, '');
  return isOtherShow(tail, 10);
}

/**
 * Main extraction function - tries outlet-specific extractor first,
 * then falls back to generic extractors
 *
 * @param {string} html - Raw HTML of the review page
 * @param {string} text - Extracted text content
 * @param {string} outletId - Normalized outlet ID
 * @param {string} [showTitle] - this review's show title, used to disambiguate
 *   combined multi-show roundup columns (see KNOWN_STAR_OUTLETS branch below)
 * @returns {object|null} - { originalScore, normalizedScore, source } or null
 */
function extractScore(html, text, outletId, showTitle) {
  // BRO-305: <style> blocks never carry a review's rating, but icon CSS can
  // carry star glyphs (inews.co.uk's Jetpack widget: content:"★★★★★"), which
  // the raw-HTML outlet-extractor pass below read as 5/5 on a ★★★ review.
  // Drop those glyphs up front so every extractor (raw and cleaned) is covered.
  html = stripRelatedReviewItems(stripOtherStoryStars(stripStyleStarGlyphs(html || ''))); // BRO-9708: nor do other stories' links and gallery captions
  text = stripRelatedReviewItems(text || ''); // BRO-10066: nor do the "Latest theatre reviews" items in the text
  outletId = (outletId || '').toLowerCase();

  // Clean HTML to avoid CSS/JS false positives
  const cleanedHtml = cleanHtmlForScoring(html);

  // BRO-4490: a multi-review column (FT) carries one verdict run per show.
  // Take this show's section's run, or nothing when the section can't be told
  // apart: a page-level rating (json-ld) or the first/last run would be a guess.
  const sectionScore = require('./multi-verdict-sections').multiVerdictScore(text, outletId, showTitle);
  if (sectionScore === null) return null;
  if (sectionScore) return { ...sectionScore, outlet: outletId };
  // BRO-10032: an Express / Scotsman / i page reviewing several shows: this show's own star, or none.
  const roundup = require('./roundup-page-star').roundupPageStar(html, text, outletId, showTitle);
  if (roundup !== undefined) return roundup && { ...roundup, outlet: outletId };

  // BRO-10468: La Voce's "***/***** (three stars out of five)", this show's own when the column rates several.
  const { ASTERISK_LINE_OUTLETS, asteriskStarLine } = require('./asterisk-star-lines');
  if (ASTERISK_LINE_OUTLETS.has(outletId)) {
    const line = asteriskStarLine(text, showTitle);
    if (line !== undefined) return line && { ...line, outlet: outletId };
  }

  // Try outlet-specific extractor first
  // Some outlets (Telegraph) have rating elements that cleanHtmlForScoring corrupts,
  // so try raw HTML first, then cleaned HTML as fallback
  if (OUTLET_EXTRACTORS[outletId]) {
    const result = OUTLET_EXTRACTORS[outletId](html, text, showTitle) || OUTLET_EXTRACTORS[outletId](cleanedHtml, text, showTitle);
    // Check for __skipGeneric marker (outlet explicitly doesn't have scores)
    if (result && result.__skipGeneric) {
      return null; // Don't use generic extractors for this outlet
    }
    if (result) {
      return { ...result, outlet: outletId };
    }
  }

  // Fallthrough for known star-rating outlets: try unicode star extraction
  // on text. This catches cases where stars are in the fullText but the outlet-
  // specific extractor (if any) only looks at HTML structure (JSON-LD, CSS
  // selectors, etc.) and missed them — OR the outlet has no extractor at all
  // (e.g., latimes, amny, chicagotribune — 10 US outlets added 2026-04-22).
  //
  // ANCHOR: critics publish ratings at the opening line or verdict line, not mid-body.
  // Middle-of-text star sequences are usually pull-quotes from other outlets, ad copy,
  // or decorative separators. Only trust stars in the first or last 15% of the text.
  // Pre-mortem (2026-04-22) flagged this as a P0 landmine for false positives.
  if (KNOWN_STAR_OUTLETS.has(outletId)) {
    // BRO-5223: scan the review's own element when the HTML has one, and drop
    // star groups that belong to page chrome or name another show.
    let scanText = fallthroughReviewText(html, text);
    let allGroups = findStarGroups(scanText);
    if (scanText !== text && allGroups.length === 0) {
      // The review element shows no stars (a header rating or verdict box
      // outside it, or stars drawn as icons). Fall back to the page text,
      // keeping header-position groups and groups with their own verdict
      // context: unlabelled chrome after the review stays excluded.
      scanText = text;
      allGroups = findStarGroups(text).filter(m => m.index <= text.length * 0.15 || hasOwnVerdictContext(text, m));
    }
    const { normalizeShowLabel } = require('./known-show-titles');
    const wantedTitle = showTitle ? normalizeShowLabel(showTitle) : '';
    const matches = allGroups.filter((m, i) => {
      const prevEnd = i > 0 ? allGroups[i - 1].index + allGroups[i - 1].raw.length : 0;
      return !isForeignStarGroup(scanText, m, prevEnd, wantedTitle, normalizeShowLabel);
    });
    if (matches.length > 0) {
      const text = scanText; // positions below are relative to the scanned text
      const len = text.length;
      const anchoredMatches = matches.filter(m => {
        const pos = m.index;
        if (pos <= len * 0.15 || pos >= len * 0.85) return true;
        // Trailing page chrome ("The Latest", related-post lists) can push the
        // verdict line out of the last 15% (Affluenza, Theatre and Tonic:
        // "★ Written by Bronagh" sat at 65%). A group immediately followed by
        // the review's own sign-off is the verdict wherever it falls.
        return SIGN_OFF_AFTER_STARS.test(text.slice(m.index + m.raw.length, m.index + m.raw.length + 40));
      });
      // A lone ★ or ★★ with no ☆ is also a bullet or badge ("★ Top pick"). On
      // its own it counts only with rating context (a "star rating:" label or
      // the critic's sign-off) and only as the text's sole star group; among
      // other groups it needs the show's name in front of it, like a roundup
      // entry (The Homecoming 2007: "Infinite Life ★★★★★ The Homecoming ★★").
      const soleTrusted = anchoredMatches.length === 1
        && (!anchoredMatches[0].isShortBareRun
          || (matches.length === 1 && hasRatingContext(text, anchoredMatches[0])));
      // 2+ anchored star groups = a combined multi-show roundup column with a
      // per-show rating list (e.g. Guardian "Star ratings (out of five):
      // Phaedra ***** Sylvia *** Standing at the Sky's Edge ****"). Blindly
      // taking the FIRST anchored group attaches the WRONG show's rating
      // whenever this review's show isn't first in the list — card #935
      // (sylvia-off-west-end-2026 got Phaedra's 5 stars, not its own 3).
      // Only trust a group whose immediately preceding text names THIS show;
      // otherwise abstain rather than guess.
      let anchoredMatch = null;
      if (soleTrusted) {
        anchoredMatch = anchoredMatches[0];
      } else if (anchoredMatches.length > 0 && showTitle) {
        if (wantedTitle) {
          // Bound each label window to the text BETWEEN this group and the
          // previous star group (any match, not just anchored ones) — a fixed
          // lookback bleeds across adjacent show names when a rating list packs
          // them tightly ("Phaedra ***** Sylvia *** Standing..."), making both
          // Sylvia's AND Phaedra's groups look "named" for Sylvia.
          const named = anchoredMatches.filter(m => {
            const idx = allGroups.indexOf(m);
            const segStart = idx > 0 ? allGroups[idx - 1].index + allGroups[idx - 1].raw.length : Math.max(0, m.index - 80);
            const before = text.slice(segStart, m.index);
            return normalizeShowLabel(before).includes(wantedTitle);
          });
          if (named.length === 1) anchoredMatch = named[0];
        }
      }
      if (anchoredMatch) {
        const { filled } = anchoredMatch;
        const beside = scaleAfter({ 0: anchoredMatch.raw, index: anchoredMatch.index, input: text });
        const total = beside === 4 && filled <= 4 ? 4 : anchoredMatch.total;
        const result = {
          originalScore: `${filled}/${total} stars`,
          normalizedScore: starsToNumeric(filled, total),
          source: 'unicode-stars-fallthrough',
          outlet: outletId
        };
        if (/☆/.test(text.slice(anchoredMatch.index, anchoredMatch.index + anchoredMatch.raw.length + 2)) || beside === 5) scaleShown.add(result);
        return onOutletScale(result, outletId);
      }
      // Found stars but all in middle 70% (likely pull-quote/ad), or 2+
      // anchored groups we couldn't attribute to this show — do not recover.
    }
  }

  // Generic extractors: ONLY use text (not HTML) to avoid CSS false positives.
  // Skip for KNOWN_STAR_OUTLETS — they already had an anchored attempt above; if
  // that didn't find anchored stars, unanchored generic extraction would defeat
  // the anchor guard. Only non-KNOWN outlets fall through here.
  if (!OUTLET_EXTRACTORS[outletId] && !KNOWN_STAR_OUTLETS.has(outletId)) {
    // Extract title/h1 text from HTML — many niche outlets put star ratings there
    // Title text is safe from CSS/JS false positives
    const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i);
    const h1Match = html.match(/<h1[^>]*>([^<]*)<\/h1>/i);
    const titleText = [titleMatch?.[1], h1Match?.[1], text].filter(Boolean).join(' ');

    // Try generic star rating - cleaned HTML + augmented text
    // cleanedHtml is safe (script/style removed) for word-star and unicode-star patterns

    // BRO-8633: a rating printed only as markup beside this show's <h1>. Runs before the
    // generic reader, which takes sidebar stars on such pages (UKTW page read as 3/5).
    const attrResult = publishesNoCriticRating(outletId) ? null : onOutletScale(extractTitleAdjacentStarAttr(html, showTitle), outletId);
    if (attrResult) {
      // A rating the critic wrote in the text outranks markup; when they disagree, guess neither.
      const textRating = onOutletScale(extractGenericStarRating('', titleText), outletId);
      if (textRating && textRating.normalizedScore !== attrResult.normalizedScore) return null;
      return { ...attrResult, outlet: outletId };
    }
    const starResult = extractGenericStarRating(cleanedHtml, titleText);
    if (starResult) {
      return { ...onOutletScale(starResult, outletId), outlet: outletId };
    }

    // Try generic letter grade - TEXT ONLY
    const gradeResult = extractGenericLetterGrade('', text);
    if (gradeResult) {
      return { ...gradeResult, outlet: outletId };
    }
  }

  return null;
}

/**
 * Extract NYT Critics' Pick designation
 * ONLY check HTML for structural indicators — never search review text,
 * because phrases like "critics pick up on" cause false positives.
 */
function extractNYTCriticsPick(html, text) {
  // Structured data: {"criticsPick": true} in JSON-LD
  if (html && /"criticsPick"\s*:\s*true/i.test(html)) return 'Critics_Pick';

  // NYT HTML markup: the Critics' Pick badge has specific class/element patterns
  if (html && /class="[^"]*critics?-?pick[^"]*"/i.test(html)) return 'Critics_Pick';
  if (html && /data-testid="[^"]*critics?-?pick[^"]*"/i.test(html)) return 'Critics_Pick';

  // The actual badge text as a standalone label (not in a sentence)
  // Requires apostrophe to avoid matching "critics pick up on..."
  if (html && />\s*Critic['\u2018\u2019]s\s+Pick\s*</i.test(html)) return 'Critics_Pick';

  // Fallback: check text content (BWW roundup excerpts, review body)
  // Matches "Critic's Pick" as a standalone designation phrase
  if (text && /\bCritic[''\u2019]s\s+Pick\b/i.test(text)) return 'Critics_Pick';

  return null;
}

/**
 * Extract TheaterMania "Must See" designation
 * Only check HTML for structural indicators, not review text.
 */
function extractTheaterManiaMustSee(html, _text) {
  if (!html) return null;

  // CSS class pattern
  if (/class="[^"]*must-see[^"]*"/i.test(html)) return 'Must_See';

  // Badge/label markup (standalone, not in sentence)
  if (/>\s*Must\s+See\s*</i.test(html)) return 'Must_See';

  return null;
}

/**
 * Extract designation (Critics_Pick, Must_See, Recommended, etc.)
 * Designations are ONLY extracted from HTML structure, never from review text.
 * Review text contains false positives like "critics pick up on" or "recommended reading".
 */
function extractDesignation(html, text, outletId) {
  outletId = (outletId || '').toLowerCase();

  // NYT Critics' Pick — HTML only
  if (['nytimes', 'nyt', 'new-york-times'].includes(outletId)) {
    const pick = extractNYTCriticsPick(html, text);
    if (pick) return pick;
  }

  // TheaterMania Must See — HTML only
  if (['theatermania', 'theater-mania'].includes(outletId)) {
    const mustSee = extractTheaterManiaMustSee(html, text);
    if (mustSee) return mustSee;
  }

  // No generic "Recommended" extraction — too many false positives.
  // Recommended designations should come from aggregator data (DTLI/BWW thumbs),
  // not from matching the word "recommended" in review text.

  return null;
}

// ===================================================
// SCORE-TO-BUCKET/THUMB CONVERTERS — canonical thresholds.
// Import these instead of hardcoding boundary values.
// ===================================================

function scoreToBucket(score) {
  if (score >= 83) return 'Rave';
  if (score >= 70) return 'Positive';
  if (score >= 55) return 'Mixed';
  if (score >= 35) return 'Negative';
  return 'Pan';
}

function scoreToThumb(score) {
  if (score >= 70) return 'Up';
  if (score >= 55) return 'Flat';
  return 'Down';
}

// Outlets that use outlet-verified originalScore sources (not ShowScore aggregator data).
// Used by getBestScore() to decide whether to trust originalScore at P0.5 vs P3b.
//
// Dead entries removed 2026-04-25 (ship-check P2 audit, verified 0/36420 files
// in private repo use them as scoreSource): 'meta-itemprop', 'guardian-json-ld',
// 'guardian-svg-stars', 'telegraph-svg', 'timeout-star-widget'. Never emitted
// by any extractor; safe to remove.
const OUTLET_VERIFIED_SOURCES = new Set([
  'page-rating-vote', // page-rating-policy.js SOURCE: two models agreed on what the outlet's own page prints (BRO-10182)
  'json-ld', 'guardian-api', 'guardian-star-svg',
  'wos-star-images', 'stage-star-svg',
  'telegraph-svg-stars', 'dailymail-rating-img', 'dailymail-css-stars', 'fivestar-widget',
  'star-class', 'unicode-stars', 'numeric-stars', 'original-star-rating',
  'timeout-svg-stars',
  // NOTE: lbo-star-rating removed — LBO is an aggregator (in AGGREGATOR_SCORE_SOURCES),
  // its ratings are third-party interpretations, not outlet-published scores.
  'express-star-count', 'standard-star-count', 'dailymail-star-count',
  'text-pattern-verified', 'bww-star-image',
  'theatre-weekly-star-image', 'radiotimes-page-json', 'radiotimes-svg-stars',
  // NOTE: lbo-css-stars removed — LBO is an aggregator (in AGGREGATOR_SCORE_SOURCES).
  'atd-emoji-stars',
  'text-pattern', 'css-stars', 'word-stars', 'star-rating',
  LONDON_THEATRE_PAGE_SOURCE, // BRO-3139
  UKTW_STARS_SOURCE, // BRO-8633
  TITLE_ADJACENT_STAR_SOURCE, // BRO-8633 class guard
  HEADLINE_ASTERISK_SOURCE, // BRO-10410
  'reviewshub-percentage', 'explicit-rating', 'afridiziak-star-image', 'manual-verified',
  'letter-grade', // EW and other outlets with letter grade systems
  // 1 Minute Critic — alt-text image rating + "N out of 5 stars" text
  'omc-alt-text', 'omc-star-rating',
]);

// Outlets known to publish their own star/letter/numeric ratings — shared between
// extractScore() (for unicode-star fallthrough) and getBestScore() (for aggregator
// relay + inline recovery). Single source of truth; adjudication-prompt.js imports
// from here (see scripts/lib/adjudication-prompt.js).
//
// Naming note: "STAR" is historical. Set also includes letter-grade outlets (ew)
// and numeric-rating outlets (rollingstone, time). What unifies them is that they
// publish a critic-authored rating, so aggregator-relayed scores are authoritative.
//
// DO NOT add new outlets here without verifying they actually publish ratings.
// Changes here affect aggregator-relayed score treatment in getBestScore() P0.5.
const KNOWN_STAR_OUTLETS = new Set([
  'timeout', 'timeout-london', 'guardian', 'telegraph', 'times-uk', 'sunday-times', 'standard',
  // NOTE: nysr (New York Stage Review) publishes unicode stars ★★★☆☆ at start of each review.
  'nysr',
  'independent', 'i-paper', 'financialtimes', 'daily-mail', 'mail-on-sunday', 'the-express',
  'artsdesk', 'thestage', 'whatsonstage',
  // NOTE: london-theatre REMOVED — confirmed they do not publish star ratings
  // NOTE: london-box-office REMOVED — LBO is an aggregator, not an outlet
  'metro', 'the-sun', 'digital-spy', 'radio-times',
  // BRO-5227: the registry's canonical ids. Review files carry these, so the
  // short forms above never matched them ('metro' is only an alias of
  // 'metro-uk'). metro-uk and sunday-express each have own-page star reads on
  // file (unicode-stars; deaf-republic json-ld 5/5); the Sunday Telegraph
  // prints the Telegraph's star ratings.
  'metro-uk', 'sunday-telegraph', 'sunday-express',
  // WE outlets with verified star ratings (added 2026-04-03)
  'all-that-dazzles-uk', 'musical-theatre-review',
  'west-end-wilma', 'west-end-best-friend', 'theatre-bee-uk',
  'tim-talks-theatre-uk', 'city-am', 'plays-international',
  'theatreandtonic', 'the-recs', 'broadwayworld',
  // Additional WE star outlets discovered during SERP expansion
  // NOTE: londontheatre1 REMOVED — has noScoreExtractor (same as london-theatre, no star ratings)
  'everything-theatre', 'thereviewshub',
  'shy-strange-manic', 'express-uk', 'theatre-weekly',
  // NYC outlet publishing its own star ratings (alt-text + "N out of 5 stars" text)
  'one-minute-critic',
  // --- US outlets (ported from adjudication-prompt.js 2026-04-22 to unify sources) ---
  // NOTE: nytimes NOT here — NYT uses Critic's Pick (binary), see DESIGNATION_OUTLETS.
  'observer', 'usatoday', 'nypost', 'nydailynews',
  'chicagotribune', 'chicago-sun-times', 'washpost',
  'san-francisco-chronicle', 'boston-globe', 'latimes', 'newsday', 'amny',
  'theatrely', 'curtainup',
  'ew', 'time', 'rollingstone',
]);

// Outlets whose published star rating (when extracted by a dedicated extractor)
// should be treated as ground truth by the scoring engine — adjudication and
// LLM-override paths must not overwrite them. Superset of KNOWN_STAR_OUTLETS;
// use this set (not KNOWN_STAR_OUTLETS) when you only need "outlet stars win"
// semantics without opting in to fullText inline-recovery or aggregator relay,
// both of which have known false-positive modes on some US outlets
// (e.g. nypost fullText can contain stray ★ from unrelated article blurbs).
const OUTLET_STAR_AUTHORITATIVE = new Set([
  ...KNOWN_STAR_OUTLETS,
  'nypost', 'ny-post', 'new-york-post',
]);

// Outlets ADJUDICATED to publish no critic rating of any kind. Every score path
// must consult this one set — audit and extractor drifted before, and the drift
// was the bug: check-score-integrity.js knew londontheatre.co.uk publishes no
// critic rating while llm-score-extractor's JSON-LD fast-path happily ingested
// that site's Show-Score AUDIENCE aggregate ("89/100", "96/100") into the P0
// originalScore slot. Result: the weekly P0 score-integrity gate failed 3
// consecutive weeks (2026-07-05 → 2026-07-19), which is why weekly-integrity
// showed "last success 27d ago" in the health digest.
//
// This is deliberately NOT derived from the noScoreExtractor marker in
// OUTLET_EXTRACTORS. That marker means "no dedicated HTML extractor", which is a
// different claim: 43 outlet aliases carry it, and londontheatre1 /
// front-row-center / slantmagazine among them DO publish real per-critic star
// ratings (66 corpus files hold genuine "4/5 stars" values sourced from their
// JSON-LD). Gating on the marker would silently destroy those.
//
// Adding an outlet here asserts you checked its site and it publishes no rating.
const NO_CRITIC_RATING_OUTLETS = new Set([
  // londontheatre.co.uk — text reviews only; its JSON-LD rating is a relayed
  // Show-Score audience aggregate (the page labels it "Show-Score Rating").
  'london-theatre',
]);

/**
 * True when this outlet publishes no critic rating.
 *
 * Resolves through normalizeOutlet() rather than matching the raw string: callers
 * do not reliably hand over a canonical id. extract-explicit-ratings.js passes
 * `data.outletId || data.outlet`, so the DISPLAY NAME "London Theatre" reaches
 * this gate whenever outletId is absent — an exact-match check would wave it
 * straight through and re-open the bug. normalizeOutlet maps "London Theatre",
 * "londontheatre-co-uk" and "london-theatre" all to 'london-theatre', while
 * keeping londontheatre1 (a different site, which DOES publish stars) distinct.
 *
 * Lazily required to avoid a load-order cycle with review-normalization.
 *
 * @param {string} outletId
 * @param {object} [data] the review-text file; when its originalScoreSource is the dedicated
 *   londontheatre.co.uk page-data source the outlet is NOT treated as rating-less for it.
 */
function publishesNoCriticRating(outletId, data) {
  if (!outletId) return false;
  // BRO-3139: a rating read from londontheatre.co.uk's own review-page data is the critic's
  // verdict, so a file carrying one is not a "no rating" leak. Callers that hold the file
  // pass it; the generic JSON-LD path (no data) keeps refusing the outlet.
  if (data && data.originalScoreSource === LONDON_THEATRE_PAGE_SOURCE) return false;
  const raw = String(outletId).toLowerCase().trim();
  if (NO_CRITIC_RATING_OUTLETS.has(raw)) return true;
  try {
    const { normalizeOutlet } = require('./review-normalization');
    return NO_CRITIC_RATING_OUTLETS.has(normalizeOutlet(outletId));
  } catch {
    return false; // resolver unavailable — raw check above already applied
  }
}

// Outlets whose extractor reads one specific host and skips the rest (outletId
// shared by a star-printing and a star-less site). Not in KNOWN_STAR_OUTLETS, so
// the generic glyph scan never runs for them (BRO-5081).
// british-theatre keeps the entry for files the rebuild has not relabelled to
// britishtheatrecom yet (BRO-5128). littlelondonwhispers reads its own headline only (BRO-10410).
const HOST_GATED_STAR_OUTLETS = new Set(['british-theatre', 'britishtheatrecom', 'littlelondonwhispers']);

module.exports = {
  stripRelatedReviewItems,
  extractScore,
  showTitleWants,
  countWord,
  dailyMailRatingSections,
  pickDailyMailRatingForShow,
  extractLeadEmojiStars,
  HOST_GATED_STAR_OUTLETS,
  extractObserverScore,
  extractBritishTheatreScore,
  extractDesignation,
  NO_CRITIC_RATING_OUTLETS,
  publishesNoCriticRating,
  LONDON_THEATRE_PAGE_SOURCE,
  extractLondonTheatreRating,
  extractUKTWScore,
  UKTW_STARS_SOURCE,
  extractTitleAdjacentStarAttr,
  TITLE_ADJACENT_STAR_SOURCE,
  extractHeadlineAsteriskStars,
  HEADLINE_ASTERISK_SOURCE,
  extractTimeOutScore,
  extractEWScore,
  extractNYSRScore,
  extractGuardianScore,
  extractNYPostScore,
  extractCultureSauceScore,
  extractGenericStarRating,
  isRelayedStarRating,
  extractGenericLetterGrade,
  extractUKStarRating,
  extractRecsScore,
  extractUSATodayScore,
  extractBWWScore,
  extractTheatreWeeklyScore,
  extractRadioTimesScore,
  extractLBOScore,
  extractAllThatDazzlesScore,
  extractNYTCriticsPick,
  extractTheaterManiaMustSee,
  LETTER_GRADES,
  BUCKET_SCORES,
  THUMB_SCORES,
  starsToNumeric,
  scoreToBucket,
  scoreToThumb,
  OUTLET_VERIFIED_SOURCES,
  KNOWN_STAR_OUTLETS,
  findStarGroups,
  hasConflictingStarGroups,
  OUTLET_STAR_AUTHORITATIVE,
  OUTLET_EXTRACTORS,
  EXTRACTOR_VERSION,
  stripOtherStoryStars
};
