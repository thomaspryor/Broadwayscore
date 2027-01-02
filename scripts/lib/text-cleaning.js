/**
 * Text Cleaning Module
 *
 * Centralized text cleaning for review data. Used by:
 * - gather-reviews.js (clean text before writing review files)
 * - collect-review-texts.js (clean scraped text before quality classification)
 * - rebuild-all-reviews.js (decode entities when building reviews.json)
 *
 * @module text-cleaning
 */

const { stripOutletTrailer, stripFourthWalshInfoBlock, trailerFixesEnabled } = require('./trailer-signatures');
const { stripScriptResidue } = require('./script-residue');
const { stripPageFurniture, pageFurnitureEnabled } = require('./page-furniture');

/**
 * Decode ALL HTML entities properly
 * Handles both numeric (&#8220;, &#x201C;) and named (&amp;, &rsquo;) entities.
 *
 * @param {string} text - Text with HTML entities
 * @returns {string} Text with entities decoded
 */
function decodeHtmlEntities(text) {
  if (!text) return text;
  return text
    // Numeric entities
    .replace(/&#(\d+);/g, (m, code) => { const c = parseInt(code, 10); return c <= 0x10ffff ? String.fromCodePoint(c) : m; })
    .replace(/&#x([0-9a-fA-F]+);/gi, (m, code) => { const c = parseInt(code, 16); return c <= 0x10ffff ? String.fromCodePoint(c) : m; })
    // Named entities - common ones
    .replace(/&quot;/gi, '"')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&rsquo;|&lsquo;/gi, "'")
    .replace(/&rdquo;|&ldquo;/gi, '"')
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&hellip;/gi, '...')
    .replace(/&auml;/g, 'ä')
    .replace(/&ouml;/g, 'ö')
    .replace(/&uuml;/g, 'ü')
    .replace(/&apos;/gi, "'")
    .replace(/&copy;/g, '©')
    .replace(/&reg;/g, '®')
    .replace(/&trade;/g, '™')
    .replace(/&euro;/g, '€')
    .replace(/&pound;/g, '£')
    .replace(/&iacute;/g, 'í')
    .replace(/&eacute;/g, 'é')
    .replace(/&oacute;/g, 'ó')
    .replace(/&aacute;/g, 'á')
    .replace(/&uacute;/g, 'ú')
    .replace(/&ntilde;/g, 'ñ')
    .replace(/&ccedil;/g, 'ç')
    // Grave + remaining diaeresis/circumflex accents. egrave/euml were missing,
    // so a value like "M&egrave;re" survived decode and kept tripping the
    // validate-data [html-entity] detector. Completed so the save-time guard in
    // review-file-writer.js can fully clean every entity that detector flags.
    .replace(/&agrave;/g, 'à')
    .replace(/&egrave;/g, 'è')
    .replace(/&igrave;/g, 'ì')
    .replace(/&ograve;/g, 'ò')
    .replace(/&ugrave;/g, 'ù')
    .replace(/&euml;/g, 'ë')
    .replace(/&iuml;/g, 'ï')
    .replace(/&yuml;/g, 'ÿ')
    .replace(/&acirc;/g, 'â')
    .replace(/&ecirc;/g, 'ê')
    .replace(/&icirc;/g, 'î')
    .replace(/&ocirc;/g, 'ô')
    .replace(/&ucirc;/g, 'û')
    .replace(/&atilde;/g, 'ã')
    .replace(/&otilde;/g, 'õ')
    .replace(/&aring;/g, 'å')
    .replace(/&oslash;/g, 'ø')
    .replace(/&aelig;/g, 'æ')
    .replace(/&szlig;/g, 'ß');
}

// ─── Shared display-field artifact detectors ─────────────────────────────────
// These are the canonical predicates for validate-data's [html-entity] (CHECK 5)
// and [jsonld-artifact] (CHECK 4) gates AND the save-time guards in
// review-file-writer.js. Detector and write-guard share ONE definition so they
// can't drift (CLAUDE.md §15), mirroring looksLikeUrlCriticName.

// True when a display string contains an undecoded HTML entity. Defined as
// "decodeHtmlEntities() would change this value" so the detector and the
// save-time guard can NEVER drift: a value is flagged iff the decoder can clean
// it (symmetry by construction — adding an entity to the decoder automatically
// extends the detector too). The `&` fast-path skips the decode for the ~99% of
// values that contain no entity at all.
function hasUndecodedHtmlEntities(value) {
  if (typeof value !== 'string' || value.indexOf('&') === -1) return false;
  return decodeHtmlEntities(value) !== value;
}

// True when a display string carries JSON-LD / structured-data markers — the
// scraper grabbed schema.org markup instead of a real pull-quote/excerpt.
const JSONLD_ARTIFACT_RE = /@type|@context|schema\.org|"@id"|itemReviewed|reviewBody/i;
function hasJsonLdArtifact(value) {
  return typeof value === 'string' && JSONLD_ARTIFACT_RE.test(value);
}

// Junk patterns to strip from end of reviews (newsletter promos, login prompts, site footers)
const TRAILING_JUNK_PATTERNS = [
  // TheaterMania newsletter promos
  /\s*Get the latest news, discounts and updates on theater and shows by signing up for TheaterMania.*$/is,
  /\s*TheaterMania&#039;s newsletter today!.*$/is,
  // BroadwayNews login prompts
  /\s*Already have an account\?\s*(Sign in|Log in).*$/is,
  // amNY "Read more" promos
  // On a body saved as one line the critic carries on after the link's headline: only a link-sized
  // rest is a promo, unless a share bar follows it (BRO-10419).
  /\s*Read more:\s*(?:[^\n]{1,300}|[^\n]{0,300}?\bFacebook\s+Twitter\b[^\n]*)$/i,
  // Vulture/NY Mag signup junk
  /\s*This email will be used to sign into all New York sites.*$/is,
  /\s*By submitting your email, you agree to our Terms and Privacy Policy.*$/is,
  /\s*Password must be at least 8 characters.*$/is,
  /\s*You're in!\s*As part of your account.*$/is,
  /\s*which you can opt out of anytime\.\s*$/i,
  /\s*occasional updates and offers from New York.*$/is,
  // Generic newsletter/promo junk
  /\s*Sign up for our newsletter.*$/is,
  /\s*Subscribe to our newsletter.*$/is,
  // Site footers
  /\s*About Us\s*\|\s*Editorial Guidelines\s*\|\s*Contact Us.*$/is,
  /\s*Share full article\d*Related Content.*$/is,
  /\s*Copyright\s*©?\s*\d{4}.*$/is,
  /\s*All rights reserved\.?\s*$/i,
  /\s*Excerpts and links to the content may be used.*$/is,
  // NYT bio junk
  /\s*is the chief theater critic for The Times\..*$/is,
  /\s*is a theater critic for The Times\..*$/is,

  // === Outlet-specific patterns (added Feb 2026) ===

  // EW: image tags, srcsets, "Related Articles/Content" blocks
  /\s*<img\b[^>]*>.*$/is,
  /\s*srcset\s*=\s*"[^"]*".*$/is,
  /\s*Related\s+(Articles?|Content)\s*[\n\r].*$/is,

  // BWW: paywall text
  /\s*Get Access To Every Broadway Story.*$/is,
  /\s*Unlock access to every one of our articles.*$/is,

  // Variety: interstitials
  /\s*Related Stories\s*[\n\r].*$/is,
  /\s*Popular on Variety\s*[\n\r].*$/is,
  /\s*More From Our Brands\s*[\n\r].*$/is,

  // BroadwayNews: site navigation junk (JS-rendered content)
  /\s*Broadway News\s*Menu\s*Close.*$/is,
  /\s*Broadway Briefing.*$/is,

  // The Times UK: paywall prefix
  /^We haven't been able to take payment.*?(?=\b[A-Z][a-z])/s,

  // === Time Out New York: newsletter subscription forms ===
  // Leading junk: repeated newsletter signup blocks (appear 3+ times at top of scraped pages)
  /^Thanks for subscribing!.*?inbox soon!\s*/is,
  /^The best of New York straight to your inbox\s*/i,
  /^By entering your email address you agree to our Terms of Use and Privacy Policy[^\n]*\n?\s*/i,
  /^Déjà vu! We already have this email\. Try another\?\s*/i,
  /^Our newsletter hand-delivers the best bits[^\n]*\n?\s*/i,
  /^Sign up to unlock our digital magazines[^\n]*\n?\s*/i,
  /^Sign up to our newsletter[^\n]*\n?\s*/i,
  /^An email you['\u2018\u2019]ll actually love\s*/i,
  /^Broadway review by [A-Z][a-z]+ [A-Z][a-z]+\s*/,
  // Time Out show metadata lines (ratings, categories, venue info)
  /^\d+ out of \d+ stars\s*/,
  /^Theater,?\s*Musicals?\s*$/m,
  /^Musicals?,?\s*Theater\s*$/m,
  /^Open run\s*/i,
  /^Recommended\s*/,
  // Trailing junk: signup form remnants that appear at end of scraped text
  /\s*(?:By entering your email address you agree to our|Thanks for subscribing).*$/is,
  // Trailing junk: social media follow links and event details
  /\s*(?:Follow|FOLLOW)\s+\w[\w\s]+[Oo][Nn]\s+(?:Twitter|TWITTER|twitter):.*$/s, // capital only: "strangers follow Anna on Twitter: ..." is prose (BRO-10419)
  /\s*TwitterPinterestEmail.*$/is,
  /\s*DetailsEvent website:.*$/is,
  // Trailing junk: footer navigation
  /\s*Been there, done that\? Think again, my friend\..*$/is,
  /\s*Discover Time Out original video.*$/is,
  /\s*Back to Top\s*Close\s*Get us in your inbox.*$/is,
  /\s*tiktokfacebooktwitteryoutube\s*About us.*$/is,
  /\s*An email you['\u2018\u2019]ll actually love.*$/is,

  // === Chicago Tribune: social sharing junk ===
  /^Things To Do Theater (?:Review|Critic's Notebook): /,
  /^Share this:\s*/,
  /^Click to share on (?:Facebook|Bluesky|X|print) \(Opens in new window\)\s*(?:Facebook|Bluesky|X|print)\s*/,

  // === IndieWire / Penske Media boilerplate ===
  /^IndieWire is a part of Penske Media Corporation\.\s*©\s*\d{4}[^.]*\.\s*All Rights Reserved\.\s*/i,

  // === Generic corporate boilerplate at start of text ===
  /^©\s*\d{4}\s+[A-Z][\w\s,]+(?:LLC|Inc|Corp|Ltd|Media|Entertainment)[^.]*\.\s*All Rights Reserved\.\s*/i,

  // === WSJ: article navigation sidebar content + paywall prompts ===
  /\s*Article viewed icon.*$/is,
  /\s*Read\d+\s*hours?\s*ago\s*\|.*$/is,
  /\s*Recommended\s*Videos?\s*Advertisement.*$/is,
  /\s*[Cc]ancel your subscription at anytime.*$/is,
  /\s*[Pp]lease click confirm to resume now.*$/is,

  // === Financial Times: footer terms ===
  /\s*['\u2018\u2019]Financial Times['\u2018\u2019].*?trademarks.*$/is,
  /\s*Privacy policy\s*\|\s*Terms\s*\|\s*Copyright.*$/is,

  // === NY Sun: newsletter CTA ===
  /\s*ILLUMINATE\s+(?:your\s+world|YOUR\s+WORLD).*$/is,

  // === Condé Nast (New Yorker, Vogue, etc.) ===
  /\s*may not be reproduced.*?Cond[eé] Nast.*$/is,

  // === Blogspot: CSS/HTML remnants ===
  /\s*mso-[\w-]+:[^}]+\}\s*-*>?\s*$/is,
  /\s*div\.WordSection\d+\s*\{.*$/is,

  // === Talkin' Broadway: site navigation ===
  /\s*<p\s+class\s*=\s*(["'])social-title\1\s*$/i,
  /\s*Broadway show merchandise.*$/is,
  /\s*Off-Broadway Reviews.*Share:?\s*$/is,

  // === uinterview.com: venue promo ===
  // A venue follows, so a capital: "everyone is now playing at the level ..." is the critic (BRO-10419).
  /\s*[A-Za-z]{2,}\s+(?:IS\s+NOW\s+PLAYING\s+AT\s+THE|[Ii]s\s+[Nn]ow\s+[Pp]laying\s+[Aa]t\s+[Tt]he)\s+(?=[A-Z]).*$/s,

  // === Generic: slideshow promos ===
  /\s*\d+\s+CELEBRITIES\s+WHO\s+DIED.*$/is,

  // === Timeout: show metadata at end of reviews ===
  /\s*See complete event information\s*$/is,
  /\s*\d+hrs?\s+\d+mins?\.\s+(?:One|No)\s+intermission\.?\s*$/is,

  // === Newsday: unrelated article links appended to review text ===
  /\s*Advertising Opportunities\s*\|\s*FAQ\s*\|\s*Sitemap.*$/is,

  // === Observer: ad blocker message ===
  /\s*But advertising revenue helps support our journalism\.\s*To read our full stories.*$/is,
  /\s*Click the AdBlock button on your browser.*$/is,

  // === Time Out: contentpass ad-removal promo ===
  /\s*Pay to remove ads with contentpass.*$/is,
  /\s*Access Time Out and over \d+ other websites.*$/is,
  /\s*Already have a contentpass account\?.*$/is,
  /\s*More information about our ads.*$/is,

  // === Chelsea Community News: donation CTA ===
  /\s*Our Promise:\s*Never a paywall.*$/is,
  /\s*With that in mind, if circumstances allow.*$/is,

  // === Generic: trailing paywall/subscription junk ===
  /\s*(?:Subscribe|Sign up)\s+(?:now|today)\s+(?:to|for)\s+(?:continue|read|access|unlock).*$/is,
  // Capital B only: "... wants to become a member of the KGB" is the plot (BRO-10419).
  /\s*(?:Become [Aa]|BECOME A) (?:[Mm]ember|[Ss]ubscriber|MEMBER|SUBSCRIBER).*$/s,
  /\s*Already a (?:member|subscriber)\?.*$/is,

  // === nyt-theater WordPress sidebar ===
  /\s*Most Popular Posts[\s\S]*$/is,
  /\s*New York Theater Archives[\s\S]*$/is,

  // === nytg (New York Theatre Guide) ticket page boilerplate ===
  /\s*Frequently asked questions\s*Where is[\s\S]*$/is,
];

const NYT_OPINION_TEASER_OPENERS = [
  '(?:A |In )?Room for Debate(?: forum\\b|:|,| asks)', 'New York City[\'’]s top public schools must become',
  'Billions of dollars have poured into the continent', 'We are all impatient to see an end to the fighting in Libya',
  'Why do physicists have to be so churlish', 'Connect with The New York Times on Facebook\\.',
  'Bringing back the Deutsche mark', 'Even though we rarely ask outright [“"\']what are you thankful for',
  'The success of two recent films should put to rest', 'Israel[\'’]s eviction of Palestinians in Sheik Jarrah',
  'The loss of native vegetation across the United States', 'A novel, nonprofit supermarket sets up shop',
  'If we are the [“"]authors[”"] of our dreams', 'How a man with a gun convinced Virginia',
  'How spending and tax expenditures can be reduced', 'When we can sequence 20,000 genes',
  'Would basketball be a better game with less dunking', 'At Davos, some still want governments',
  'An Alabama case shows why federal enforcement', 'Ramesh Ponnuru and Yuval Levin on why',
  'Richard White on why high-speed rail',
];
// Every paragraph after the opener must be a one-liner too, so prose that quotes one of these is never cut.
// The lookbehind starts the match once per blank run, so a page full of empty lines stays fast.
const NYT_OPINION_TEASER_TAIL_RE = new RegExp(`(?<=\\S)(?=[^\\S\\n]*\\n[^\\S\\n]*\\n)\\s+(?:${NYT_OPINION_TEASER_OPENERS.join('|')})[^\\n]{0,220}(?:\\n\\s*\\n[^\\n]{1,260}){0,3}\\s*$`);

// Site footers that follow the article on one outlet (BRO-5859). Also in
// HIGH_CONFIDENCE_JUNK_PATTERNS; stripSiteChrome applies only these.
const SITE_FOOTER_PATTERNS = [
  // stageandcinema.com share bar, comment form and donate box
  /\s*Share on Facebook\s+(?:𝕏\s+)?Share on X[\s\S]*SUPPORT STAGE & CINEMA\s+DONATE\s*$/i,
  // variety.com page footer after the article (BRO-9650)
  /\s*A Variety and iHeartRadio Podcast\s+Variety The Business of Entertainment\s*$/,
  // nytimes.com Opinion teasers saved under 2002-2013 reviews (BRO-10558): one to four one-line paragraphs about the day
  // the page was saved (Libya, school budgets). Each opener below ends reviews of two or more unrelated shows.
  NYT_OPINION_TEASER_TAIL_RE,
];

// High-confidence patterns — definitively junk, bypass back-half guard.
// These use [\s\S]*$ to consume everything after the anchor.
const HIGH_CONFIDENCE_JUNK_PATTERNS = [
  // nyt-theater WordPress sidebar
  /\s*Most Popular Posts[\s\S]*$/is,
  /\s*New York Theater Archives[\s\S]*$/is,
  // nytg ticket/FAQ pages
  /\s*Frequently asked questions\s*Where is[\s\S]*$/is,
  /\s*Get directions\s*(?:\||View map)[\s\S]*$/is,
  // Generic WordPress sidebar widgets
  /\s*CategoriesCategories[\s\S]*$/is,
  /\s*Theater blogroll[\s\S]*$/is,
  // washingtonpost.com comment-count + "The 7" newsletter footer (task #876,
  // confirmed live on masquerade-2025 / the-wiz-2024 recoveries — without
  // this the trailing footer makes detectTruncationSignals() misclassify a
  // complete review as truncated).
  /\s*\d+\s*Comments\s*NEWSLETTER\s*WEEKDAYS\s*The 7[\s\S]*$/i,
  // londontheatre.co.uk / newyorktheatreguide.com (one platform): after the
  // review and its FAQ comes "Originally published on <Mon D, YYYY HH:MM>",
  // then the booking calendar, "Latest News" and "Related articles", which name
  // a dozen other shows. assessTextQuality read that as a multi-show page and
  // the Tru London Theatre review was never scored (BRO-4430).
  /\s*Originally published on [A-Z][a-z]{2,8}\.? \d{1,2}, \d{4}[\s\S]*$/,
  ...SITE_FOOTER_PATTERNS,
];

// Site navigation menus captured AHEAD of the article by fallback fetchers
// (BRO-5859). Each pattern is anchored at the start and ends where the article
// begins, so only the menu goes. Stage and Cinema's menu is one flat line
// ("Home Contact Us Areas We Cover Categories ... Technology Virtual").
const LEADING_SITE_NAV_PATTERNS = [
  // nytimes.com notice shown without JavaScript, on saved 2005-2006 review pages (BRO-10558): the scoring models read
  // it as an error page and refused the whole review.
  /^Why does this page look this way\?\s+It appears that your Web browser has disabled JavaScript[\s\S]{0,420}?headlines in today['’]s New York Times\.\s*/,
  /^Home Contact Us Areas We Cover Categories\b[\s\S]{0,800}?\bTechnology\s+Virtual\s+/,
  // Breadcrumb trail: "Home » Reviews » ", "Home / Reviews / ", "Home › London Theatre Tickets › "
  /^Home\s*([»›\/])\s*(?:[A-Z][\w&'’. -]{0,40}?\s*\1\s*){1,6}/,
  // "Search" followed only by blank lines (Vulture, Time Out page chrome)
  /^Search[^\S\n]*\n(?:[^\S\n]*\n)+/,
  // Time Out location breadcrumb: "Worldwide\n icon-chevron-right\n North America\n icon-chevron-right ... The Lehman Trilogy\n" (BRO-5875)
  /^(?:[^\S\n]*[A-Za-z][^\n]{0,60}\n\s*icon-chevron-right\s*){2,8}[^\n]{1,80}\n/,
  // Duke Chronicle (and sister college-paper CMS) search drawer: "Toggle Search ... Need more options? Try advanced search." (BRO-5875)
  /^Toggle Search\b[\s\S]{0,600}?Need more options\? Try advanced search\.\s*/,
  // Variety mega-menu captured ahead of the review (BRO-9650): "Variety Plus Icon Click to expand the Mega Menu ...
  // Read Next: <headline> Home <Section> <Mon D, YYYY h:mmam PT> <Title> ..." ends at the dateline, the title follows.
  /^Variety\s+Plus Icon Click to expand the Mega Menu[\s\S]{0,1500}?\bHome\s+[A-Za-z&' ]{2,40}?\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},\s+\d{4}\s+\d{1,2}:\d{2}\s*[apAP][mM]\s+[A-Z]{2,4}\s+/,
];
const MENU_LINE_MAX = 40;
const MENU_MIN_LINES = 5;
// A byline/credit block ("By X", "Directed by Y") opening a review is article text, never menu (BRO-5875).
const CREDIT_LINE_RE = /^\s*(?:By|Directed by|Written by|Music by|Book by|Lyrics by|Choreograph(?:y|ed) by|Starring)\b/m;
const RATING_RE = /★|☆|\bout of (?:five|\d)\b|\b\d(?:\.\d)?\s*\/\s*(?:5|10)\b|\bstars?\b/i;

/**
 * Strip a site navigation menu from the start of scraped text (BRO-5859).
 * Known flat menus and breadcrumbs go by pattern. A multi-line menu that opens
 * with "Home" or "Menu" goes when its first MENU_MIN_LINES+ non-empty lines are
 * all short and unpunctuated; the cut stops at the first prose line and is
 * refused when the removed lines hold a rating (Time Out prints its stars in
 * the header) or more than half the text.
 */
function stripLeadingSiteNav(text) {
  if (!text || typeof text !== 'string') return text;
  let cleaned = text;
  for (const re of LEADING_SITE_NAV_PATTERNS) {
    const m = cleaned.match(re);
    if (m && m[0].length < cleaned.length * 0.5) cleaned = cleaned.slice(m[0].length);
  }
  if (/^(?:Home|Menu)[^\S\n]*\n/.test(cleaned)) {
    const lines = cleaned.split('\n');
    let navLines = 0;
    let cut = -1;
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].trim();
      if (!t) continue;
      if (t.length > MENU_LINE_MAX || (/[.!?]/.test(t) && t.split(/\s+/).length >= 4)) { cut = i; break; }
      navLines++;
    }
    if (cut > 0 && navLines >= MENU_MIN_LINES) {
      // A byline/credit line ends the menu: keep it and everything after (BRO-5875).
      // A credit line inside the first MENU_MIN_LINES lines means this is a credit block, not a menu.
      const creditAt = lines.slice(0, cut).findIndex((l) => CREDIT_LINE_RE.test(l));
      if (creditAt >= 0 && creditAt < MENU_MIN_LINES) cut = -1;
      else if (creditAt >= 0) cut = creditAt;
    }
    if (cut > 0 && navLines >= MENU_MIN_LINES) {
      const removed = lines.slice(0, cut).join('\n');
      if (!RATING_RE.test(removed) && removed.length < cleaned.length * 0.5) {
        cleaned = lines.slice(cut).join('\n');
      }
    }
  }
  return cleaned === text ? text : cleaned.trim();
}

/**
 * Leading site nav plus the SITE_FOOTER_PATTERNS footers, nothing else: the
 * repair for stored texts (scripts/strip-leading-site-nav.js), which must not
 * pick up every other stripTrailingJunk rule at the same time.
 */
function stripSiteChrome(text) {
  if (!text || typeof text !== 'string') return text;
  let cleaned = stripLeadingSiteNav(text);
  for (const re of SITE_FOOTER_PATTERNS) {
    const m = cleaned.match(re);
    if (m && m.index > cleaned.length * 0.5) cleaned = cleaned.slice(0, m.index).trim();
  }
  return cleaned;
}

/**
 * Strip trailing junk (newsletter promos, login prompts, site footers) from review text.
 * Also strips known leading junk (e.g., The Times UK paywall prefix).
 * Runs iteratively until no more patterns match.
 *
 * Guards (ported from text-quality.js) prevent catastrophic text destruction:
 *   - Back-half guard: only strip if match is in the last 40% of current text
 *   - Minimum-remaining guard: at least 200 chars (or 15% of original) must survive
 *   - High-confidence patterns bypass back-half guard (lower min-remaining threshold)
 *
 * @param {string} text - Review text to clean
 * @param {string} [outletId] - registry outlet id; enables the outlet-scoped
 *   page trailers in trailer-signatures.js (one-minute-critic related-post
 *   headlines). The thefourthwalsh footer is unique to that site, so it goes
 *   for any outlet.
 * @returns {string} Cleaned text
 */
function stripTrailingJunk(text, outletId) {
  if (!text) return text;
  // Page JavaScript / CSS saved as article text (BRO-9639): cut before any other rule reads it as prose.
  text = stripScriptResidue(text);
  // Preserve the Stage footer anchors until its outlet-specific cleaner runs.
  if (outletId === 'thestage' && trailerFixesEnabled()) text = stripOutletTrailer(text, outletId);
  // Furniture first: a mid-article "Related Stories" run removed as a block
  // can no longer anchor the cut-to-end Related Stories pattern below and
  // take the rest of the review with it (BRO-7171 Stage 5).
  // Tail-guarded first so the cut-to-end patterns still see their trailing
  // anchors; the full pass after the core takes what they leave.
  const cleaned = stripTrailingJunkCore(stripPageFurniture(text, { tailGuard: true }));
  // Unlike tiering, this result is SAVED to review files, so the kill switch must cover it.
  if (!trailerFixesEnabled()) return cleaned;
  return stripOutletTrailer(stripFourthWalshInfoBlock(stripPageFurniture(cleaned, { anchors: false })), outletId);
}

function stripTrailingJunkCore(text) {
  let cleaned = stripLeadingSiteNav(text);
  const originalLength = text.length;
  const minRemaining = Math.max(200, originalLength * 0.15);
  const minRemainingHighConf = Math.max(100, originalLength * 0.10);

  // Pass 1: High-confidence patterns — no back-half guard, lower min-remaining
  for (const pattern of HIGH_CONFIDENCE_JUNK_PATTERNS) {
    const match = cleaned.match(pattern);
    if (!match) continue;
    if (match.index < minRemainingHighConf) continue;

    const before = cleaned;
    cleaned = cleaned.replace(pattern, '').trim();
    if (cleaned !== before) break; // Re-evaluate from shorter text
  }

  // Pass 2: Regular patterns — with back-half guard and standard min-remaining
  let changed = true;
  while (changed) {
    changed = false;
    for (const pattern of TRAILING_JUNK_PATTERNS) {
      // Leading patterns (^ anchored, e.g., Times UK paywall prefix) bypass position guards
      if (pattern.source.startsWith('^')) {
        const before = cleaned;
        cleaned = cleaned.replace(pattern, '').trim();
        if (cleaned !== before) changed = true;
        continue;
      }

      // Find where the pattern matches
      const match = cleaned.match(pattern);
      if (!match) continue;

      // Back-half guard: only strip if match is in the last 40% of current text.
      // Prevents keywords like "Copyright" in page headers from eating the review.
      if (match.index < cleaned.length * 0.6) continue;

      // Minimum-remaining guard: don't strip if too little text would remain.
      if (match.index < minRemaining) continue;

      const before = cleaned;
      cleaned = cleaned.replace(pattern, '').trim();
      if (cleaned !== before) changed = true;
    }
  }
  return cleaned;
}

/**
 * Strip a raw leading HTML tag left behind when the article's first child is
 * an image (e.g. a WordPress star-rating graphic) and the extractor's
 * HTML-to-text pass didn't convert it. Found in Theatre Weekly's Dog Man
 * review (BRO-4154 punctuation-bug recovery, 2026-09-25): fullText started
 * with a full `<img ... srcset="...">` tag before any review prose. Only
 * strips void tags that never wrap real prose (img/source/br/meta/link) and
 * <picture> wrappers, so genuine text starting with "<" is untouched. Runs
 * BEFORE entity decoding so prose that begins with an escaped "&lt;img&gt;"
 * is never mistaken for markup.
 *
 * @param {string} text
 * @returns {string}
 */
function stripLeadingHtmlArtifacts(text) {
  if (!text) return text;
  let out = text;
  for (let i = 0; i < 8; i++) {
    // Void/self-closing image tags, plus open/close of <picture>, which only
    // wraps <source>/<img>. <figure> is NOT stripped: it can carry a
    // <figcaption> that would be left dangling.
    // Quoted attribute values may contain '>' (alt="5 > 3 stars"); the
    // length cap keeps a stray '<img' in prose from eating a paragraph.
    const next = out.replace(/^\s*(?:<(?:img|source|br|meta|link)\b(?:"[^"]*"|'[^']*'|[^>"']){0,4000}>|<\/?picture\b[^>]{0,200}>)\s*/i, '');
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * Strip leading navigation junk from scraped review text.
 * Many sites (TheWrap, BroadwayNews, NY Daily News, Chicago Tribune) include
 * "Skip to content" followed by site navigation menus, whitespace, and other
 * non-review content at the start of scraped text.
 *
 * Detects "Skip to content" / "Skip to main" at the start, then finds the first
 * substantial content line (>60 chars with sentence punctuation) and strips
 * everything before it.
 *
 * @param {string} text - Text that may start with navigation junk
 * @returns {string} Text with leading navigation stripped
 */
function stripLeadingNavigation(text) {
  if (!text) return text;

  // Check first 150 chars for "Skip to content/main" (may be preceded by event schedules etc.)
  const head = text.substring(0, 150);
  const skipMatch = head.match(/skip\s+to\s+(content|main)/i);
  if (!skipMatch) return text;

  // Cut everything before and including the "Skip to..." marker
  const markerEnd = text.indexOf(skipMatch[0]) + skipMatch[0].length;
  let cleaned = text.substring(markerEnd);

  // Also strip any trailing "...or skip to search" continuation
  cleaned = cleaned.replace(/^[,\s]*or\s+skip\s+to\s+search\.?\s*/i, '');

  // Find the first substantial line (>60 chars with sentence punctuation)
  const lines = cleaned.split('\n');
  let cutLine = -1;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.length > 60 && /[.!?,'"]/.test(trimmed)) {
      cutLine = i;
      break;
    }
  }

  // If substantial content starts after line 0, strip preceding nav junk lines
  if (cutLine > 0) {
    cleaned = lines.slice(cutLine).join('\n').trim();
  } else {
    cleaned = cleaned.trim();
  }

  // Always return stripped text — let downstream classifiers handle short content.
  // Returning the original nav-polluted text causes false "complete" classifications.
  if (cleaned.length > 0) {
    return cleaned;
  }

  return text;
}

/**
 * Strip NYSR-style cross-reference lines that contain star ratings from other critics.
 * e.g., "[Read Steven Suskin's ★★★★☆ review here.]"
 * These contaminate star extraction if not removed.
 */
function stripCrossReferences(text) {
  if (!text) return text;
  return text
    .replace(/\[Read\s+[^\]]*?★[^\]]*?review[^\]]*?\]/gi, '')
    .replace(/Read\s+\w[^.]*?★+☆*[^.]*?review here\.?/gi, '');
}

// IAB TCF consent-layer text that some fetchers capture AHEAD of the article
// (WhatsOnStage's CMP: "Please note that your choices apply across all our
// subdomains..." followed by ~6,500 chars of purpose/vendor notices). The
// article follows the block, so the text is not garbage, but the content
// verifier reads only the first 2,500 chars and judged 78 such captures
// "junk, not a review" (BRO-4185 A). Stripped only when the text OPENS with a
// known consent-layer marker AND the block's closing sentence is found, so a
// review that merely mentions consent is never touched.
const CONSENT_LAYER_START_PATTERNS = [
  /your\s+choices\s+apply\s+across\s+all\s+our\s+subdomains/i,
  /we\s+and\s+our\s+partners\s+process\s+data\s+to\s+provide/i,
];
const CONSENT_LAYER_START_WINDOW = 600;
const CONSENT_LAYER_END_SCAN_LIMIT = 20000;
const CONSENT_LAYER_END_RE = /in\s+support\s+of\s+the\s+purposes\s+(?:explained|exposed)\s+in\s+this\s+notice\./gi;

function stripConsentLayerPrefix(text) {
  if (!text || typeof text !== 'string') return text;
  const head = text.slice(0, CONSENT_LAYER_START_WINDOW);
  if (!CONSENT_LAYER_START_PATTERNS.some(re => re.test(head))) return text;
  const endRe = new RegExp(CONSENT_LAYER_END_RE.source, CONSENT_LAYER_END_RE.flags);
  let lastEnd = -1;
  let m;
  while ((m = endRe.exec(text)) && m.index < CONSENT_LAYER_END_SCAN_LIMIT) {
    lastEnd = m.index + m[0].length;
  }
  if (lastEnd < 0) return text;
  return text.slice(lastEnd).trim();
}

/** True when stripConsentLayerPrefix would remove a consent-layer prefix. */
function hasStrippableConsentLayer(text) {
  return !!text && typeof text === 'string' && stripConsentLayerPrefix(text) !== text;
}

function cleanText(text, outletId) {
  if (!text) return text;

  let cleaned = text;

  // Step 1a: Strip a raw leading <img>/<picture>/<source> tag artifact —
  // before decoding, so an escaped "&lt;img&gt;" in prose is never touched.
  cleaned = stripLeadingHtmlArtifacts(cleaned);

  // Step 1: Decode HTML entities
  cleaned = decodeHtmlEntities(cleaned);

  // Step 1b: Strip a leading IAB consent-layer block (see stripConsentLayerPrefix)
  cleaned = stripConsentLayerPrefix(cleaned);

  // Step 2: Strip control characters (keep \n, \r, \t)
  cleaned = cleaned.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');

  // Step 2b: Strip leading navigation junk ("Skip to content" + nav menus)
  cleaned = stripLeadingNavigation(cleaned);

  // Step 3: Strip cross-reference lines (before whitespace collapse so we don't leave gaps)
  cleaned = stripCrossReferences(cleaned);

  // Step 3b: Strip inline photo credit lines (e.g., "Show Name | Photograph: Courtesy Photographer")
  // Limit prefix to 100 chars and suffix to 150 chars to avoid eating entire single-line texts
  cleaned = cleaned.replace(/^.{0,100}\|\s*Photograph:.{0,150}$/gm, '');

  // Step 3c: Strip embedded JavaScript blocks (Chicago Tribune Trinity Audio player, etc.)
  cleaned = cleaned.replace(/function\s+\w+\s*\([^)]*\)\s*\{[^}]*(?:\{[^}]*\}[^}]*)*\}/g, '');

  // Step 3d: Strip JSON-LD blocks (schema.org structured data that leaks into scraped text)
  cleaned = cleaned.replace(/\{[^{}]*"@context"\s*:\s*"https?:\/\/schema\.org"[^{}]*\}/g, '');

  // Step 3e: Strip the video.js modal-dialog boilerplate that leaks from player markup (BRO-4221)
  cleaned = cleaned.replace(/Beginning of dialog window\. Escape will cancel and close the window\.?/gi, '')
    .replace(/\bEnd of dialog window\.?/gi, '')
    .replace(/\bThis is a modal window\.?/gi, '')
    .replace(/\bThis modal can be closed by pressing the Escape key or activating the close button\.?/gi, '');

  // Stage footer anchors must be present when its bio is removed.
  if (outletId === 'thestage' && trailerFixesEnabled()) cleaned = stripOutletTrailer(cleaned, outletId);

  // Step 4: Collapse whitespace runs
  // Multiple spaces/tabs on same line → single space
  cleaned = cleaned.replace(/[^\S\n\r]+/g, ' ');
  if (pageFurnitureEnabled()) {
    // Whitespace-only lines (" \n \n \n" from DOM innerText) kept every
    // paragraph gap past the 3+ newline collapse below (BRO-7171 Stage 5).
    cleaned = cleaned.replace(/[^\S\n]+\n/g, '\n');
    // Step 4b: page furniture (share bars, related-story runs, comment and
    // ticket widgets, newsletter/paywall/donation lines, copyright lines,
    // repeated paragraphs): see page-furniture.js.
    cleaned = stripPageFurniture(cleaned, { tailGuard: true });
  }
  // 3+ consecutive newlines → 2 newlines (preserve paragraph breaks)
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n');

  // Step 5: Strip trailing/leading junk
  cleaned = stripTrailingJunk(cleaned, outletId);

  return cleaned.trim();
}

/**
 * BRO-8190: formatting tags an editor typed into a plain-text title arrive escaped. TheaterMania's "Review: In
 * &lt;I&gt;A View from the Bridge&lt;/I&gt;, Sam Rockwell Plays ..." decoded to a literal "<I>A View", which reads as the
 * word "ia", so the title was in neither headline nor slug and the first pass dropped the review. Formatting tags only.
 */
const TYPED_TAG_RE = /<\/?(?:i|em|b|strong|u|span|cite)(?:\s[^<>]*)?>/gi;
function stripTypedTags(text) { return String(text || '').replace(TYPED_TAG_RE, ''); }

module.exports = {
  stripTypedTags,
  decodeHtmlEntities,
  stripLeadingHtmlArtifacts,
  stripLeadingNavigation,
  stripTrailingJunk,
  stripLeadingSiteNav,
  stripSiteChrome,
  stripCrossReferences,
  cleanText,
  stripConsentLayerPrefix,
  hasStrippableConsentLayer,
  TRAILING_JUNK_PATTERNS,
  hasUndecodedHtmlEntities,
  hasJsonLdArtifact,
};
