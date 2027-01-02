/**
 * Content Quality Detection Module
 *
 * Detects garbage/invalid fullText content before scoring. This module provides
 * fast, heuristic-based detection of common scraping failures without requiring
 * API calls.
 *
 * @module content-quality
 */

const { buildShowTitleVariants, normalizeForMention, countVariant, findVariantSpans, textMentionsTitle, textMentionsShortTitle, textMentionsNumericTitle, countNumericTitleMentions, isNumericTitle, numericTitleHits } = require('./show-title-variants');
const { hasExcerpt: hasAnyExcerpt, getLongestExcerpt } = require('./excerpt-fields');
const { stripKnownTrailers, trailerFixesEnabled } = require('./trailer-signatures');
const { stripScriptResidue, countScriptMarkers } = require('./script-residue');
const { longerTitleSpans, insideSpan } = require('./title-containment');

/**
 * Patterns that indicate ad blocker messages
 * @type {RegExp[]}
 */
const AD_BLOCKER_PATTERNS = [
  /\bad\s*block(er)?/i,  // \b prevents "roadblock" substring FP (17 hits pre-fix)
  /we\s+(noticed|detected|see)\s+(you('re|r)?|that\s+you('re|r)?)\s+(using|have)/i,
  /turn\s+off\s+(your\s+)?ad\s*block/i,
  /whitelist\s+(this\s+)?(site|domain|our)/i,
  /disable\s+(your\s+)?ad\s*block/i,
  /advertising\s+revenue\s+helps/i,
  /please\s+(consider\s+)?disabling\s+(your\s+)?ad/i,
  /adblock\s+(plus\s+)?button/i,
];

/**
 * Patterns that indicate paywall/subscription prompts
 * @type {RegExp[]}
 */
const PAYWALL_PATTERNS = [
  /subscribe\s+to\s+(continue|read|access)/i,
  /sign\s+in\s+to\s+(continue|read|access|view)/i,
  /log\s+in\s+to\s+(continue|read|access|view)/i,
  // \b: "in case you remember only the Bee Gees" (Theater Pizzazz, BRO-6716) is prose, not a wall.
  /\bmembers?\s+only/i,
  // Require a qualifier after "subscriber(s)" — bare "Subscriber" appears in
  // WSJ nav chrome ("Subscriber Sign-In") and is not a paywall signal on its own.
  /subscribers?\s+(only|content|exclusive|access)/i,
  /premium\s+(content|article|access)/i,
  /create\s+(a\s+)?(free\s+)?account\s+to/i,
  /already\s+a\s+(member|subscriber)/i,
  /become\s+a\s+(member|subscriber)/i,
  /free\s+trial/i,
  /unlock\s+(this\s+)?(story|article|content)/i,
  // A standalone label can be a wall; the same words inside prose are ambiguous.
  /^[\t ]*exclusive[\t ]+(content|access)[\t ]*[.!]?[\t ]*$/im,
  // \b prevents "paywalling"/"paywalled" prose-metaphor FPs (BRO-4124: Vulture's
  // "the paywalling of everything" mid-review) while still matching the bare
  // word, e.g. "...full text behind paywall.)" — same technique as
  // AD_BLOCKER_PATTERNS::0's \bad\s*block(er)?/i fix for "roadblock".
  /\bpaywall\b/i,
  /continue\s+reading\s+(your\s+)?article\s+with\s+a/i,
  /with\s+a\s+\w+\s+subscription/i,
  // NYT bot-detection / JS-loader artifact appended after partial article text.
  // Observed 2026-04-24 across 44 stuck reviews where ensemble correctly rejected
  // the file (rejectionReason=garbage_text) but classifyContentTier marked it
  // 'complete' because the trailing chrome doesn't trigger any prior pattern.
  // The full NYT chrome is "We are having trouble retrieving the article content.
  // Please enable JavaScript in your browser settings. Thank you for your patience
  // while we verify access." The first line is the most distinctive.
  // DUAL-PURPOSE: also in TRUNCATION_SIGNALS.severeAnywhere (tags 'nyt_bot_stub').
  // Here detectPaywall() uses _isPatternInTrailingJunk() to strip it via cleanText()
  // rather than marking the whole file garbage. classifyIncompleteReason() Layer A.5
  // short-circuits before Layer B's detectPaywall() call, so no routing conflict.
  /trouble\s+retrieving\s+the\s+article\s+content/i,
];

/**
 * Patterns that indicate privacy/legal pages (not review content)
 * @type {RegExp[]}
 */
const LEGAL_PAGE_PATTERNS = [
  /^privacy\s+policy/im,
  /^terms\s+(of\s+)?(use|service)/im,
  /^cookie\s+(policy|notice|consent)/im,
  /^legal\s+(notice|disclaimer)/im,
  /^copyright\s+(notice|policy)/im,
  /all\s+rights\s+reserved\.\s*$/im,
  /©\s*\d{4}.*all\s+rights\s+reserved/i,
];

/**
 * Patterns that indicate cookie consent / GDPR banners (not review content).
 * These can be very long (10K+) and contain generic words like "show" and "performance"
 * that fool theater-keyword checks.
 * @type {RegExp[]}
 */
const COOKIE_CONSENT_PATTERNS = [
  /your\s+consent\s+will\s+be\s+valid/i,
  /legitimate\s+interest/i,
  /data\s+protection\s+(regulation|authority).*\b(consent|cookie|opt[\s-]?out)\b/is,
  /consent\s+management\s+platform/i,
  /manage\s+(your\s+)?cookie\s+(preferences|settings|consent)/i,
  /we\s+use\s+cookies.*\b(consent|opt[\s-]?out|preferences)\b/is,
  /\bGDPR\b.*\b(consent|cookie|opt[\s-]?out|data\s+processing)\b/is,
];

/**
 * Patterns that indicate 404/error pages
 * @type {RegExp[]}
 */
const ERROR_PAGE_PATTERNS = [
  /page\s+not\s+found/i,
  // "404" alone matches SVG path data ("M11.404 8.74") and numeric IDs.
  // Require the error suffix or make the 404 anchored.
  /\b404\s+(?:error|not\s+found)\b/i,
  /error\s+404/i,
  // (Dropped bare /not\s+(been\s+)?found/i — matched theater prose like
  // "had not been found guilty", "has not found a way to translate".
  // /page\s+not\s+found/i above already handles standard error pages.)
  /(this\s+)?(page|article|content|url)\s+(is\s+|does\s+)?(no\s+longer|not)\s+(available|exists?)/i,
  /(this\s+)?(page|article|content|url)\s+doesn'?t\s+exist/i,
  /sorry[,.]?\s+(we\s+)?couldn'?t\s+find/i,
  /the\s+page\s+you('re|\s+are)\s+looking\s+for/i,
  // "has been removed/deleted" fires on theater-review prose ("the song has
  // been removed", "that has been deleted"). Require page-subject.
  /(?:this\s+)?(?:page|article|content|url|video|story|post)\s+has\s+been\s+(?:removed|deleted|taken\s+down)/i,
  /content\s+(is\s+)?unavailable/i,
  /page\s+(is\s+)?unavailable/i,
  /we\s+can'?t\s+find\s+(that|the)\s+(page|article)/i,
  /oops!?\s+page\s+unavailable/i,
];

// Strong, position-INDEPENDENT error-page signatures. Unlike ERROR_PAGE_PATTERNS
// (only scanned in the first 300 chars to avoid prose FPs like "has been
// removed"), these phrases are unambiguous web error-page chrome that never
// appears in real review prose, so they're safe to scan over the WHOLE body.
// Origin: Variety/AndyGram 404 pages scraped as reviews led with a long mega-menu
// chrome prefix ("Plus Icon Film… Mega Menu… Read Next:…"), pushing the
// "404 Page Not Found" / "the page you were looking for cannot be found" marker
// PAST the 300-char window, so detectErrorPage missed them and they reached
// scoring. Verified FP-safe across the corpus: 0 matches on legit scored reviews
// (2026-06-01 ship-check follow-up). See feedback_test_yml_data_gates_flap...
// BRO-5166: match only a standalone failed-frame document. Valid articles can
// retain this message from an embedded player below the actual review.
const BROWSER_ERROR_PAGE_PATTERN = /^\s*the\s+webpage\s+at\s+https?:\/\/\S+\s+might\s+be\s+temporarily\s+down\s+or\s+it\s+may\s+have\s+moved\s+permanently\s+to\s+a\s+new\s+web\s+address\.?\s*$/i;

const STRONG_ERROR_PAGE_PATTERNS = [
  /\bpage\s+not\s+found\b/i,
  /\b404\s+(?:error|not\s+found)\b/i,
  /\berror\s+404\b/i,
  /the\s+page\s+you('re|\s+are)\s+looking\s+for/i,
  // Anubis proof-of-work bot wall (myreviewer.com and other small sites). Its
  // interstitial was stored as the whole "review" for
  // as-you-like-it-globe-west-end-2026/myreviewer--unknown.json (43 words,
  // tier 'truncated', so it sat in the scoring queue as includable-but-unscored).
  // Both phrases are Anubis chrome only; 0 hits on real review text.
  /\bprotected\s+by\s+anubis\b/i,
  /making\s+sure\s+you(?:'|&#39;|’)re\s+not\s+a\s+bot/i,
  // Ticket-reseller event-page boilerplate (RESELLER_BOILERPLATE): scorebig,
  // boxofficeticketsales and stuborder event pages were stored as Disruption /
  // The Gin Game "reviews" (contentTier complete, includable, never scored).
  // Domain lists can't keep up with resellers, so catch the page itself.
  // Corpus 2026-09-25: each phrase hits exactly its reseller page, 0 reviews.
  /resale\s+ticket\s+prices\s+may\s+be\s+above\s+face\s+value/i,
  /whether\s+you\s+are\s+buying\s+or\s+selling\s+tickets\s+on\s+our\s+site/i,
  /\bresale\b[^.]{0,40}\bprices\s+are\s+set\s+by\s+sellers\s+and\s+move\s+with\s+demand/i,
  BROWSER_ERROR_PAGE_PATTERN,
];

/**
 * Scan the entire body for unambiguous error-page chrome (position-independent).
 * @param {string} text
 * @returns {{ detected: boolean, match: string|null }}
 */
function detectStrongErrorPageAnywhere(text) {
  const t = (typeof text === 'string') ? text : '';
  for (const pattern of STRONG_ERROR_PAGE_PATTERNS) {
    const m = t.match(pattern);
    if (m) return { detected: true, match: m[0] };
  }
  return { detected: false, match: null };
}

// BRO-3572: WSJ's dowjones.com archive-reprint capture sometimes cuts the
// article off right at the syndication interstitial — the review's real lede
// sentence ends mid-thought with an ellipsis, immediately followed by the
// page's "Most Popular Videos"/"Most Popular Articles" navigation rail
// instead of the rest of the review. Unconditional/position-independent like
// STRONG_ERROR_PAGE_PATTERNS above, for the same reason: this exact adjacency
// never occurs in real review prose or in a real review's own trailing
// footer (verified against the full ~43k-file corpus, 2026-09-16 — the one
// non-WSJ "Most Popular Articles" hit, an Exeunt Magazine sidebar with no
// ellipsis immediately before it, correctly does not match). Deliberately
// classified as isGarbageContent -> contentTier='invalid' (excluded from
// isIncludableForRebuild), NOT routed through TRUNCATION_SIGNALS.severeAnywhere
// (which only ever produces 'truncated', still counted at 0.85 confidence
// weight by compute-critic-score.js) — these files have a single truncated
// lede fragment with zero critical judgment, not partial-credit truncated
// content.
const STRONG_WSJ_ARCHIVE_TRUNCATION_PATTERNS = [
  /(?:\.{3,}|…)\s+Most Popular (?:Videos|Articles)\b/,
];

/**
 * Scan the entire body for the WSJ archive-interstitial truncation signature
 * (position-independent).
 * @param {string} text
 * @returns {{ detected: boolean, match: string|null }}
 */
function detectStrongWsjArchiveTruncationAnywhere(text) {
  const t = (typeof text === 'string') ? text : '';
  for (const pattern of STRONG_WSJ_ARCHIVE_TRUNCATION_PATTERNS) {
    const m = t.match(pattern);
    if (m) return { detected: true, match: m[0] };
  }
  return { detected: false, match: null };
}

// BRO-5198: Dow Jones page chrome stored ahead of a WSJ (or AP-via-WSJ) review.
// Three shapes, all ending at the "Dow Jones Reprints ... www.djreprints.com"
// sentence, with the real review right after it (198 corpus files, 2026-10-12):
//   - the WSJ registration interstitial ("WSJ.com is available in the following
//     editions and languages ... Please register to gain free access to WSJ
//     tools ...") plus the nav rail, ~1.1-2.1KB (26 files, archive.org captures);
//   - the nav rail alone ("World » More ... Order Reprints ..."), 0.35-1.1KB;
//   - the ~270-char print header ("This copy is for your personal,
//     non-commercial use only ... www.djreprints.com. https://www.wsj.com/...").
// The chrome read as content: classifyContentTier rated the files complete, and
// the content-verification LLM flagged real reviews wrongShow for being
// "registration forms, navigation menus". The interstitial with NO review after
// it is garbage (isGarbageContent); with a review after it, the chrome is cut.
const WSJ_REGISTRATION_INTERSTITIAL_PATTERNS = [
  /please\s+register\s+to\s+gain\s+free\s+access\s+to\s+wsj\s+tools/i,
  /wsj\.com\]?(?:\([^)]*\))?\s+is\s+available\s+in\s+the\s+following\s+editions\s+and\s+languages/i,
];

/**
 * @param {string} text
 * @returns {{ detected: boolean, match: string|null }}
 */
function detectWsjRegistrationInterstitial(text) {
  const t = (typeof text === 'string') ? text : '';
  for (const pattern of WSJ_REGISTRATION_INTERSTITIAL_PATTERNS) {
    const m = t.match(pattern);
    if (m) return { detected: true, match: m[0] };
  }
  return { detected: false, match: null };
}

// The chrome is always at the front: the marker sits at 163-2106 chars in the
// corpus. A reprints footer at the END of a page must never cut the review.
const DOW_JONES_CHROME_WINDOW = 3000;
// Chrome lines are short (nav labels, form prompts). A prose paragraph before
// the marker means it is not a pure chrome prefix, so nothing is cut.
const DOW_JONES_CHROME_MAX_LINE = 320;
const DOW_JONES_SITE_SENTENCE_RE = /wall\s+street\s+journal|\bwsj\b|browser|e-?mail\s+announcements|dow\s+jones/i;
const DOW_JONES_MIN_BODY = 300;
const DOW_JONES_CHROME_SIGNAL_RE = /please\s+register\s+to\s+gain\s+free\s+access|(?:»|&raquo;)\s*More\b|\bSkip to Main Content\b|\bOrder Reprints\b|^\s*BROWSER UPDATE\b/i;

/**
 * Cut the Dow Jones chrome prefix (see above) and return what follows it.
 * Unchanged when the text has no such prefix, or when the boundary is not
 * certain (no marker, review prose before it, no review after it).
 * @param {string} text
 * @returns {string}
 */
// Stamped as fullTextTrimmed.reason when stored text loses the chrome
// (review-write-guard.js), so the record still says "full WSJ page capture"
// after the evidence itself is gone (classifyContentTier Path 3).
const DOW_JONES_TRIM_REASON = 'Dow Jones page chrome prefix (BRO-5198)';
// Bound to the body it describes (toLength): a later, different fetch does not
// inherit the "full page capture" signal.
function isDowJonesChromeTrim(trimmed, fullText) {
  return !!trimmed && trimmed.reason === DOW_JONES_TRIM_REASON
    && typeof fullText === 'string' && trimmed.toLength === fullText.length;
}

function stripDowJonesReprintChrome(text) {
  if (typeof text !== 'string' || !text) return text;
  const front = text.slice(0, DOW_JONES_CHROME_WINDOW);
  const m = /www\.djreprints\.com\.?/i.exec(front);
  if (!m) {
    // No marker = no known boundary between chrome and review: cut nothing.
    // isGarbageContent still flags an interstitial left in the text, and
    // safeWriteReview refuses to store it over the record's existing text.
    return text;
  }
  const head = text.slice(0, m.index);
  if (!/dow\s+jones|this\s+copy\s+is\s+for\s+your\s+personal/i.test(head)) return text;
  // Every line before the reprints sentence must be chrome-length.
  const sentenceStart = head.search(/(?:Dow Jones Reprints:\s*)?This copy is for your personal/i);
  const chrome = sentenceStart >= 0 ? head.slice(0, sentenceStart) : head;
  // Positive evidence the prefix is chrome, never just "short lines" (a short
  // review followed by a reprints footer has short lines too): either the
  // reprints sentence opens the text (print header), or the prefix carries the
  // interstitial / nav rail / skip link / browser banner (corpus 2026-10-12:
  // 133 + 60 of 193).
  if (chrome.trim() && !DOW_JONES_CHROME_SIGNAL_RE.test(chrome)) return text;
  // A flattened (single-line) capture of the current wsj.com header has no line
  // breaks to check, but opens with the skip link and stays under ~1.5KB.
  const flattenedHeader = /^[^\n]{0,200}\bSkip to Main Content\b/i.test(chrome) && chrome.length < 1500;
  if (!flattenedHeader && chrome.split('\n').some((line) => line.trim().length > DOW_JONES_CHROME_MAX_LINE)) return text;
  // Old online.wsj.com pages put "Order Reprints" in the top toolbar and the
  // reprints notice in the FOOTER, so a signal before the marker does not
  // prove the review is after it. Review prose before the marker (any long
  // sentence that is not WSJ's own site boilerplate; 0 of 193 real chrome
  // prefixes have one, corpus 2026-10-12) means nothing is cut.
  const proseSentences = (chrome.match(/[^.!?\n]{60,}[.!?]["\u201d\u2019)]?(?=\s|$)/g) || [])
    .filter((x) => x.trim().split(/\s+/).length >= 12 && !DOW_JONES_SITE_SENTENCE_RE.test(x));
  if (proseSentences.length > 0) return text;
  // Drop the article URL the print header appends after the marker.
  const body = text.slice(m.index + m[0].length).replace(/^\s*https?:\/\/\S+/, '').trim();
  // A review must follow the marker (shortest real one in the corpus: 994).
  return body.length >= DOW_JONES_MIN_BODY ? body : text;
}

// BRO-5684: publisher templates that inline a subscribe/paywall/newsletter block
// in the MIDDLE of a full article (Postmedia's hidden register modal, Third Coast
// Review's newsletter signup). The leading/trailing-junk exemptions never cover a
// mid-text block, so full 5-7K articles were tiered `invalid` ("Paywall/subscription
// prompt", "Newsletter form"). Each entry is anchored on the template's own fixed
// start AND end phrases (no end phrase = nothing cut), so a real paywall
// truncation that merely says "subscribe to continue" is never touched.
// A new publisher is one more entry here.
const MID_TEXT_CHROME_BLOCKS = [
  { name: 'postmedia-register-modal', maxGap: 3500,
    start: 'THIS CONTENT IS RESERVED FOR SUBSCRIBERS ONLY', end: 'Activate your Online Access Now' },
  { name: 'third-coast-review-newsletter', maxGap: 250,
    start: 'Never Miss a Moment in Chicago Culture', end: 'Enter your email address Subscribe' },
  // BRO-5383: The Independent's bookmark popover sits between the headline/byline and
  // the body ("Become an Independent member to bookmark ... Already a member? Log in").
  { name: 'independent-bookmark-popover', maxGap: 400,
    start: 'Become an Independent member to bookmark', end: 'Already\\s+a\\s+member\\?\\s+Log\\s+in' },
  // BRO-6212: the Daily Express review template inlines a Reach plc email signup after the
  // opening paragraphs ("Get the latest news and gossip from the Royal Family ... You can
  // unsubscribe at any time. More Info" or the older "... Read our Privacy Policy"). Benjamin Button
  // (West End) was tiered `invalid`.
  { name: 'express-reach-newsletter', maxGap: 900,
    start: 'Get the latest news and gossip from the Royal Family', end: 'You\\s+can\\s+unsubscribe\\s+at\\s+any\\s+time\\.\\s*(?:More\\s+Info\\s*\\.?|Read\\s+our\\s+Privacy\\s+Policy)' },
  // BRO-6824: Bristol24/7 inlines a membership appeal after the first paragraphs and
  // WarwickshireWorld (National World) inlines a newsletter signup + ad-lite offer; both
  // tiered full 4-7K reviews `invalid` and tripped the outlet invalid-content health row.
  { name: 'bristol247-member-appeal', maxGap: 300,
    start: 'Independent journalism is needed now', end: 'Community\\s+member\\s+Find\\s+out\\s+more' },
  // BRO-10544: since December 2026 the same slot holds two other adverts, a gift-membership line and a
  // business-network one ("Become a Member Today"). Eight full reviews from Jan 1-2 2027 read as a paywall.
  { name: 'bristol247-gift-membership', maxGap: 400,
    start: 'Gift\\s+a\\s+Bristol24/7\\s+membership', end: 'independent\\s+journalism\\s+in\\s+Bristol\\.\\s+Find\\s+out\\s+more' },
  { name: 'bristol247-business-network', maxGap: 900,
    start: "Join\\s+Bristol24/7['’]s\\s+influential\\s+Better\\s+Business\\s+Network", end: 'Join\\s+Better\\s+Business\\b' },
  // The newsletter block is the shared National World template (BRO-6824 follow-up, 11-03):
  // the same widget with a different newsletter name ships on Portsmouth News ("daily"),
  // The Scotsman ("Arts and Culture"), Yorkshire Post, Derbyshire Times and WarwickshireWorld
  // ("daily WarwickshireWorld Today"). Matching only the WarwickshireWorld name left Portsmouth
  // News 3/3 recent `invalid` ("premium content") and 8 Scotsman reviews too. Anchored on the
  // widget's fixed "Sign up Thank you for signing up!" + the reCAPTCHA notice ending it.
  { name: 'nationalworld-newsletter', maxGap: 600,
    start: "Sign\\s+up\\s+to\\s+our\\s+(?:[\\w'’&-]+\\s+){0,5}?newsletter\\s+Sign\\s+up\\s+Thank\\s+you\\s+for\\s+signing\\s+up!",
    end: 'Google\\s+Privacy\\s+Notice\\s+and\\s+Terms\\s+of\\s+Service\\s+apply\\.' },
].map((b) => ({
  ...b,
  re: new RegExp(`${b.start}[\\s\\S]{0,${b.maxGap}}?${b.end}`, 'gi'),
}));
// BRO-6824: publisher footers that run from a fixed marker to the end of the text
// (Bristol24/7: "Become a member of Bristol24/7 Share Share on Facebook ..." then the
// newsletter picker). Sits before the last 40%, so the trailing-junk exemption misses it
// and "Become a member" read as a paywall. Cut marker-to-end only when the exact
// two-part marker matches and a review of at least MID_TEXT_CHROME_MIN_BODY chars precedes it.
const TAIL_CHROME_CUTS = [
  // BRO-8012: hint = a literal the regex cannot match without; a cheap test skips the full-text scan.
  // BRO-10544: the cut starts at "Read next:", a list of other stories' headlines that read as a cut-off ending. Case-sensitive: "a book to read next:" is prose.
  { name: 'bristol247-footer', hint: /Become a member of Bristol24\/7/, re: /(?:\bRead next:(?:(?!\bRead next:)[\s\S]){0,900}?)?Become a member of Bristol24\/7\s+Share\s+Share on Facebook[\s\S]*$/ },
  // National World article footer: "... Until October 26. Continue Reading Related topics: Chichester
  // summer Devon". The tag list hid the review's real last sentence, so Portsmouth News reviews
  // read as truncated. Only a short, sentence-free tag list at the very end is cut.
  { name: 'nationalworld-related-topics', hint: /topics:/i, re: /\s*(?:\bContinue\s+Reading\s+)?\bRelated\s+topics:[^.!?\n]{0,200}$/i },
];
// Same floor as DOW_JONES_MIN_BODY: article text must follow the block, and what is left must still be a review.
const MID_TEXT_CHROME_MIN_BODY = 300;

/**
 * Cut known mid-article publisher chrome blocks (see above). Each block becomes a
 * newline so the sentences either side stay separate. Unchanged when nothing
 * matches or less than MID_TEXT_CHROME_MIN_BODY chars would remain.
 * @param {string} text
 * @returns {string}
 */
function stripMidTextChromeBlocks(text) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  // Only a block with article text AFTER it is mid-article chrome. A block at
  // the end of the text is a teaser followed by the paywall: keep it so the
  // paywall check still sees it (otherwise a truncated stub reads as complete).
  for (const { re } of MID_TEXT_CHROME_BLOCKS) {
    out = out.replace(re, (m, offset, whole) =>
      (whole.length - offset - m.length >= MID_TEXT_CHROME_MIN_BODY ? '\n' : m));
  }
  for (const { hint, re } of TAIL_CHROME_CUTS) {
    if (!hint.test(out)) continue;
    const m = re.exec(out);
    if (m && m.index >= MID_TEXT_CHROME_MIN_BODY) out = out.slice(0, m.index);
  }
  if (out === text) return text;
  out = out.replace(/[ \t]*\n[ \t]*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return out.length >= MID_TEXT_CHROME_MIN_BODY ? out : text;
}

// Unambiguous full-page chrome (cookie-consent banners, dedicated legal/privacy
// pages, hard paywall walls) whose distinctive marker can be pushed PAST the
// first-500-char windows used by detectCookieConsent (line ~271) and the legal
// no-review branch (line ~845) by a long nav-chrome prefix — the exact failure
// mode the 404 STRONG_ERROR_PAGE_PATTERNS fixed for error pages.
//
// CRITICAL DIFFERENCE from STRONG_ERROR_PAGE_PATTERNS: "page not found" never
// appears in a real review's footer, so it's safe to scan position-independently
// over ANY text. These phrases DO appear as trailing footer/account chrome on
// hundreds of genuine scraped reviews (WSJ "Continue reading… with a subscription",
// HollywoodReporter "Terms of Use | Privacy Policy", TimeOut "Thanks for
// subscribing!", The Stage GDPR footer). So detectStrongChromeDumpAnywhere is
// ONLY consulted for files that LACK substantial review content (no review prose
// to protect) AND only when the marker is NOT in trailing junk — i.e. a genuine
// chrome-dump page, not a real review with a footer. Verified against the full
// corpus (2026-06-05): 0 currently-scored real reviews newly flagged. See
// memory/feedback_content_quality_regex_fps.md and the 404 origin note above.
// Parked-domain / domain-for-sale pages (BRO-3862). A dead outlet's domain
// lapses, a squatter picks it up, and the fetch returns a sales page with a
// HTTP 200. The text is long enough to look like an article, so the gemini
// non-review classifier labelled it `isNonReview: news/feature` — which reads
// as "a real article that isn't a review", i.e. a reversible editorial call.
// It therefore sat in the false-positive audit queue looking like a review we
// might be wrongly excluding. theaternewsonline.com alone accounts for 20
// files across 20 different shows this way; 88pulsapower (squatting a dead
// theatre blog) another 4.
//
// Every pattern binds the word "domain" to a sale/parking phrase, or is a
// parking-page call to action, so theatre prose about "the public domain"
// cannot match. Verified over the whole corpus (44,179 review-text files,
// 2026-09-20): 33 hits, 0 of them a scored review, 0 false positives.
//
// Scanned through detectStrongChromeDumpAnywhere below, so it inherits that
// function's mandatory gate — callers only consult it for files that already
// LACK substantial review content. A real review whose footer happened to
// mention a domain sale is therefore never reachable by these patterns.
const PARKED_DOMAIN_PATTERNS = [
  /\bthe\s+domain\s+name\s+[\w.-]+\s+is\s+for\s+sale\b/i,
  /\bthis\s+domain\s+(?:name\s+)?is\s+for\s+sale\b/i,
  /\bbuy\s+this\s+domain\b/i,
  /\bdomain\s+(?:name\s+)?is\s+(?:parked|for\s+sale)\b/i,
  /\bget\s+a\s+price\s+in\s+less\s+than\s+24\s+hours\b/i,
];

/**
 * A listing, search or tag-archive page stored as a review (BRO-5375):
 * the-play-that-goes-wrong-2017/broadway-blog--samuel-l-leiter.json held
 * "You searched for the play that goes wrong - The BroadwayBlog" and was
 * scored 87. Matched only at the very start of the text (detectListingPageText
 * reads the first 200 chars): a review never opens with these headers, while
 * the same words later in a page are sidebar chrome.
 * @type {RegExp[]}
 */
const LISTING_PAGE_TEXT_PATTERNS = [
  /^\W*you\s+searched\s+for\b/i,
  /^\W*search\s+results\s+(for|:)/i,
  /^\W*posts?\s+tagged\b/i,
  /^\W*(tag|category)\s+archives?\s*[:\-\u2013\u2014]/i,
  /^\W*archives?\s+for\s+(the\s+)?(tag|category)\b/i,
];

/**
 * @param {string} text
 * @returns {{ detected: boolean, match: string|null }}
 */
function detectListingPageText(text) {
  const head = (typeof text === 'string' ? text : '').trimStart().slice(0, 200);
  for (const pattern of LISTING_PAGE_TEXT_PATTERNS) {
    const m = head.match(pattern);
    if (m) return { detected: true, match: m[0] };
  }
  return { detected: false, match: null };
}

/**
 * Booking / deal marketing copy from a ticket or activity listing page stored
 * as a review (BRO-5906): jeeves-takes-charge-west-end-2026/staybook--staybook.json
 * was 197 words of "Get your booking confirmed instantly" / "Grab great deals
 * before they are gone" and the LLM scored it 78. Domain lists can't keep up
 * with booking sites, so catch the page itself.
 *
 * Strong phrases are sales calls-to-action a critic never writes. Weak ones
 * are booking-widget phrases that plain English also produces ("before they
 * are all gone", "choose a date"), so they only count alongside a strong hit.
 * A real review can still end with one ticket line, so any hit whose first
 * occurrence sits in the trailing 40% of a text with substantial review
 * content is ignored.
 * @type {RegExp[]}
 */
const PROMO_BOOKING_COPY_STRONG_PATTERNS = [
  /\b(?:get\s+)?your\s+booking\s+(?:is\s+)?confirmed\s+instantly\b/i,
  /\binstant\s+(?:booking\s+)?confirmation\b/i,
  /\bgrab\s+(?:great|the\s+best|amazing|exclusive)\s+deals\b/i,
  /\bbest\s+price\s+guarante(?:e|ed)\b/i,
  /\bsecure\s+(?:your|the\s+best)\s+seats\s+(?:now|today)\b/i,
  /\bhassle[\s-]free\s+booking\b/i,
  /\bbook\s+(?:your\s+)?tickets?\s+(?:now|today|online)\s+(?:and|to|for|with)\s+(?:save|get|enjoy|unlock)\b/i,
  /\b(?:lowest|unbeatable)\s+(?:ticket\s+)?prices?\s+(?:guaranteed|online)\b/i,
  /\bmobile\s+(?:e-?)?tickets?\s+accepted\b/i,
];
const PROMO_BOOKING_COPY_WEAK_PATTERNS = [
  /\bbefore\s+(?:they(?:'|\u2019)re|they\s+are)\s+(?:all\s+)?gone\b/i,
  /\bfree\s+cancell?ation\b/i,
  /\bskip\s+the\s+(?:ticket\s+)?(?:line|queue)\b/i,
  /\b(?:select|choose)\s+(?:a|your)\s+(?:preferred\s+)?(?:date|time\s+slot)\b/i,
  /\bcheck\s+availability\b/i,
];
/** Both lists, for audit-regex-patterns.js. */
const PROMO_BOOKING_COPY_PATTERNS = [...PROMO_BOOKING_COPY_STRONG_PATTERNS, ...PROMO_BOOKING_COPY_WEAK_PATTERNS];
const PROMO_BOOKING_COPY_MIN_HITS = 2;

/**
 * Detected when at least one strong phrase and PROMO_BOOKING_COPY_MIN_HITS
 * distinct phrases in total appear outside trailing junk.
 * Pure: callers decide what a hit means. Not yet wired into
 * isGarbageContent (BRO-5906 lands it advisory; the corpus FP run decides).
 * @param {string} text
 * @returns {{ detected: boolean, matches: string[], strongHits: number }}
 */
function detectPromoBookingCopy(text) {
  const t = (typeof text === 'string') ? text : '';
  const substantial = t.trim().length >= 500 && _countTheaterKeywords(t, SUBSTANTIAL_KEYWORD_MIN) >= SUBSTANTIAL_KEYWORD_MIN;
  const matches = [];
  let strongHits = 0;
  for (const pattern of PROMO_BOOKING_COPY_PATTERNS) {
    const m = t.match(pattern);
    if (!m) continue;
    // m.index is the FIRST occurrence: a phrase repeated in the body and the
    // footer is not excused as footer text.
    if (substantial && m.index > t.length * 0.6) continue;
    matches.push(m[0]);
    if (PROMO_BOOKING_COPY_STRONG_PATTERNS.includes(pattern)) strongHits++;
  }
  return { detected: strongHits >= 1 && matches.length >= PROMO_BOOKING_COPY_MIN_HITS, matches, strongHits };
}

const STRONG_CHROME_DUMP_PATTERNS = [
  // Cookie-consent / GDPR full sentences — never occur in review prose.
  /your\s+consent\s+will\s+be\s+valid/i,
  /consent\s+management\s+platform/i,
  /manage\s+(your\s+)?cookie\s+(preferences|settings|consent)/i,
  // Dedicated legal/privacy page titles at line start.
  /^cookie\s+(policy|notice|consent)\b/im,
  /^legal\s+(notice|disclaimer)\b/im,
  /^copyright\s+(notice|policy)\b/im,
  // BRO-38: mirrors LEGAL_PAGE_PATTERNS::0/::1 and COOKIE_CONSENT_PATTERNS::1/::2/
  // ::5/::6 position-independently — same buried-marker gap the 404 fix closed,
  // for legal-title and GDPR/cookie-sentence markers. NOT extended to
  // LEGAL_PAGE_PATTERNS's "all rights reserved"/"© YYYY...rights reserved"
  // entries: a full-corpus parity check (2026-08-26, 33,945 scored review files)
  // found those two specifically DO flip 7-8 genuine real reviews (kwCount just
  // under the 3-theater-keyword substantial threshold) from valid to garbage —
  // too common as legitimate trailing footers to scan this way. The six patterns
  // below were verified 0 flips across the same full-corpus run; raw hit counts
  // are allowlisted in audit-regex-patterns.js (PATTERN_ALLOWLIST) where non-zero.
  // See cloud-memory/feedback_strong_anywhere_scan_must_be_gated.md.
  /^privacy\s+policy\b/im,
  /^terms\s+(of\s+)?(use|service)\b/im,
  /legitimate\s+interest/i,
  /data\s+protection\s+(regulation|authority).*\b(consent|cookie|opt[\s-]?out)\b/is,
  /we\s+use\s+cookies.*\b(consent|opt[\s-]?out|preferences)\b/is,
  /\bGDPR\b.*\b(consent|cookie|opt[\s-]?out|data\s+processing)\b/is,
  // Hard paywall walls — full call-to-action sentences (not bare "members only").
  /subscribe\s+to\s+(continue|read|access)\b/i,
  /sign\s+in\s+to\s+(continue|read|access|view)\b/i,
  /log\s+in\s+to\s+(continue|read|access|view)\b/i,
];

/**
 * Scan the whole body for unambiguous chrome-dump markers (cookie/legal/paywall
 * full-page chrome). Position-independent, but intended ONLY for callers that
 * have already established the text lacks substantial review content — see
 * STRONG_CHROME_DUMP_PATTERNS for why this must not run on real reviews.
 * @param {string} text
 * @returns {{ detected: boolean, match: string|null }}
 */
function detectStrongChromeDumpAnywhere(text) {
  const t = (typeof text === 'string') ? text : '';
  // PARKED_DOMAIN_PATTERNS ride this scan deliberately: they need exactly the
  // same "only for text that lacks substantial review content" gate, and
  // wiring them here means they reach every existing caller rather than
  // needing a second call site nobody remembers to add.
  for (const pattern of [...STRONG_CHROME_DUMP_PATTERNS, ...PARKED_DOMAIN_PATTERNS]) {
    const m = t.match(pattern);
    if (m) return { detected: true, match: m[0] };
  }
  return { detected: false, match: null };
}

/**
 * Patterns that indicate newsletter/subscription forms (not review content)
 * @type {RegExp[]}
 */
const NEWSLETTER_PATTERNS = [
  /thanks?\s+for\s+subscribing/i,
  /enter\s+your\s+email/i,
  /sign\s+up\s+for\s+(our\s+)?newsletter/i,
  /subscribe\s+to\s+(our\s+)?newsletter/i,
  /get\s+(the\s+)?latest\s+(news|updates)/i,
  /newsletter\s+sign[-\s]?up/i,
  /join\s+(our\s+)?(mailing\s+)?list/i,
  /email\s+address\s+required/i,
];

/**
 * Patterns that indicate navigation junk (menus, footers, sidebars)
 * @type {RegExp[]}
 */
const NAVIGATION_PATTERNS = [
  /^(home|about|contact|faq|help|support|careers|advertise)\s*$/im,
  /skip\s+to\s+(main\s+)?content/i,
  // Word boundaries prevent matching "themenu", and requiring a nav-specific qualifier
  // for "menu" / "nav" kills legit dialogue like "drop-down menu for…".
  /\b(footer|header|sidebar|navigation|main\s+menu|site\s+menu|mobile\s+menu|hamburger\s+menu|top\s+nav|bottom\s+nav)\b/i,
  /search\s+(this\s+)?(site|website)/i,
  /related\s+(articles?|stories|posts)/i,
  /popular\s+(articles?|stories|posts)/i,
  /latest\s+(articles?|stories|news)/i,
  /trending\s+(now|stories|articles)/i,
  /read\s+more\s*[>→]/i,
  /see\s+all\s+(articles?|stories|reviews)/i,
  /^\s*(prev(ious)?|next)\s*(article|story|post)?\s*$/im,
];

/**
 * Patterns for detecting wrong article (non-theater content)
 * These indicate the content is about something other than theater
 * @type {RegExp[]}
 */
// Each pattern was audited against 2,832 real reviews for bare-keyword false positives.
// Metaphorical usage ("recipe for disaster", "cooking up a hit") and topical overlap
// (Lehman Trilogy discusses the stock market) were killing inclusion. See
// memory/feedback_content_quality_regex_fps.md for the audit and rationale.
const WRONG_ARTICLE_PATTERNS = [
  /^insidious/i,  // doc start only — /m flag would match any line
  /(?:^|\n)\s*(?:the\s+)?horror\s+(?:film|movie)\s+[A-Z]/,  // line start + Title-Case noun
  /box\s+office\s+report/i,  // "numbers/results" fire on legit theater-commerce talk
  /\bcook(?:ing)?\s+(?:instructions|time|method|class|book|school)\b|\bingredient\s+list\b|\brecipe\s+(?:card|book|box|serves)\b/i,
  /sports?\s+(news|scores|results)/i,
  /weather\s+(?:forecast|report)\s+(?:for|in|across|today|tonight|tomorrow|this\s+weekend)/i,
  /stock\s+(?:market\s+(?:close|open|index|session)|prices?\s+(?:rose|fell|surged|plunged)|trading\s+(?:session|volume|day|hours))/i,
  /^breaking\s+news/im,
  // "election results/coverage" fires on theater metaphors — reviews of
  // political satires ("diversion from the onslaught of election coverage").
  // Require line-start or a concrete-news qualifier.
  /(?:^|\n)\s*election\s+(?:results|coverage)|election\s+(?:results|coverage)\s+(?:show|showed|indicate|suggest|from|for\s+the)/i,
];

/**
 * Theater-related keywords that indicate valid review content
 * @type {string[]}
 */
const THEATER_KEYWORDS = [
  'broadway', 'theater', 'theatre', 'musical', 'stage', 'performance',
  'actor', 'actress', 'cast', 'director', 'choreographer', 'playwright',
  'curtain', 'audience', 'applause', 'intermission', 'act', 'scene',
  'costume', 'lighting', 'set design', 'orchestra', 'score', 'libretto',
  'tony', 'revival', 'premiere', 'opening night', 'standing ovation',
  'encore', 'production', 'staging', 'direction', 'book', 'lyrics',
  'ensemble', 'understudy', 'matinee', 'evening show', 'off-broadway',
  'west end', 'playbill', 'shubert', 'nederlander', 'lyceum', 'booth',
];
// Theater keywords a text needs to read as substantial review content.
const SUBSTANTIAL_KEYWORD_MIN = 3;

/**
 * Check if text contains ad blocker message
 * @param {string} text - Text to check
 * @returns {{ detected: boolean, match: string | null }}
 */
function detectAdBlocker(text) {
  for (const pattern of AD_BLOCKER_PATTERNS) {
    const match = text.match(pattern);
    if (match) {
      return { detected: true, match: match[0] };
    }
  }
  return { detected: false, match: null };
}

/**
 * Check if text contains paywall/subscription prompts
 * @param {string} text - Text to check
 * @returns {{ detected: boolean, match: string | null }}
 */
function detectPaywall(text) {
  for (const pattern of PAYWALL_PATTERNS) {
    const match = text.match(pattern);
    if (match) {
      return { detected: true, match: match[0] };
    }
  }
  return { detected: false, match: null };
}

/**
 * Check if text is a privacy/legal page
 * @param {string} text - Text to check
 * @returns {{ detected: boolean, match: string | null }}
 */
function detectLegalPage(text) {
  for (const pattern of LEGAL_PAGE_PATTERNS) {
    const match = text.match(pattern);
    if (match) {
      return { detected: true, match: match[0] };
    }
  }
  return { detected: false, match: null };
}

/**
 * Check if text is a cookie consent / GDPR banner
 * @param {string} text - Text to check
 * @returns {{ detected: boolean, match: string | null }}
 */
function detectCookieConsent(text) {
  // Check the first 500 chars — consent banners are always at the front
  const front = text.substring(0, 500);
  for (const pattern of COOKIE_CONSENT_PATTERNS) {
    const match = front.match(pattern);
    if (match) {
      return { detected: true, match: match[0] };
    }
  }
  return { detected: false, match: null };
}

/**
 * Check if text is a 404/error page
 * @param {string} text - Text to check
 * @returns {{ detected: boolean, match: string | null }}
 */
function detectErrorPage(text) {
  for (const pattern of ERROR_PAGE_PATTERNS) {
    const match = text.match(pattern);
    if (match) {
      return { detected: true, match: match[0] };
    }
  }
  return { detected: false, match: null };
}

/**
 * Check if text is newsletter/subscription form content
 * @param {string} text - Text to check
 * @returns {{ detected: boolean, match: string | null }}
 */
function detectNewsletter(text) {
  for (const pattern of NEWSLETTER_PATTERNS) {
    const match = text.match(pattern);
    if (match) {
      return { detected: true, match: match[0] };
    }
  }
  return { detected: false, match: null };
}

/**
 * Check if text is URL-only content (failed scrape that just returned URL)
 * @param {string} text - Text to check
 * @returns {{ detected: boolean, reason: string | null }}
 */
function detectUrlOnly(text) {
  const trimmed = text.trim();

  // Check if starts with http and is very short
  if (/^https?:\/\//i.test(trimmed) && trimmed.length < 1000) {
    // Count how much is actual URL vs content
    const urlMatch = trimmed.match(/^https?:\/\/[^\s]+/i);
    if (urlMatch && urlMatch[0].length > trimmed.length * 0.5) {
      return { detected: true, reason: 'Content is mostly URL' };
    }
  }

  // Check for just a bare URL
  if (/^https?:\/\/[^\s]+\s*$/i.test(trimmed)) {
    return { detected: true, reason: 'Content is only a URL' };
  }

  return { detected: false, reason: null };
}

/**
 * Check if text is navigation junk (menus, footers, etc.)
 * @param {string} text - Text to check
 * @returns {{ detected: boolean, matches: string[] }}
 */
function detectNavigationJunk(text) {
  const matches = [];

  for (const pattern of NAVIGATION_PATTERNS) {
    const match = text.match(pattern);
    if (match) {
      matches.push(match[0]);
    }
  }

  // Navigation junk typically has many short lines with menu items
  const lines = text.split('\n').filter(l => l.trim().length > 0);
  const shortLines = lines.filter(l => l.trim().length < 30);
  const shortLineRatio = lines.length > 0 ? shortLines.length / lines.length : 0;

  // If more than 70% of lines are very short and we have navigation matches
  if (shortLineRatio > 0.7 && matches.length >= 2) {
    return { detected: true, matches };
  }

  // If we have 5+ navigation patterns, likely junk
  if (matches.length >= 5) {
    return { detected: true, matches };
  }

  return { detected: false, matches };
}

/**
 * Check if text appears to be wrong article (non-theater content)
 * @param {string} text - Text to check
 * @param {string} [showTitle] - Optional show title for context
 * @returns {{ detected: boolean, reason: string | null }}
 */
function detectWrongArticle(text, showTitle) {
  const lower = text.toLowerCase();

  // Check for explicit wrong article patterns
  for (const pattern of WRONG_ARTICLE_PATTERNS) {
    const match = text.match(pattern);
    if (match) {
      return { detected: true, reason: `Contains non-theater content: "${match[0]}"` };
    }
  }

  // For short texts (<2000 chars), check if it lacks theater keywords
  if (text.length < 2000) {
    const hasTheaterContent = THEATER_KEYWORDS.some(kw => lower.includes(kw));

    if (!hasTheaterContent) {
      // Also check if show title is mentioned
      const showMentioned = showTitle && lower.includes(showTitle.toLowerCase());

      if (!showMentioned) {
        return { detected: true, reason: 'No theater-related keywords in short text' };
      }
    }
  }

  return { detected: false, reason: null };
}

/**
 * Current and recent Broadway shows for multi-show detection
 * Dynamically loaded from data/shows.json with hardcoded fallback
 * @type {string[]}
 */
let _cachedBroadwayShows = null;
let _cachedBroadwayShowsPath = null; // cache keyed by the shows.json path (SHOWS_JSON_PATH fixtures)

function loadBroadwayShows() {
  const _curShowsPath = require('./shows-json-path').showsJsonPath();
  if (_cachedBroadwayShows && _cachedBroadwayShowsPath === _curShowsPath) return _cachedBroadwayShows;
  _cachedBroadwayShowsPath = _curShowsPath;

  // Try loading from shows.json
  try {
    const fs = require('fs');
    const showsPath = require('./shows-json-path').showsJsonPath(); // honours SHOWS_JSON_PATH (test fixtures)
    const raw = JSON.parse(fs.readFileSync(showsPath, 'utf-8'));
    const shows = raw.shows || raw;
    // shows.json is a per-PRODUCTION list, so a frequently-revived title
    // appears once per staging ('macbeth' x8, 'a christmas carol' x7 — 314
    // duplicated titles / 496 surplus entries as of 2026-09). Every consumer
    // of this list counts MENTIONS of distinct shows, so the duplicates have
    // to go at construction, not at each use site.
    //
    // Regression that found this: Holy Fool (Park Theatre) 2026-09-04. One
    // mention of "Macbeth" in a review counted as 8 shows in
    // detectMultiShowContent, tripping its length-scaled threshold on its
    // own; the review was classified garbage_content on every fetch, so
    // is-scoreable.js refused to score it and rebuild-all-reviews.js dropped
    // it from the corpus. Two real London reviews (The Reviews Hub, Theatre
    // Vibe) were missing from the live site as a result.
    //
    // Same idiom as excerpt-validation.js's title-set construction: dedupe
    // once, at the source, so a later consumer can't rediscover this bug.
    const titles = [...new Set(
      shows
        .map(s => s.title ? s.title.toLowerCase() : null)
        .filter(t => t && t.length > 3)
    )];

    if (titles.length > 0) {
      _cachedBroadwayShows = titles;
      return _cachedBroadwayShows;
    }
  } catch {
    // Fall through to hardcoded
  }

  // Hardcoded fallback. Deduped like the shows.json branch above — this list
  // has its own duplicates ('the notebook', 'the outsiders'), and every
  // consumer counts DISTINCT titles, so the invariant has to hold on both
  // branches rather than only when core data happens to be readable.
  _cachedBroadwayShows = [...new Set([
    'purlie', 'ghosts', 'maybe happy ending', 'death becomes her',
    'stereophonic', 'cabaret', 'sunset boulevard', 'the outsiders',
    'hamilton', 'wicked', 'the lion king', 'chicago', 'phantom',
    'hadestown', 'moulin rouge', 'back to the future', 'merrily we roll along',
    'sweeney todd', 'the notebook', 'the great gatsby', 'water for elephants',
    'hell\'s kitchen', 'the who\'s tommy', 'suffs', 'the wiz', 'gypsy',
    'oh mary', 'appropriate', 'prayer for the french republic', 'mother play',
    'enemy of the people', 'mary jane', 'our town', 'mcneal', 'romeo juliet',
    'yellowjackets', 'queen versailles', 'once upon a mattress', 'left on tenth',
    'into the woods', 'funny girl', 'six', 'beetlejuice', 'aladdin',
    'dear evan hansen', 'come from away', 'the music man', 'company',
    'a beautiful noise', 'some like it hot', 'kimberly akimbo', 'parade',
    'shucked', 'new york new york', 'camelot', 'lempicka', 'the notebook',
    'days of wine and roses', 'pictures from home', 'the outsiders',
  ])];
  return _cachedBroadwayShows;
}

// Backward-compatible getter
const CURRENT_BROADWAY_SHOWS = new Proxy([], {
  get(target, prop) {
    const shows = loadBroadwayShows();
    if (prop === 'filter') return shows.filter.bind(shows);
    if (prop === 'some') return shows.some.bind(shows);
    if (prop === 'length') return shows.length;
    if (prop === 'includes') return shows.includes.bind(shows);
    if (prop === Symbol.iterator) return shows[Symbol.iterator].bind(shows);
    if (typeof prop === 'string' && !isNaN(Number(prop))) return shows[Number(prop)];
    return Reflect.get(shows, prop);
  }
});

/**
 * Patterns that indicate article boundaries (multiple articles concatenated)
 * @type {RegExp[]}
 */
const ARTICLE_BOUNDARY_PATTERNS = [
  /now playing at the [A-Z][a-z]+ Theatre/gi,
  /currently running at the [A-Z][a-z]+ Theatre/gi,
  /playing at the [A-Z][a-z]+ Theatre/gi,
  /(?:playing|running|opens?|opened|performs?|performing|staged|is) at the (Belasco|St\. James|Winter Garden|Booth|Lyceum|Shubert|Imperial|Majestic|Broadhurst|Barrymore|Palace|Lunt-Fontanne|Gershwin|Marquis|Nederlander|Neil Simon|Rodgers|Schoenfeld|Brooks Atkinson|Circle in the Square|Helen Hayes|Jacobs|Eugene O'Neill|Longacre|Ambassador|Cort|Gerald Schoenfeld|Stephen Sondheim|Vivian Beaumont|August Wilson|Music Box|Lyric|Al Hirschfeld|American Airlines|Gielgud|Savoy|Old Vic|Young Vic|Donmar|Wyndham|Noël Coward|Noel Coward|Harold Pinter|Gillian Lynne|Phoenix|Apollo|Criterion|Dominion|Garrick|Piccadilly|Playhouse|Vaudeville|Duke of York|Duchess|Fortune|Globe|Shakespeare's Globe|Barbican|National Theatre|Olivier|Lyttelton|Dorfman|Almeida|Menier Chocolate Factory)/gi,
  /The (?:charming|brilliant|stunning|captivating|delightful|exciting|thrilling) new (?:musical|play|revival)/gi,
  /The most recent revival of/gi,
  /Director [A-Z][a-z]+ [A-Z][a-z]+…$/gm,  // EW article teasers end with director name + ellipsis
];

/**
 * True if `word` appears in `lower` starting at a word boundary — i.e. not
 * as a mid-word substring of an unrelated word. Deliberately checks only the
 * LEFT boundary (not both), so inflected forms like "come" -> "comes" or
 * "turner" -> "turner's" still count as a match; a raw `.includes()` would
 * also match "come" inside "become" or "rent" inside "different", neither of
 * which is evidence the word was actually used.
 * @param {string} lower - already-lowercased haystack
 * @param {string} word - already-lowercase needle
 */
function includesAtWordStart(lower, word) {
  let idx = lower.indexOf(word);
  while (idx !== -1) {
    const before = idx === 0 ? '' : lower[idx - 1];
    if (!/[a-z0-9]/i.test(before)) return true;
    idx = lower.indexOf(word, idx + 1);
  }
  return false;
}

/**
 * Words that carry near-zero disambiguating power when derived from a show
 * ID slug, even though they pass the idWords length filter. Two flavors:
 *   - market/category suffixes appended to every ID in that market (e.g.
 *     "...-off-broadway-2026"), not part of the actual title
 *   - common English words that appear at generic-usage rates in almost any
 *     theater-adjacent article regardless of the show
 * Task #947 (live incident, task #914 outlet sweep): showId
 * 'a-woman-among-women-off-broadway-2026' decomposes to idWords
 * ['woman','among','women','broadway'] — ALL FOUR are generic, so two
 * completely unrelated Variety articles (a Keith David profile, a Pink/Tony-
 * Awards piece) cleared Check 2's "2+ matches" bar on generic-English-usage
 * rate alone, overriding a prior correct url_content_mismatch rejection.
 * @type {Set<string>}
 */
const GENERIC_ID_WORDS = new Set([
  // Market/category suffixes appended to showId, not part of the title
  'broadway', 'west', 'end', 'off', 'tour', 'touring', 'national', 'regional',
  'revival', 'transfer', 'return', 'returns', 'encore', 'encores', 'musical',
  // Common English words with weak disambiguating power on their own
  'woman', 'women', 'man', 'men', 'girl', 'girls', 'boy', 'boys', 'love',
  'life', 'lives', 'living', 'time', 'times', 'world', 'house', 'home',
  'among', 'family', 'friend', 'friends', 'mother', 'father', 'brother',
  'sister', 'people', 'night', 'nights', 'day', 'days', 'years', 'year',
  'moment', 'moments', 'thing', 'things', 'place', 'places', 'name', 'names',
  'part', 'parts',
]);

/**
 * Validate that text mentions the expected show
 * More robust than the basic check in assessTextQuality
 *
 * @param {string} text - Review text
 * @param {string} showTitle - Expected show title (human readable)
 * @param {string} showId - Show ID (e.g., "back-to-the-future-2023")
 * @returns {{ valid: boolean, confidence: 'high' | 'medium' | 'low', reason: string }}
 */
function validateShowMentioned(text, showTitle, showId) {
  if (!text || text.length < 100) {
    return { valid: false, confidence: 'high', reason: 'Text too short to validate' };
  }

  const lower = text.toLowerCase();

  // Check 0: curated 2-3 letter titles ("Tru", "Ink") skip Check 1 and their ID
  // words are too short for Check 2/3, so every review of them failed (BRO-4584).
  const shortHit = textMentionsShortTitle(text, showTitle);
  if (shortHit) {
    return { valid: true, confidence: 'medium', reason: `Short show title "${shortHit}" found 2+ times as a proper noun` };
  }
  // Check 0b: a 1-3 digit title ("44", "13") printed as a title (BRO-8092).
  const numericHit = textMentionsNumericTitle(text, showTitle);
  if (numericHit) {
    return { valid: true, confidence: 'medium', reason: `Numeric show title "${numericHit}" found quoted or as "${numericHit} The Musical"` };
  }

  // Check 1: Exact show title match
  if (showTitle && showTitle.length > 3) {
    const titleLower = showTitle.toLowerCase();
    if (lower.includes(titleLower)) {
      return { valid: true, confidence: 'high', reason: 'Exact show title found' };
    }

    // Check title without "The" prefix
    const withoutThe = titleLower.replace(/^the\s+/, '');
    if (withoutThe.length > 3 && lower.includes(withoutThe)) {
      return { valid: true, confidence: 'high', reason: 'Show title (without "The") found' };
    }

    // Punctuation-insensitive title variants (shared helper): shows.json "Dog Man -
    // The Musical" vs review "Dog Man: The Musical", "Oh, Mary!" vs "Oh Mary!",
    // curly apostrophes, en/em dashes, accents, and the pre-subtitle short title
    // ("Dog Man", "Dolly"). The literal checks above missed all of these, and
    // backfill-review-flags.js set showNotMentioned on real reviews (2026-09-24).
    const matchedVariant = textMentionsTitle(text, showTitle);
    if (matchedVariant) {
      return { valid: true, confidence: 'high', reason: `Show title variant found ("${matchedVariant}")` };
    }
  }

  // Show ID words (e.g., "back-to-the-future-2023" -> ["back", "future"]).
  // Computed once and reused by Check 2 (full-strength match) and Check 3
  // (weaker fallback, still requires SOME show-specific evidence — see below).
  let idWords = [];
  if (showId) {
    const idBase = showId.replace(/-\d{4}$/, '');
    idWords = idBase.split('-').filter(w => w.length > 3 && !['the', 'and', 'for'].includes(w));
  }

  // Drop generic words (see GENERIC_ID_WORDS above) before using idWords as
  // match evidence in Check 2/3. If EVERY idWord is generic, there is no
  // distinctive show-specific signal to fall back on — leave idWordsForMatch
  // empty rather than reverting to the generic words, so Check 2/3 correctly
  // decline to validate (only Check 1's exact title match can confirm a show
  // whose title is entirely common words).
  const idWordsForMatch = idWords.filter(w => !GENERIC_ID_WORDS.has(w));

  // Check 2: Show ID words. Word-boundary matched (not raw .includes()) for
  // the same reason as Check 3 below — a multi-word idWords list can still
  // rack up 2 coincidental mid-word substring hits in unrelated text (e.g.
  // "arena" inside "quARENAntine" alongside another fragment), which would
  // otherwise validate before Check 3's stricter guard is ever reached.
  if (idWordsForMatch.length >= 2) {
    const matchCount = idWordsForMatch.filter(w => includesAtWordStart(lower, w)).length;
    if (matchCount >= 2 || (matchCount === idWordsForMatch.length)) {
      return { valid: true, confidence: 'medium', reason: `${matchCount}/${idWordsForMatch.length} show ID words found` };
    }
  } else if (idWordsForMatch.length === 1 && idWordsForMatch[0].length > 4) {
    // Single significant word (e.g., "cabaret", "hamilton")
    if (includesAtWordStart(lower, idWordsForMatch[0])) {
      return { valid: true, confidence: 'medium', reason: 'Show name word found' };
    }
  }

  // Check 3: For very long reviews, relax the title-match requirement to a
  // single show-ID word — but NEVER on theater-keyword count alone. A long
  // article about anything theater-adjacent (an obituary, a Tony roundup, an
  // actor profile) trivially racks up 5+ generic keyword hits without ever
  // mentioning the specific show; that rubber-stamped 28 of 39 unrelated NYT
  // articles as "reviews" in task #895 (les-miserables-arena-concert-
  // spectacular-off-broadway-2026/nytimes--richard-sandomir.json was a bike
  // acrobat's obituary that hit theater/west end/act/audience/costume without
  // ever saying "Les Miserables"). Requiring at least one show-ID word keeps
  // the pronoun-heavy-review use case this check exists for, while refusing
  // to validate content that never references the show at all.
  //
  // The word must start at a word boundary (not just appear anywhere as a
  // raw substring) — a plain lower.includes() reopens the exact false-positive
  // hole Check 2's single-word branch already guards against with its
  // length>4 floor: idWords for a show like "rent-2026" is just ["rent"],
  // which is a substring of ordinary words like "diffeRENT" or "appaRENT"
  // that appear in totally unrelated long articles (caught in review).
  // Matching at word-start still allows inflected forms the fallback exists
  // for ("turners" -> "turner's", "come" -> "comes").
  if (text.length > 3000 && idWordsForMatch.length > 0) {
    const hasTheaterContext = THEATER_KEYWORDS.filter(kw => lower.includes(kw)).length >= 5;
    const hasAnyShowWord = idWordsForMatch.some(w => includesAtWordStart(lower, w));
    if (hasTheaterContext && hasAnyShowWord) {
      return { valid: true, confidence: 'low', reason: 'Long review with theater context and partial show-name match' };
    }
  }

  return { valid: false, confidence: 'high', reason: `Show "${showTitle || showId}" not mentioned in text` };
}

/**
 * Common-word show titles that appear naturally in theater criticism.
 * These match frequently in review text without indicating wrong-page scraping.
 * Mirrors the curated set in excerpt-validation.js.
 */
const COMMON_WORD_SHOW_TITLES = new Set([
  // Common English words
  'company', 'doubt', 'network', 'proof', 'sweat', 'closer', 'home', 'nine',
  'cats', 'rent', 'once', 'hair', 'big', 'grease', 'chicago', 'fame',
  'oliver', 'pippin', 'annie', 'carousel', 'contact', 'curtains', 'follies',
  'gypsy', 'tommy', 'ragtime', 'purlie', 'ruined', 'eclipse', 'wings', 'bent',
  'betrayal', 'hero', 'power', 'appropriate', 'beautiful', 'holiday', 'parade',
  'passion', 'spring', 'summer', 'stomp', 'sunset', 'cabaret', 'harvey',
  'the audience', 'master class', 'the performers', 'the present', 'the price',
  'the real thing', 'all the way', 'liberation', 'slave play',
  'bug', 'juno', 'fela', 'fun', 'leap', 'loot',
  'junk', 'high', 'well', 'good', 'match', 'legend', 'broadway', 'the act',
  'the father', 'swept away', 'race', 'rose', 'dream', 'tribute',
  // Common words that cause massive false positives in multi-show detection
  'rain', 'sting', 'care', 'touch', 'soon', 'baby', 'angel', 'working',
  'november', 'brooklyn', 'mail', 'players', 'voices', 'stages', 'data',
  'purpose', 'english', 'giant', 'smash', 'tricks', 'nuts', 'fools',
  'knockout', 'metro', 'plenty', 'grind', 'pride', 'punch', 'spread',
  'shelter', 'scratch', 'smile', 'sugar', 'wanted', 'doubles', 'dude',
  'enemies', 'frozen', 'freak', 'misery', 'orphans', 'rocky', 'rumors',
  'thieves', 'trash', 'warp', 'brothers', 'bully', 'buddy',
  'ambassador', 'steaming', 'monument', 'consumed', 'anonymous',
]);

// BRO-7053: ordinary words and first names that are also show titles and
// matched real London reviews (Speculations: Guardian, Arts Desk). Kept apart
// from the set above so opts.subjectNames:false still reproduces the old rule.
const SUBJECT_MODE_COMMON_WORDS = new Set([
  'still', 'people', 'both', 'right now', 'john', 'jack', 'miles', 'trevor',
]);

// BRO-5373: show titles that are ordinary words ("Tender", "Local", "Miles",
// "The Estate", "The Story") matched lowercase prose and marked real reviews as
// multi-show junk. A junk index or nav page prints titles in Title Case, so
// requiring that keeps the detector's purpose. Off until the corpus audit
// (scripts/audit-multishow-titlecase.js) has measured the flips.
const MULTI_SHOW_REQUIRE_TITLE_CASE = false;
const TITLE_CASE_SMALL_WORDS = new Set(['a', 'an', 'and', 'as', 'at', 'but', 'by', 'for', 'from', 'in', 'into', 'nor', 'of', 'on', 'or', 'over', 'the', 'to', 'upon', 'with']);

/**
 * True when every word of a matched title span, small words aside, starts with
 * an uppercase letter ("The Estate", "Everybody's Talking About Jamie"), so
 * prose like "the estate" or "miles around" does not count as a title.
 * A sentence-initial single word ("Middle ...") still counts.
 */
function titleCaseMatch(span) {
  const words = String(span).split(/\s+/).filter(Boolean);
  let checked = 0;
  for (const [i, w] of words.entries()) {
    const letter = (w.match(/\p{L}/u) || [])[0];
    if (!letter) continue;
    if (i > 0 && TITLE_CASE_SMALL_WORDS.has(w.toLowerCase())) continue;
    checked++;
    if (letter === letter.toLowerCase()) return false;
  }
  return checked > 0;
}

/**
 * BRO-7053: true when a matched title recurs through the body, which marks it
 * as the review's subject matter rather than a listing entry. Needs
 * SUBJECT_MIN_HITS interior occurrences (outside the first and last
 * SUBJECT_EDGE of the text, where nav and footer links live) spread over at
 * least SUBJECT_MIN_SPREAD of the text; a card repeating a title in a row
 * still counts.
 */
const SUBJECT_MIN_HITS = 3;
const SUBJECT_MIN_SPREAD = 0.4;
const SUBJECT_EDGE = 0.1;
// A schedule or deals grid repeats each title densely down a short page; prose
// names recur sparsely. Both bounds keep that listing shape flagged.
const SUBJECT_MIN_TEXT = 1500;
const SUBJECT_MIN_MEAN_GAP = 200;
// Prose mentions arrive in bursts; a schedule row or card list repeats a title
// at an even rhythm. Coefficient of variation of the gaps tells them apart.
const SUBJECT_MIN_GAP_CV = 0.5;
function isSubjectName(hitIndexes, textLength) {
  if (!textLength || textLength < SUBJECT_MIN_TEXT) return false;
  // Header nav and footer links sit at the edges of a junk page; only hits in
  // the interior of the text can show a title recurring through a body.
  const lo = textLength * SUBJECT_EDGE;
  const hi = textLength * (1 - SUBJECT_EDGE);
  const interior = hitIndexes.filter((i) => i >= lo && i <= hi);
  if (interior.length < SUBJECT_MIN_HITS) return false;
  const span = interior[interior.length - 1] - interior[0];
  if (span / textLength < SUBJECT_MIN_SPREAD) return false;
  const gaps = [];
  for (let i = 1; i < interior.length; i++) gaps.push(interior[i] - interior[i - 1]);
  const mean = span / gaps.length;
  if (mean < SUBJECT_MIN_MEAN_GAP) return false;
  const variance = gaps.reduce((a, g) => a + (g - mean) ** 2, 0) / gaps.length;
  return Math.sqrt(variance) / mean >= SUBJECT_MIN_GAP_CV;
}

/**
 * BRO-7053: short captures (a 1.6-3k review) name their subject only once or
 * twice in the interior, so the strict rule above cannot reach them. Two
 * interior hits at least SHORT_SUBJECT_MIN_GAP apart count, but only when few
 * titles qualify: a junk page listing many titles twice would qualify many.
 */
const SHORT_SUBJECT_MAX_TEXT = 3000;
const SHORT_SUBJECT_MIN_TEXT = 1000;
const SHORT_SUBJECT_MIN_GAP = 300;
const SHORT_SUBJECT_MIN_SPREAD = 0.2;
const SHORT_SUBJECT_MAX_TITLES = 4;
function isShortSubjectName(hitIndexes, textLength) {
  if (!textLength || textLength < SHORT_SUBJECT_MIN_TEXT || textLength >= SHORT_SUBJECT_MAX_TEXT) return false;
  const lo = textLength * SUBJECT_EDGE;
  const hi = textLength * (1 - SUBJECT_EDGE);
  const interior = hitIndexes.filter((i) => i >= lo && i <= hi);
  if (interior.length < 2) return false;
  const span = interior[interior.length - 1] - interior[0];
  if (span < SHORT_SUBJECT_MIN_GAP || span / textLength < SHORT_SUBJECT_MIN_SPREAD) return false;
  // Every gap must be wide: a card repeating a title in a row stays flagged.
  for (let i = 1; i < interior.length; i++) if (interior[i] - interior[i - 1] < SHORT_SUBJECT_MIN_GAP) return false;
  return true;
}

/**
 * BRO-10459: one mention is one show. "Midnight at the Never Get" also matches
 * the title "Midnight", and counting both pushed real reviews over the
 * multi-show limit. Drops a title when every place it was found lies inside a
 * longer title that is counted in its place, or that is skipped on purpose (the
 * show under review, a common-word title, a subject name). A longer title the
 * matcher misses ("Oh, Mary!": \b fails after "!") hides nothing, so its mention
 * still counts once. A title that also stands alone keeps all its hits, so the
 * count can only fall.
 */
function dropNestedTitles(candidates, skippedTitles, text) {
  const cache = new Map();
  const owners = [...candidates.map((c) => c.show), ...skippedTitles];
  return candidates.filter(({ show, hits }) => {
    const spans = longerTitleSpans(text, show, owners, cache);
    return spans.length === 0 || !hits.every((at) => insideSpan(spans, at, show.length));
  });
}

/**
 * Detect if text contains references to multiple different Broadway shows
 * This indicates a 404/index page or navigation junk, not a single review
 *
 * @param {string} text - Text to check
 * @param {string} [expectedShowId] - The show this review should be about (excluded from count)
 * @param {{ requireTitleCase?: boolean, subjectNames?: boolean, nestedTitles?: boolean }} [opts] - subjectNames:
 *   false turns off the BRO-7053 subject-name exemption (replay audits only). nestedTitles: false
 *   counts a title inside a longer one again (BRO-10459, replay audits only). requireTitleCase: a title
 *   counts only where it appears in Title Case (see titleCaseMatch, BRO-5373).
 *   Defaults to MULTI_SHOW_REQUIRE_TITLE_CASE.
 * @returns {{ detected: boolean, showsFound: string[], reason: string | null }}
 */
function detectMultiShowContent(text, expectedShowId, opts = {}) {
  const requireTitleCase = opts.requireTitleCase === undefined ? MULTI_SHOW_REQUIRE_TITLE_CASE : !!opts.requireTitleCase;
  const subjectNames = opts.subjectNames !== false; // false reproduces the pre-BRO-7053 rule for replay audits
  if (!text || text.length < 200) {
    return { detected: false, showsFound: [], reason: null };
  }

  const lower = text.toLowerCase();

  // Extract the expected show's key words to exclude them. Lowercase so the
  // downstream substring check matches the lowercase titles from shows.json —
  // a title-case showId like 'Hamilton' would otherwise fail to filter out the
  // 'hamilton' entry and show up as an unexpected additional mention.
  //
  // Strip the CATEGORY suffix as well as the year. These words are venue
  // classification, not title, and they are generic enough to swallow real
  // titles through the bidirectional substring test below: for
  // 'holy-fool-off-west-end-2026' the bare year-strip yields
  // ['holy','fool','west'], and 'west' then excludes 30 unrelated shows from
  // the mention count ('west side story', 'true west', 'the lonesome west',
  // and — via the substring test — 'merrily we roll along'). Excluding shows
  // that ARE genuinely other shows makes the junk-page detector weaker on
  // exactly the London ids that carry a suffix. Same strip order and category
  // list as browser-recovery-helpers.js:168.
  const expectedWords = expectedShowId
    ? expectedShowId
        .toLowerCase()
        .replace(/-\d{4}$/, '')
        .replace(/-(off-west-end|west-end|off-broadway|regional)$/, '')
        .split('-')
        .filter(w => w.length > 3)
    : [];

  // Find which shows are mentioned, excluding common-word titles.
  // Use word-boundary matching to prevent "elling" matching "compelling",
  // "sting" matching "interesting", "touch" matching "touching", etc.
  // CURRENT_BROADWAY_SHOWS is deduped at construction (loadBroadwayShows), so
  // one entry here == one distinct title, and foundShows.length is a count of
  // DIFFERENT shows rather than of productions.
  const matched = [];
  const skipped = []; // titles not counted on purpose; they still own what they contain
  for (const show of CURRENT_BROADWAY_SHOWS) {
    // Skip common English words that happen to be show titles
    if (COMMON_WORD_SHOW_TITLES.has(show)) { skipped.push(show); continue; }
    if (subjectNames && SUBJECT_MODE_COMMON_WORDS.has(show)) { skipped.push(show); continue; }

    // Skip if this is the expected show
    const showWords = show.split(/\s+/);
    const isExpectedShow = expectedWords.some(ew => showWords.some(sw => sw.includes(ew) || ew.includes(sw)));
    if (isExpectedShow) {
      // The test above is loose ("A View from the Bridge" is skipped for any show id with an "a" in it), so a
      // title may absorb a shorter one only when it is made of the id's words, or the id of its words
      // ("Stranger Things: The First Shadow" under stranger-things-2024).
      const words = showWords.map((w) => w.replace(/[^\p{L}\p{N}]+/gu, '')).filter((w) => w.length > 3);
      if ((words.length > 0 && words.every((w) => expectedWords.includes(w))) || expectedWords.every((w) => words.includes(w))) skipped.push(show);
      continue;
    }

    // Use word-boundary regex instead of substring matching
    const escaped = show.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`\\b${escaped}\\b`, 'gi');
    const hits = [];
    for (const m of text.matchAll(regex)) {
      if (requireTitleCase && !titleCaseMatch(m[0])) continue;
      // BRO-7053: a single-word title written entirely in lowercase is prose
      // ("a stalker", "imitations"); listings and nav name shows in Title Case or caps.
      if (subjectNames && showWords.length === 1 && m[0] === m[0].toLowerCase()) continue;
      hits.push(m.index);
    }
    if (hits.length === 0) continue;
    // BRO-7053: a name the article keeps coming back to across its whole body
    // is the review's SUBJECT (Marilyn, Dorothy, Kilgallen in a play about
    // Monroe), not a cross-show mention. A junk index or sidebar lists each
    // title once or twice, or clusters repeats inside one card.
    if (subjectNames && isSubjectName(hits, text.length)) { skipped.push(show); continue; }
    matched.push({ show, hits });
  }
  const candidates = opts.nestedTitles === false ? matched : dropNestedTitles(matched, skipped, text);
  const threshold = text.length < 1000 ? 3
    : text.length < 3000 ? 5
    : text.length < 5000 ? 7
    : text.length < 8000 ? 10
    : 15;
  // Short captures: few repeated names are the subject; many mean a listing.
  // The titles that do NOT qualify must stay well under the threshold, so a
  // header/footer strip around a card grid cannot hide behind its repeats.
  const shortSubjects = subjectNames ? candidates.filter((c) => isShortSubjectName(c.hits, text.length)) : [];
  const leftover = candidates.length - shortSubjects.length;
  const exempt = shortSubjects.length > 0 && shortSubjects.length <= SHORT_SUBJECT_MAX_TITLES && leftover <= threshold - 3 ? new Set(shortSubjects.map((c) => c.show)) : new Set();
  const foundShows = candidates.filter((c) => !exempt.has(c.show)).map((c) => c.show);

  // Scale threshold by text length — critics routinely reference other shows for comparison
  // Short text (< 1000 chars) with 3+ shows = likely junk page
  // Long reviews (5000+ chars) are substantial articles where many references are normal
  if (foundShows.length >= threshold) {
    return {
      detected: true,
      showsFound: foundShows,
      reason: `Multiple shows mentioned (${foundShows.length}): ${foundShows.slice(0, 5).join(', ')}${foundShows.length > 5 ? '...' : ''}`
    };
  }

  return { detected: false, showsFound: foundShows, reason: null };
}

/** What follows the venue in a listing line: "…, London, until 22 January 2022". No sentence end before "until". */
const LISTING_MONTH = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
const LISTING_TAIL_RE = new RegExp(`^[^.!?\\n]{0,60}\\b(?:until|to|through)\\s+(?:\\d{1,2}(?:st|nd|rd|th)?\\s+${LISTING_MONTH}|${LISTING_MONTH}\\s+\\d{1,2})\\b`);
/** Listing lines this close together (characters) are one block. Glued articles have a whole review between theirs. */
const LISTINGS_BLOCK_GAP = 200;
/** A closing block has a review before it and next to nothing after it. A page that is all listings has neither. */
const MIN_CHARS_BEFORE_LISTINGS = 1500;
const MAX_CHARS_AFTER_LISTINGS = 800;

/**
 * A critic's column on several shows ends with one line per show ("Best of Enemies is at the Young Vic, London, until
 * 22 January 2022"). Those lines are one article's listings block, so the block counts as one boundary (BRO-10544: every
 * three-show Observer column was refused as glued articles). Only the block that closes the text is joined.
 * @param {string} text
 * @param {{index:number, match:string}[]} matches - sorted by index, not overlapping
 */
function collapseClosingListings(text, matches) {
  const endOf = (m) => m.index + m.match.length;
  const isListing = (m) => LISTING_TAIL_RE.test(text.slice(endOf(m), endOf(m) + 120));
  let first = matches.length - 1;
  if (first < 1 || !isListing(matches[first]) || text.length - endOf(matches[first]) > MAX_CHARS_AFTER_LISTINGS) return matches;
  while (first > 0 && isListing(matches[first - 1]) && matches[first].index - endOf(matches[first - 1]) <= LISTINGS_BLOCK_GAP) first--;
  return matches[first].index < MIN_CHARS_BEFORE_LISTINGS ? matches : matches.slice(0, first + 1);
}

/**
 * Detect if text has multiple articles concatenated together
 * This happens when scrapers include "related articles" or "more reviews" sections
 *
 * @param {string} text - Text to check
 * @param {string} [expectedShowId] - The show this review should be about
 * @returns {{ detected: boolean, reason: string | null, truncateAt: number | null }}
 */
function detectConcatenatedArticles(text, expectedShowId) {
  if (!text || text.length < 500) {
    return { detected: false, reason: null, truncateAt: null };
  }

  // Count article boundary patterns
  let boundaryMatches = [];
  for (const pattern of ARTICLE_BOUNDARY_PATTERNS) {
    // Reset regex lastIndex for global patterns
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      boundaryMatches.push({ index: match.index, match: match[0] });
    }
  }

  // Dedupe: a review that mentions "at the Nederlander Theatre" 4x (opening
  // paragraph, lede, press-info footer, photo credit) shouldn't register as
  // 4 boundaries — that's one article discussing one theater. True concatenation
  // has matches with DIFFERENT captured content. Count unique matches only.
  // Regression signal: TRL Schmigadoon review 2026-04-23 had 4 "at the
  // Nederlander" mentions, tripped the 3+ gate, got classified as scraper_garbage
  // and silently skipped. See memory/feedback_article_boundary_dedupe.md.
  // BRO-9452: the patterns overlap, so the one phrase "now playing at the
  // Barrymore Theatre" matches three of them and used to count as three
  // boundaries on its own. Matches that share text are one boundary.
  boundaryMatches.sort((a, b) => a.index - b.index || b.match.length - a.match.length);
  let coveredTo = -1;
  boundaryMatches = boundaryMatches.filter((m) => {
    const overlaps = m.index < coveredTo;
    coveredTo = Math.max(coveredTo, m.index + m.match.length);
    return !overlaps;
  });
  boundaryMatches = collapseClosingListings(text, boundaryMatches);
  const uniqueMatchStrings = new Set(
    boundaryMatches.map(m => m.match.toLowerCase().replace(/\s+/g, ' ').trim())
  );
  const uniqueMatchCount = uniqueMatchStrings.size;

  // If we have 3+ UNIQUE article boundary patterns, likely concatenated.
  // (Single-article review can repeat the same theater or phrase multiple
  // times; that's fine. True concatenation has different signatures.)
  if (uniqueMatchCount >= 3) {
    // The first boundary after position 500 is likely where concatenation starts
    const firstBoundary = boundaryMatches.find(m => m.index > 500);
    if (firstBoundary) {
      return {
        detected: true,
        reason: `Multiple article boundaries detected (${uniqueMatchCount} unique of ${boundaryMatches.length} total)`,
        truncateAt: firstBoundary.index
      };
    }
  }

  // Also check for multiple different shows combined with short article teasers
  const multiShow = detectMultiShowContent(text, expectedShowId);
  if (multiShow.detected && multiShow.showsFound.length >= 2) {
    // Find where the first "other show" is mentioned
    const lower = text.toLowerCase();
    let earliestOtherShow = text.length;
    for (const show of multiShow.showsFound) {
      const idx = lower.indexOf(show);
      if (idx > 500 && idx < earliestOtherShow) {
        earliestOtherShow = idx;
      }
    }
    if (earliestOtherShow < text.length) {
      // Look for sentence boundary before the other show mention
      const beforeOther = text.substring(0, earliestOtherShow);
      const lastPeriod = beforeOther.lastIndexOf('. ');
      const truncateAt = lastPeriod > 500 ? lastPeriod + 1 : earliestOtherShow;

      return {
        detected: true,
        reason: `Other shows detected in text: ${multiShow.showsFound.join(', ')}`,
        truncateAt
      };
    }
  }

  return { detected: false, reason: null, truncateAt: null };
}

/**
 * Patterns indicating horror/film content (common scraping mistake where
 * a movie review got attributed to a Broadway show). NOT auto-rejecting —
 * detectHorrorFilmContent requires the text to ALSO lack 3+ theater keywords.
 *
 * Full-corpus audit 2026-04-24: the bare patterns fire on 312 reviews, but
 * the keyword guard absorbs 100% — zero pass through to rejection. Kept at
 * module scope so the regex-FP audit harness can gate them.
 * @type {RegExp[]}
 */
const HORROR_FILM_PATTERNS = [
  /insidious/i,
  /horror\s*(film|movie|sequel)/i,
  /terrifying\s+sequel/i,
  /haunted\s+(family|house|lambert)/i,
  /spirit\s+world/i,
  /scary\s+movies?/i,
  /horror\s+film/i,
];

/**
 * Check if text contains indicators of a horror/film review (common scraping mistake)
 * @param {string} text - Text to check
 * @returns {{ detected: boolean, reason: string | null }}
 */
function detectHorrorFilmContent(text) {
  const lower = text.toLowerCase();

  for (const pattern of HORROR_FILM_PATTERNS) {
    const match = text.match(pattern);
    if (match) {
      // Make sure this isn't a legitimate theater review that mentions horror elements
      // Check if there are also theater keywords
      const hasTheaterKeywords = THEATER_KEYWORDS.filter(kw => lower.includes(kw)).length >= 3;
      if (!hasTheaterKeywords) {
        return { detected: true, reason: `Horror/film content detected: "${match[0]}"` };
      }
    }
  }

  return { detected: false, reason: null };
}

/**
 * BRO-4429: strip a leading JSON array/object blob (a wayback-recovery fetch of
 * standard.co.uk prepended ~5KB of homepage JSON — `[{"id":"...`). Returns the
 * text after the balanced blob; unchanged when there is no leading blob of 200+
 * chars. String-aware bracket matching, so braces inside JSON strings are fine.
 */
function stripLeadingJsonBlob(text) {
  if (typeof text !== 'string') return text;
  const m = /^\s*[\[{]\s*\{?\s*"[\w$-]+"\s*:/.exec(text);
  if (!m) return text;
  const start = text.search(/\S/);
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') {
      depth--;
      if (depth === 0) {
        if (i + 1 - start < 200) return text;
        return text.slice(i + 1).trim();
      }
    }
  }
  // Unbalanced (truncated blob): the whole text is JSON, nothing to keep.
  return text.length - start >= 200 ? '' : text;
}

/**
 * Fetch debris that sits AHEAD of the review: a leading JSON blob (BRO-4429)
 * and Dow Jones page chrome (BRO-5198). Read-side callers judge the review
 * after it; text-quality's cleaner stores the text without it.
 * @param {string} text
 * @returns {string}
 */
function stripLeadingFetchDebris(text) {
  return stripMidTextChromeBlocks(stripDowJonesReprintChrome(stripLeadingJsonBlob(text)));
}

/**
 * BRO-6716: a consent-manager panel saved ahead of the article (CookieYes-style
 * "We use cookies..." plus one paragraph per cookie category). Returns the text
 * after the leading run of consent paragraphs, or the text unchanged when it
 * does not open with one. isGarbageContent judges what follows; a banner with
 * no article behind it stays garbage. Found on theatermania (titanique-2026),
 * whose 21K review sat behind 1.1K of banner and was dropped as garbage.
 */
const CONSENT_PARAGRAPH_RE = /\bcookies?\b|\bconsent\b|\bgdpr\b|privacy (?:preferences|settings|policy)|accept all|reject all|always active/i;
function stripLeadingCookieConsentBlock(text) {
  if (typeof text !== 'string' || !detectCookieConsent(text).detected) return text;
  const paras = text.split(/\n+/);
  let i = 0;
  while (i < paras.length) {
    const p = paras[i].trim();
    if (CONSENT_PARAGRAPH_RE.test(p) || (p.length < 40 && i > 0)) { i++; continue; }
    break;
  }
  return i > 0 ? paras.slice(i).join('\n\n') : text;
}

/**
 * BRO-9639: stored or fetched text that carries page script/CSS. `removable` is true when
 * stripScriptResidue() can cut it (the review survives); false means the text is script
 * all the way down (or a raw HTML dump) and needs a refetch.
 */
function detectScriptResidue(text) {
  const markers = countScriptMarkers(text);
  if (typeof text !== 'string' || markers < 6) return { detected: false, markers, removable: false };
  const stripped = stripScriptResidue(text);
  return { detected: true, markers, removable: stripped !== text && stripped.trim().length >= 100, cleanedLength: stripped.length };
}

/**
 * Main function to check if content is garbage/invalid
 *
 * @param {string} text - The fullText content to check
 * @returns {{ isGarbage: boolean, reason: string }}
 */
function isGarbageContent(text) {
  // Null/undefined check
  if (text === null || text === undefined) {
    return { isGarbage: true, reason: 'No content (null or undefined)' };
  }

  // BRO-4429: a leading JSON blob is fetch debris, not review prose. Judge the
  // text after it; a blob with nothing real behind it is garbage.
  if (typeof text === 'string') {
    const stripped = stripLeadingJsonBlob(text);
    if (stripped !== text) {
      if (stripped.trim().length < 100) {
        return { isGarbage: true, reason: 'JSON blob with no article text behind it' };
      }
      text = stripped;
    }
  }

  // BRO-5198: Dow Jones chrome (WSJ registration interstitial, nav rail, print
  // header) ahead of the review. Judge the review after it; the interstitial
  // with no review behind it, or one still mixed into the text, is garbage.
  if (typeof text === 'string') {
    const stripped = stripDowJonesReprintChrome(text);
    if (stripped !== text) {
      if (stripped.trim().length < 100) {
        return { isGarbage: true, reason: 'WSJ registration interstitial / Dow Jones page chrome with no review behind it' };
      }
      text = stripped;
    }
    const interstitial = detectWsjRegistrationInterstitial(text);
    if (interstitial.detected) {
      return { isGarbage: true, reason: `WSJ registration interstitial: "${interstitial.match}"` };
    }
  }

  // BRO-6716: a consent banner ahead of the article. Judge the article after
  // it; a banner with too little behind it falls through to the cookie check.
  if (typeof text === 'string') {
    const stripped = stripLeadingCookieConsentBlock(text);
    if (stripped !== text && stripped.trim().length >= 1500 && _countTheaterKeywords(stripped, SUBSTANTIAL_KEYWORD_MIN) >= SUBSTANTIAL_KEYWORD_MIN) text = stripped;
  }

  // BRO-5684: known mid-article publisher chrome blocks are not review prose.
  text = stripMidTextChromeBlocks(text);

  // BRO-9639: page JavaScript/CSS saved as text. Judge the article around it; a page of script with
  // nothing readable behind it is garbage.
  if (typeof text === 'string' && countScriptMarkers(text) >= 6) {
    const stripped = stripScriptResidue(text);
    if (stripped !== text) text = stripped;
    else if (countScriptMarkers(text) >= 10 && countScriptMarkers(text) * 400 > text.length) {
      return { isGarbage: true, reason: 'Page script or style code with no article text behind it' };
    }
  }

  // Empty or whitespace-only
  const trimmed = (typeof text === 'string') ? text.trim() : '';
  if (trimmed.length === 0) {
    return { isGarbage: true, reason: 'Empty content (no text)' };
  }

  // Very short content (less than 100 chars)
  if (trimmed.length < 100) {
    return { isGarbage: true, reason: `Content too short (${trimmed.length} chars)` };
  }

  // Mostly whitespace — real reviews have >30% non-whitespace characters
  const nonWhitespace = trimmed.replace(/\s/g, '').length;
  if (nonWhitespace < trimmed.length * 0.3 && nonWhitespace < 500) {
    return { isGarbage: true, reason: `Mostly whitespace (${nonWhitespace} non-ws chars out of ${trimmed.length})` };
  }

  // Position-aware check: for ad blocker, paywall, newsletter, and legal patterns,
  // only flag as garbage if the pattern appears in the FRONT of the text.
  // If the pattern is trailing junk on an otherwise valid review, don't reject the
  // entire review: collect-review-texts.js calls stripExemptedChrome() (below) right after
  // cleanText(), which removes the exempted line. cleanText() itself does NOT cover these.
  const hasSubstantialReviewContent = trimmed.length >= 500 && _countTheaterKeywords(trimmed, SUBSTANTIAL_KEYWORD_MIN) >= SUBSTANTIAL_KEYWORD_MIN;

  // Check for cookie consent / GDPR banner — always garbage, even with theater keywords
  // (consent text contains generic words like "show", "performance" that fool keyword checks)
  const cookieConsent = detectCookieConsent(text);
  if (cookieConsent.detected) {
    return { isGarbage: true, reason: `Cookie consent/GDPR banner: "${cookieConsent.match}"` };
  }

  // Buried chrome-dump scan. detectCookieConsent and the legal no-review branch
  // both only look at the first 500 chars; a long nav-chrome prefix can push the
  // cookie/legal/paywall marker past that window on a page that is entirely
  // chrome (no review). Mirror the 404 STRONG_ERROR scan, but gate hard on
  // (a) NO substantial review content — there's no review prose to protect — and
  // (b) the marker not being trailing junk, so a footer link/banner on a short
  // real review is never flagged. Both conditions hold only for true chrome dumps.
  if (!hasSubstantialReviewContent) {
    const strongChrome = detectStrongChromeDumpAnywhere(trimmed);
    if (strongChrome.detected && !_isPatternInTrailingJunk(trimmed, strongChrome.match)) {
      return { isGarbage: true, reason: `Chrome-dump page (buried marker): "${strongChrome.match}"` };
    }
  }

  // Check for ad blocker message
  const adBlocker = detectAdBlocker(text);
  if (adBlocker.detected) {
    if (hasSubstantialReviewContent && _isPatternInTrailingJunk(text, adBlocker.match)) {
      // Ad blocker message is trailing junk — stripExemptedChrome() removes it on the collect-review-texts.js path
    } else {
      return { isGarbage: true, reason: `Ad blocker message: "${adBlocker.match}"` };
    }
  }

  // Registration-wall stub (BRO-6190): sign-up form text right behind a
  // byline/standfirst. Not review prose whatever its length or keywords.
  if (require('./paywall-detector').isRegistrationWallStub(text)) {
    return { isGarbage: true, reason: 'Registration wall stub: sign-up form text instead of a review' };
  }

  // Check for paywall
  const paywall = detectPaywall(text);
  if (paywall.detected) {
    if (hasSubstantialReviewContent && _isPatternInTrailingJunk(text, paywall.match)) {
      // Paywall prompt is trailing junk — stripExemptedChrome() removes it on the collect-review-texts.js path
    } else if (hasSubstantialReviewContent && _isPaywallPhraseInProse(text)) {
      // The phrase is ordinary prose in the review ("Members Only jacket"), not a wall.
    } else {
      return { isGarbage: true, reason: `Paywall/subscription prompt: "${paywall.match}"` };
    }
  }

  // Check for 404/error page
  // For longer texts (>500 chars), only check the first 300 meaningful chars — real reviews
  // may contain phrases like "has been removed" in legitimate theatrical context.
  // Collapse whitespace first so leading blank lines don't consume the check window.
  const collapsedForErrorCheck = trimmed.replace(/\s+/g, ' ');
  const errorCheckText = collapsedForErrorCheck.length > 500
    ? collapsedForErrorCheck.substring(0, 300)
    : collapsedForErrorCheck;
  const errorPage = detectErrorPage(errorCheckText);
  if (errorPage.detected) {
    return { isGarbage: true, reason: `Error/404 page: "${errorPage.match}"` };
  }

  // Strong error-page signatures scanned over the WHOLE body (not just the first
  // 300 chars). Catches 404 pages whose error marker is buried after a long
  // nav-chrome prefix (Variety mega-menu, etc.) — the 300-char window above
  // misses those. Only the unambiguous phrases (FP-safe corpus-wide).
  const strongError = detectStrongErrorPageAnywhere(collapsedForErrorCheck);
  if (strongError.detected) {
    return { isGarbage: true, reason: `Error/404 page (body): "${strongError.match}"` };
  }

  const strongWsjTruncation = detectStrongWsjArchiveTruncationAnywhere(collapsedForErrorCheck);
  if (strongWsjTruncation.detected) {
    return { isGarbage: true, reason: `WSJ archive dump truncated at interstitial: "${strongWsjTruncation.match}"` };
  }

  // Check for legal/privacy page
  // For longer texts, only flag if pattern is in the front — real reviews
  // often have "All Rights Reserved" or copyright as footer boilerplate.
  const legalPage = detectLegalPage(text);
  if (legalPage.detected) {
    if (hasSubstantialReviewContent && _isPatternInTrailingJunk(text, legalPage.match)) {
      // Legal/copyright is trailing junk — stripExemptedChrome() removes it on the collect-review-texts.js path
    } else if (trimmed.length > 1000) {
      // For long texts without review content, only check the first 500 chars
      const legalFrontCheck = detectLegalPage(trimmed.substring(0, 500));
      if (legalFrontCheck.detected) {
        return { isGarbage: true, reason: `Legal/privacy page: "${legalFrontCheck.match}"` };
      }
    } else {
      return { isGarbage: true, reason: `Legal/privacy page: "${legalPage.match}"` };
    }
  }

  // Check for newsletter form
  const newsletter = detectNewsletter(text);
  if (newsletter.detected) {
    if (hasSubstantialReviewContent && _isPatternInTrailingJunk(text, newsletter.match)) {
      // Newsletter form is trailing junk — stripExemptedChrome() removes it on the collect-review-texts.js path
    } else if (hasSubstantialReviewContent && _isPatternInLeadingJunk(text, newsletter.match)) {
      // Newsletter form is leading junk (e.g., TimeOut "Thanks for subscribing!" header) — stripExemptedChrome() removes it
    } else if (hasSubstantialReviewContent && _isEmbeddedNewsletterBox(text)) {
      // Inline sign-up box with review prose on both sides (Queerty Girlfriend).
    } else {
      return { isGarbage: true, reason: `Newsletter form: "${newsletter.match}"` };
    }
  }

  // Listing / search / tag-archive page stored as a review (BRO-5375)
  const listing = detectListingPageText(trimmed);
  if (listing.detected) {
    return { isGarbage: true, reason: `Listing/search page: "${listing.match}"` };
  }

  // Check for URL-only content
  const urlOnly = detectUrlOnly(text);
  if (urlOnly.detected) {
    return { isGarbage: true, reason: urlOnly.reason };
  }

  // Check for navigation junk
  const navJunk = detectNavigationJunk(text);
  if (navJunk.detected) {
    return { isGarbage: true, reason: `Navigation junk (${navJunk.matches.length} patterns matched)` };
  }

  // Check for horror/film content (common scraping error)
  const horrorContent = detectHorrorFilmContent(text);
  if (horrorContent.detected) {
    return { isGarbage: true, reason: horrorContent.reason };
  }

  // Content passes all garbage checks
  return { isGarbage: false, reason: 'Content appears valid' };
}

/**
 * Count theater keywords in text (fast heuristic for review content detection)
 * @param {string} text
 * @returns {number}
 */
function _countTheaterKeywords(text, cap = Infinity) {
  // BRO-8012: every caller only asks ">= 3", so stop counting at the cap
  // instead of scanning all 47 keywords (a hot path of the rebuild tier pass).
  const lower = text.toLowerCase();
  let n = 0;
  for (const kw of THEATER_KEYWORDS) {
    if (lower.includes(kw) && ++n >= cap) break;
  }
  return n;
}

const EMBEDDED_PROMO_SIDE_CHARS = 800;
// Past this length a "review" is usually a whole-page dump (classifieds,
// archive index), so neither exemption below applies.
const EMBEDDED_PROMO_MAX_CHARS = 20000;
const PROMO_CONTROL_RE = /\b(?:subscri(?:be|bers?|ptions?)|membership|unlimited|digital access|view plans|start your|join now|support our|sign[ -]?in|log[ -]?in|register|already have an account|free articles?|create (?:a|an) (?:free )?account|unlock|continue reading|to (?:read|access|view) (?:this|the|more|full))\b/i;
const AFTER_CHROME_RE = /\b(?:more from this author|related (?:articles|stories|reviews|posts)|you may also like|cookies?|privacy policy|leave a reply|comments?|share this|advertisement|read more|follow us|tags:)/i;
// Only these paywall patterns can also be ordinary words in a review. The
// rest ("sign in to read", "subscribe to continue", "already a subscriber")
// are wall text wherever they appear, so they are never exempted as prose.
const PROSE_ELIGIBLE_PAYWALL = new Set([
  String(/\bmembers?\s+only/i),
  String(/premium\s+(content|article|access)/i),
  String(/become\s+a\s+(member|subscriber)/i),
  String(/free\s+trial/i),
  String(/\bpaywall\b/i),
  String(/with\s+a\s+\w+\s+subscription/i),
]);

/** Every occurrence of every pattern: [{ pattern, index, match }]. */
function _allPatternHits(text, patterns) {
  const hits = [];
  for (const pattern of patterns) {
    const flags = pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g';
    const re = new RegExp(pattern.source, flags);
    for (const m of text.matchAll(re)) {
      if (!m[0]) continue;
      hits.push({ pattern, index: m.index, match: m[0] });
    }
  }
  return hits;
}

function _isProseHit(text, hit) {
  if (!PROSE_ELIGIBLE_PAYWALL.has(String(hit.pattern))) return false;
  // "with a Netflix subscription" (a brand, mid-sentence) is prose; the same
  // pattern with a lowercase word ("with a digital subscription") is a pitch.
  const brandSubscription = /^with\s+a\s+\p{Lu}\w*\s+subscription$/iu.test(hit.match)
    && /^with\s+a\s+\p{Lu}/u.test(hit.match);
  if (!brandSubscription && PROMO_CONTROL_RE.test(hit.match)) return false;
  const before = text.slice(Math.max(0, hit.index - 150), hit.index);
  const after = text.slice(hit.index + hit.match.length, hit.index + hit.match.length + 150);
  const prevWord = (before.match(/([\p{L}']+)[\s,]*$/u) || [])[1] || '';
  const nextWord = (after.match(/^[\s,]*([\p{L}']+)/u) || [])[1] || '';
  if (!/^\p{Ll}/u.test(prevWord) || !/^\p{Ll}/u.test(nextWord)) return false;
  return !PROMO_CONTROL_RE.test(before) && !PROMO_CONTROL_RE.test(after);
}

/**
 * Paywall phrases used as ordinary prose inside a review ("plaid pants,
 * lavender shirt and Members Only jacket", NYSR American Buffalo). EVERY hit of
 * EVERY paywall pattern must be either trailing junk (past 60% of the text) or
 * a prose-eligible phrase sitting mid-sentence (lowercase word right before and
 * after) with no sign-in/subscribe control text within 150 chars. One real wall
 * anywhere keeps the file garbage. Real reviews were held off the site as
 * garbage for this (BRO-9516, Dec 2026).
 */
function _isPaywallPhraseInProse(text) {
  if (typeof text !== 'string' || text.length > EMBEDDED_PROMO_MAX_CHARS) return false;
  const hits = _allPatternHits(text, PAYWALL_PATTERNS);
  if (!hits.length) return false;
  let sawProse = false;
  for (const hit of hits) {
    if (_isProseHit(text, hit)) { sawProse = true; continue; }
    if (hit.index > text.length * 0.6) continue;
    return false;
  }
  return sawProse;
}

function _isEmbeddedNewsletterHit(text, hit) {
  const before = text.slice(0, hit.index);
  const after = text.slice(hit.index + hit.match.length);
  if (before.trim().length < EMBEDDED_PROMO_SIDE_CHARS || after.trim().length < EMBEDDED_PROMO_SIDE_CHARS) return false;
  if (_countTheaterKeywords(before, SUBSTANTIAL_KEYWORD_MIN) < SUBSTANTIAL_KEYWORD_MIN) return false;
  if (_countTheaterKeywords(after, SUBSTANTIAL_KEYWORD_MIN) < SUBSTANTIAL_KEYWORD_MIN) return false;
  // The box's own copy sits at the start of this window. Fine print there
  // ("privacy policy") rejects the exemption, which errs toward garbage.
  const head = after.slice(0, 1500);
  if (AFTER_CHROME_RE.test(head)) return false;
  const sentences = (head.match(/[\p{L}\d)][.!?]["”’]?\s+["“]?\p{Lu}\p{Ll}/gu) || []).length;
  return sentences >= 5;
}

/**
 * Inline newsletter sign-up boxes inside a review (Queerty Girlfriend). EVERY
 * hit of EVERY newsletter pattern must be leading junk (first 20%), trailing
 * junk (past 60%), or a box with at least EMBEDDED_PROMO_SIDE_CHARS of review
 * text before it and review PROSE after it (sentences, with no related-article
 * links, share bar, comments box or cookie banner in the next 1500 chars).
 */
function _isEmbeddedNewsletterBox(text) {
  if (typeof text !== 'string' || text.length > EMBEDDED_PROMO_MAX_CHARS) return false;
  const hits = _allPatternHits(text, NEWSLETTER_PATTERNS);
  if (!hits.length) return false;
  let sawBox = false;
  for (const hit of hits) {
    if (hit.index < text.length * 0.2 || hit.index > text.length * 0.6) continue;
    if (_isEmbeddedNewsletterHit(text, hit)) { sawBox = true; continue; }
    return false;
  }
  return sawBox;
}

/**
 * Check if a matched pattern appears in the trailing portion (last 40%) of text.
 * Used to distinguish "page IS garbage" from "review WITH trailing junk".
 * @param {string} text - Full text
 * @param {string} matchStr - The matched pattern string
 * @returns {boolean}
 */
function _isPatternInTrailingJunk(text, matchStr) {
  if (!matchStr) return false;
  const idx = text.lastIndexOf(matchStr);
  if (idx < 0) {
    // Pattern was found via regex — search case-insensitively
    const lowerIdx = text.toLowerCase().lastIndexOf(matchStr.toLowerCase());
    if (lowerIdx < 0) return false;
    return lowerIdx > text.length * 0.6;
  }
  return idx > text.length * 0.6;
}

/**
 * Check if a matched pattern appears in the leading portion (first 20%) of text.
 * Used to detect leading newsletter headers on otherwise valid reviews.
 * @param {string} text - Full text
 * @param {string} matchStr - The matched pattern string
 * @returns {boolean}
 */
function _isPatternInLeadingJunk(text, matchStr) {
  if (!matchStr) return false;
  const idx = text.indexOf(matchStr);
  if (idx < 0) {
    const lowerIdx = text.toLowerCase().indexOf(matchStr.toLowerCase());
    if (lowerIdx < 0) return false;
    return lowerIdx < text.length * 0.2;
  }
  return idx < text.length * 0.2;
}

/**
 * Check if text has theater-related review content
 *
 * @param {string} text - Text to check
 * @returns {{ hasReviewContent: boolean, keywordsFound: string[], confidence: 'high' | 'medium' | 'low' }}
 */
function hasReviewContent(text) {
  if (!text || text.trim().length === 0) {
    return { hasReviewContent: false, keywordsFound: [], confidence: 'high' };
  }

  const lower = text.toLowerCase();
  const found = THEATER_KEYWORDS.filter(kw => lower.includes(kw));

  // Determine confidence based on keyword count
  let confidence;
  if (found.length >= 5) {
    confidence = 'high';
  } else if (found.length >= 2) {
    confidence = 'medium';
  } else {
    confidence = 'low';
  }

  return {
    hasReviewContent: found.length > 0,
    keywordsFound: found,
    confidence
  };
}

/**
 * Comprehensive text quality assessment
 *
 * @param {string} text - The fullText content to assess
 * @param {string} [showId] - Optional show ID for additional checks (e.g., "back-to-the-future-2023")
 * @param {string} [showTitle] - Optional show title for additional checks (human readable)
 * @returns {{ quality: 'valid' | 'garbage' | 'suspicious', confidence: 'high' | 'medium' | 'low', issues: string[] }}
 */
// On since 2026-10-15 (BRO-5395): scripts/audit-multishow-titlecase.js --rule=url
// over the corpus (6 shards) listed 56 garbage -> valid changes, each read by
// hand against its url and date (all real reviews of the filed production).
const USE_URL_SHOW_EVIDENCE = true;
const URL_TITLE_STOP_WORDS = new Set(['the', 'a', 'an', 'and', 'of', 'at', 'in', 'on', 'to', 'for', 'with', 'musical', 'play']);

function slugTokens(s) {
  return String(s || '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/['\u2018\u2019`]/g, '')
    .split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * True when a review url's path names the show: every significant word of the
 * title appears as a path token ("standing-skys-edge-national-theatre-review"
 * for "Standing at the Sky's Edge"). A one-word title also needs "review" in
 * the path, so a bare /company/ or /home/ page never counts (BRO-5395).
 */
function urlNamesShow(url, showTitle) {
  if (!url || !showTitle || !/^https?:\/\//i.test(url)) return false;
  let pathPart;
  try { pathPart = decodeURIComponent(new URL(url).pathname); } catch { return false; }
  const tokens = new Set(slugTokens(pathPart));
  // A film, TV or book piece can share the title (the Times' "Wicked: For
  // Good" film review, a WSJ books review), and a weekly round-up names several
  // shows in one url.
  if (['film', 'films', 'movie', 'movies', 'tv', 'television', 'cinema', 'book', 'books', 'roundup'].some((w) => tokens.has(w))) return false;
  if (/round-up|best-of-the-week/i.test(pathPart)) return false;
  const words = slugTokens(showTitle).filter((w) => !URL_TITLE_STOP_WORDS.has(w));
  if (words.length === 0) return false;
  if (!words.every((w) => tokens.has(w))) return false;
  return words.length >= 2 || (words[0].length >= 4 && tokens.has('review'));
}

/**
 * True when publishDate falls within 1 year of the production year in the
 * show id ("aspects-of-love-1990" vs a 2023 review is not), and so does any
 * year printed in the url path (a 2016 NYT url under the-crucible-2002, a 2010
 * Guardian url under an-enemy-of-the-people-2012). A missing or unreadable
 * date, or an id without a year, is never evidence.
 */
function publishedNearProduction(publishDate, showId, url) {
  const idYear = Number((/-(\d{4})$/.exec(String(showId || '')) || [])[1]);
  if (!idYear || !publishDate) return false;
  const { toDateMs } = require('./date-utils');
  const ms = toDateMs(publishDate);
  if (Number.isNaN(ms)) return false;
  if (Math.abs(new Date(ms).getUTCFullYear() - idYear) > 1) return false;
  let pathPart = '';
  try { pathPart = new URL(url).pathname; } catch { /* no url year */ }
  const urlYear = (/(?:^|\/)((?:19|20)\d\d)(?:\/|$)/.exec(pathPart) || [])[1];
  return !urlYear || Math.abs(Number(urlYear) - idYear) <= 1;
}

/**
 * validateShowMentioned, plus the BRO-5395 url evidence: when the text never
 * names the show but the review's own url does and it is dated near the
 * production, the show counts as mentioned. NOT used to set or clear
 * showNotMentioned: that use was rolled back (BRO-5395) because a title in the
 * url plus a nearby date does not prove the production; the corpus audit found
 * other-production reviews it would admit. Kept for audit-multishow-titlecase
 * --rule=flag.
 */
function validateShowMentionedOrNamedByUrl(text, showTitle, showId, record) {
  const check = validateShowMentioned(text, showTitle, showId);
  if (check.valid || !USE_URL_SHOW_EVIDENCE || !record) return check;
  if (urlNamesShow(record.url, showTitle) && publishedNearProduction(record.publishDate, showId, record.url)) {
    return { valid: true, confidence: 'medium', reason: 'Review url names the show' };
  }
  return check;
}

/** assessTextQuality options from a review record (BRO-5395): its url and publish date. */
function qualityOptsFor(record) {
  if (!record || typeof record !== 'object') return {};
  const opts = { url: record.url || null, publishDate: record.publishDate || null };
  // Print-only capsules can describe characters without generic theater
  // terms. Keep very short (<300 char) fragments blocked without that signal.
  // This is not evidence of show identity; all other checks still run.
  if (record.source === 'theatre-record' && !record.url
      && typeof record.fullText === 'string'
      && record.fullText.length >= 300 && record.fullText.length < 1000) {
    opts.printCapsule = true;
  }
  // BRO-10383: the models agreed that this saved text reviews this show (settle-unnamed-show-reviews.js). The vote is
  // bound to the text, so the text goes along and assessTextQuality checks that it is judging that one.
  if (record.showMentionSettlement) {
    const votedText = require('./unnamed-show-settlement').votedTextOf(record);
    if (votedText) opts.votedText = votedText;
  }
  return opts;
}

/** Is `text` the body the models voted on, whole or with page chrome/scripts cut out? */
function isVotedText(text, votedText) {
  if (!text || !text.trim() || !votedText) return false;
  return votedText.includes(text.trim()) || stripScriptResidue(votedText).includes(text.trim());
}

/**
 * @param {object} [opts] - requireTitleCase (detectMultiShowContent); url and
 *   publishDate (BRO-5395, see qualityOptsFor) count as show-identity evidence
 *   for the junk-page checks when the text never prints the title.
 */
function assessTextQuality(text, showId, showTitle, opts = {}) {
  const issues = [];

  // First check if it's garbage
  const garbageCheck = isGarbageContent(text);
  if (garbageCheck.isGarbage) {
    return {
      quality: 'garbage',
      confidence: 'high',
      issues: [garbageCheck.reason]
    };
  }

  // Check for multi-show content (indicates 404/index page)
  // But first: if the expected show IS mentioned, multi-show refs are likely
  // legitimate critic comparisons, not junk. Only flag if show is NOT mentioned.
  const showToCheck = showTitle || showId;
  let showMentionedEarly = showToCheck && text.length >= 200
    ? validateShowMentioned(text, showTitle, showId)
    : { valid: true };
  // BRO-5395: a review can describe the show without printing its title (the
  // Telegraph and The Stage on Standing at the Sky's Edge write about Park
  // Hill). When the review's own url names the show and the review is dated
  // near this production, that is the show-identity evidence the junk-page
  // checks below need; the text checks after them still run. A Theatre Record
  // filing is NOT evidence: the corpus audit found TR print rows filed under
  // other productions of the same title (London reviews under Broadway ids).
  const useShowEvidence = opts.useShowEvidence === undefined ? USE_URL_SHOW_EVIDENCE : !!opts.useShowEvidence;
  if (!showMentionedEarly.valid && useShowEvidence
      && urlNamesShow(opts.url, showTitle) && publishedNearProduction(opts.publishDate, showId, opts.url)) {
    showMentionedEarly = { valid: true, confidence: 'medium', reason: 'Review url names the show' };
  }
  // A short title (Six, Hex, Oak) or a lost headline: the comparisons a critic makes are not a junk page once the
  // models have read the text and named it a review of this show. Two articles run together are still refused below.
  const votedShow = isVotedText(text, opts.votedText);
  if (votedShow) showMentionedEarly = { valid: true, confidence: 'high', reason: 'Models voted that this text reviews the show' };
  const multiShowCheck = detectMultiShowContent(text, showId, { requireTitleCase: opts.requireTitleCase });
  if (multiShowCheck.detected && !showMentionedEarly.valid) {
    return {
      quality: 'garbage',
      confidence: 'high',
      issues: [multiShowCheck.reason]
    };
  }

  // Check for concatenated articles (other reviews appended)
  // Only check when the expected show isn't mentioned — if it IS mentioned,
  // other show references are likely legitimate critic comparisons, not concatenation.
  // The article-boundary sub-check (3+ "theater presents" patterns) always runs;
  // the multi-show sub-check is what produces false positives on comparative reviews.
  const concatenatedCheck = detectConcatenatedArticles(text, showId);
  if (concatenatedCheck.detected) {
    const isBoundaryDetection = concatenatedCheck.reason && concatenatedCheck.reason.includes('article boundaries');
    if (isBoundaryDetection || !showMentionedEarly.valid) {
      return {
        quality: 'garbage',
        confidence: 'high',
        issues: [concatenatedCheck.reason],
        truncateAt: concatenatedCheck.truncateAt
      };
    }
  }

  // Check for review content
  const wrongArticle = detectWrongArticle(text, showTitle || showId);
  // Never soften an explicit non-theater-content signal. Reducing the issue
  // count in that case could turn a rejected news page into scoreable text.
  const capsuleKeywords = opts.printCapsule && (!wrongArticle.detected
    || wrongArticle.reason === 'No theater-related keywords in short text');
  const reviewCheck = hasReviewContent(text);
  if (!reviewCheck.hasReviewContent) {
    issues.push(`${capsuleKeywords ? 'Warning: ' : ''}No theater-related keywords found`);
  }

  // Use the enhanced show title validation
  const showToValidate = showTitle || showId;
  if (showToValidate && text.length >= 200 && !votedShow) {
    const showValidation = validateShowMentioned(text, showTitle, showId);
    if (!showValidation.valid) {
      // For high confidence invalid, it's a serious issue
      if (showValidation.confidence === 'high') {
        issues.push(`Show not mentioned: ${showValidation.reason}`);
      } else {
        // Low/medium confidence - add as warning but don't fail immediately
        issues.push(`Warning: ${showValidation.reason}`);
      }
    }
  }

  // Check for wrong article
  if (wrongArticle.detected) {
    issues.push(`${capsuleKeywords ? 'Warning: ' : ''}${wrongArticle.reason}`);
  }

  // Check text length
  if (text.length < 300) {
    issues.push(`Very short content (${text.length} chars)`);
  } else if (text.length < 500) {
    issues.push(`Short content (${text.length} chars)`);
  }

  // Determine overall quality
  let quality;
  let confidence;

  // Count serious issues (not warnings)
  const seriousIssues = issues.filter(i => !i.startsWith('Warning:'));
  const warningIssues = issues.filter(i => i.startsWith('Warning:'));

  if (seriousIssues.length === 0 && warningIssues.length === 0) {
    quality = 'valid';
    confidence = 'high';
  } else if (seriousIssues.length === 0 && warningIssues.length > 0) {
    quality = 'valid';
    confidence = 'medium';
  } else if (seriousIssues.length === 1 && !seriousIssues[0].includes('No theater')) {
    quality = 'valid';
    confidence = 'medium';
  } else if (seriousIssues.length <= 2) {
    quality = 'suspicious';
    confidence = 'medium';
  } else {
    quality = 'garbage';
    confidence = 'high';
  }

  return { quality, confidence, issues };
}

/**
 * =============================================================================
 * CONTENT TIER CLASSIFICATION (5-Tier Taxonomy)
 * =============================================================================
 *
 * Classifies review content into mutually exclusive quality tiers:
 * - T1: complete  - Full review successfully scraped
 * - T2: truncated - Partial text due to paywall/bot detection
 * - T3: excerpt   - Only aggregator quotes available
 * - T4: stub      - Has metadata but no text content
 * - T5: invalid   - Garbage/wrong show/corrupted
 */

/**
 * Truncation signal patterns
 */
const TRUNCATION_SIGNALS = {
  // Severe signals - definitely truncated
  severe: [
    /subscribe\s+to\s+(continue|read|access)/i,
    /sign\s+in\s+to\s+(continue|read|access)/i,
    /log\s+in\s+to\s+(continue|read)/i,
    /\bmembers?\s+only/i, // \b: "remember only" (BRO-6716)
    /read\s+more\s*\.{0,3}$/i,
    /continue\s+reading/i,
    // BRO-8529: only the paywall wording ("click here to read the full story / the rest").
    // The bare phrase is mostly an in-prose link ("click here to read my review", Picture
    // This Post's "Click here to read more Picture this Post stories" header): 172 files
    // stayed `truncated` on it, 58 of them whole Picture This Post reviews.
    /click\s+here\s+to\s+read\s+(?:the\s+)?(?:full|rest|entire|complete|remainder)\b/i,
    /full\s+(article|story)\s+(available|requires)/i,
  ],
  // Severe signals that must scan the FULL text (not just first 70%).
  // These are position-independent: they never appear in real review prose,
  // so there is no risk of false positives from footer chrome.
  // The 70% window on `severe` was added to prevent "Read More" navigation
  // links from falsely flagging paywalls; that concern does not apply here.
  severeAnywhere: [
    // NYT bot-detection / JS-loader artifact that appears AFTER partial article text.
    // The scraper captured only the visible (pre-bot-wall) portion of the review.
    // Appears at 90-95% of the file — always outside the 70% severe scan window.
    // Observed across 185 files (2026-06-05 probe). See PAYWALL_PATTERNS line ~55
    // for the corresponding detectPaywall() entry and the audit-regex-patterns.js
    // PAYWALL_PATTERNS::15 allow-listing entry.
    /trouble\s+retrieving\s+the\s+article\s+content/i,
    // NYT second bot-stub variant: access-verification page served instead of article.
    // Distinct from the JS-loader stub above; appears in files where NYT served a
    // "verify access" interstitial mid-scrape. Observed in 6 complete-classified files
    // on 2026-06-09 audit — all short (<4k chars), all end with this chrome.
    /thank\s+you\s+for\s+your\s+patience\s+while\s+we\s+verify\s+access/i,
    // Middle sentence of the same 3-sentence NYT stub, checked standalone (BRO-36):
    // scripts/lib/text-quality.js's cleanText() runs an unrelated "Credit... X." strip
    // pattern that can collaterally eat the "trouble retrieving" sentence (when a photo
    // credit immediately precedes the stub) while leaving this middle sentence intact,
    // so this file's own severeAnywhere-derived stripping needs it as an independent
    // anchor rather than relying on the first pattern always being present verbatim.
    // BRO-2610: anchored on NYT's exact "in your browser settings" wording. The bare
    // "please enable javascript" matched comment-form and video-player chrome on
    // Queerty, TheaterMania, Bloomberg and others, and text-quality.js then cut the
    // real review text off at that point before scoring.
    /please\s+enable\s+javascript\s+in\s+your\s+browser\s+settings/i,
  ],
  // Moderate signals - likely truncated
  moderate: [
    /\.{3}\s*$/,  // Ends with ellipsis
    /…\s*$/,      // Unicode ellipsis
    /\[\s*\.\.\.\s*\]/,  // [...]
  ],
  // Footer junk - text continues past review ending
  footer: [
    /privacy\s+policy/i,
    /terms\s+of\s+(use|service)/i,
    /^\s*©\s*(?:19|20)\d{2}/m,  // © at start of line only (not inline photo credits)
    /all\s+rights\s+reserved/i,
    /cookie\s+(policy|settings|preferences)/i,
    /advertise\s+with\s+us/i,
    /\bsubscribe\s+to\s+(?:our|the)\s+newsletter/i,
    /\bsign\s+up\s+for\s+(?:our|the)\b/i,
    /\brelated\s+(?:stories|articles|posts)\b/i,
    /\brecommended\s+(?:videos|stories|for\s+you)\b/i,
    /\bmore\s+from\s+(?:this|the)\b/i,
    /\bpowered\s+by\b/i,
    /\bshare\s+(?:this|on\s+(?:facebook|twitter|x))\b/i,
    /\bfollow\s+us\s+on\b/i,
    /\bleave\s+a\s+(?:comment|reply)\b/i,
    /\bcomments?\s*(?:\(\d+\))?\s*$/im,
    // These overlap with severe signals. Only match at end of line to avoid
    // mid-sentence false positives.
    /\bread\s+more\s*\.{0,3}\s*$/im,
    /\bcontinue\s+reading\s*$/im,
    /\bclick\s+here\s+to\s+read\b/i,
    /\byou\s+may\s+also\s+like\b/i,
    // Print-critic byline sign-off ("Write to Terry Teachout at tteachout@wsj.com") —
    // common WSJ/newspaper footer that has no proper-punctuation ending of its own
    // and was previously misread as the review's real (truncated) ending (task #860).
    /\bwrite\s+to\s+(?:him|her|them|[a-z][a-z.'-]*(?:\s+[a-z][a-z.'-]*){0,3})\s+at\s+[\w.+-]+@[\w.-]+\.\w+/i,
  ]
};

/**
 * Remove the page chrome that isGarbageContent() exempts (ad blocker, paywall,
 * legal/copyright, newsletter — trailing, or leading for newsletter) so it does
 * not end up in stored fullText (BRO-2860). Mirrors the exemption conditions in
 * isGarbageContent exactly, and drops only the single line holding the match
 * (never "everything after it" — footer cut-offs ate real closing paragraphs).
 * Lines over MAX_CHROME_LINE chars are left alone: that is prose, not a banner.
 * Safety net: if removal would flip isGarbageContent() to garbage (a second, non-trailing
 * match revealed by the strip), the original text is returned so the review is never
 * turned into a re-collect loop.
 * Only the collect-review-texts.js path calls this; other ingest scripts still use
 * stripTrailingJunk only.
 *
 * @param {string} text - Cleaned review text
 * @returns {string} Text with exempted chrome lines removed (unchanged if none)
 */
const MAX_CHROME_LINE = 200;
function stripExemptedChrome(text) {
  // BRO-5198: Dow Jones chrome is a prefix, never exempted — cut it first so
  // the splitter, word counts and tier all judge the review alone.
  text = stripMidTextChromeBlocks(stripDowJonesReprintChrome(text));
  if (!text || text.length < 500 || !text.includes('\n')) return text;
  const stripped = _stripExemptedChromeLines(text);
  if (stripped !== text && isGarbageContent(stripped).isGarbage) return text;
  return stripped;
}

function _stripExemptedChromeLines(text) {
  let out = text;
  for (let pass = 0; pass < 6; pass++) {
    const trimmed = out.trim();
    if (trimmed.length < 500 || _countTheaterKeywords(trimmed, SUBSTANTIAL_KEYWORD_MIN) < SUBSTANTIAL_KEYWORD_MIN) break;
    const probes = [
      [detectAdBlocker, true, false, AD_BLOCKER_PATTERNS],
      [detectPaywall, true, false, PAYWALL_PATTERNS],
      [detectLegalPage, true, false, LEGAL_PAGE_PATTERNS],
      [detectNewsletter, true, true, NEWSLETTER_PATTERNS],
    ];
    let removed = false;
    for (const [detect, trailing, leading, patterns] of probes) {
      const d = detect(out);
      if (!d.detected) continue;
      const inTrailing = trailing && _isPatternInTrailingJunk(out, d.match);
      const inLeading = leading && _isPatternInLeadingJunk(out, d.match);
      if (!inTrailing && !inLeading) continue;
      const idx = inTrailing
        ? (out.lastIndexOf(d.match) >= 0 ? out.lastIndexOf(d.match) : out.toLowerCase().lastIndexOf(d.match.toLowerCase()))
        : (out.indexOf(d.match) >= 0 ? out.indexOf(d.match) : out.toLowerCase().indexOf(d.match.toLowerCase()));
      if (idx < 0) continue;
      const start = out.lastIndexOf('\n', idx - 1) + 1;
      let end = out.indexOf('\n', idx);
      if (end < 0) end = out.length;
      // A banner line is mostly (>=40%) the matched phrases; a prose sentence that merely contains it is not
      const line = out.slice(start, end);
      const covered = patterns.reduce((n, re) => { const m = line.match(re); return n + (m ? m[0].length : 0); }, 0);
      if (line.length > MAX_CHROME_LINE || covered < line.length * 0.4) continue;
      out = (out.slice(0, start) + out.slice(end)).replace(/\n{3,}/g, '\n\n').trim();
      removed = true;
      break;
    }
    if (!removed) break;
  }
  return out;
}

/**
 * True when the text ends on sentence punctuation. A curly closing quote counts
 * when it follows . ! or ? (`...saying anything.”`): the old ASCII-only class
 * read that as a cut-off, and it only hid behind a trailer that happened to end
 * in a full stop (a Guardian `• At the Royal Court, London, until 27 July.`).
 */
function endsWithSentencePunctuation(s) {
  return /[.!?"'")\]]$/.test(s) || (trailerFixesEnabled() && /[.!?][”’]$/.test(s));
}

/**
 * Strip a trailing venue address ("Hayes Theater 240 West 44th Street New York,
 * NY 10036") or "Listings and ticket information can be found here" line so the
 * ending-punctuation check judges the review prose, not the trailer (BRO-4387).
 * Only strips when the trailer is short and follows a punctuated sentence end,
 * so a review truncated mid-sentence right before an address stays flagged.
 */
const LISTINGS_TRAILER_RE = /\s*Listings?\s+and\s+ticket\s+information\s+can\s+be\s+found\s+here\.?\s*$/i;

// BRO-8013: classifyContentTier strips the same trimmed fullText twice per call
// (once inside detectTruncationSignals, once for its own ending check), and the
// rebuild classifies most files twice (tier safety net, then the pull-quote copy).
// The strip was ~55% of the classifier's time on the corpus. It is a pure
// function of (text, outletId, the env switches trailer-signatures.js reads), so
// a small in-process LRU keyed on exactly those returns the identical string.
// The env names are read from trailer-signatures.js's source at load (as
// fingerprint-memo.js does), so a new kill switch there is keyed automatically.
// Bounded by entries and by total held characters; a text over STRIP_MEMO_MAX_TEXT
// is never held. Off: STRIP_TRAILER_MEMO_DISABLED=true.
const STRIP_MEMO_MAX = 512;
const STRIP_MEMO_MAX_CHARS = 8 * 1024 * 1024;
const STRIP_MEMO_MAX_TEXT = 256 * 1024;
const stripMemo = new Map();
const stripMemoStats = { hits: 0, misses: 0, heldChars: 0 };
// Read lazily and only from a real path. At module load, under the Next bundle,
// require.resolve() returns a webpack module id (a number) and readFileSync(number)
// reads that file descriptor: EBADF broke every production build (2026-11-25). Any
// failure here turns the memo off, never the caller.
let stripMemoEnvNames;
function getStripMemoEnvNames() {
  if (stripMemoEnvNames !== undefined) return stripMemoEnvNames;
  try {
    const src = require('fs').readFileSync(require('path').join(__dirname, 'trailer-signatures.js'), 'utf8');
    const names = new Set();
    for (const m of src.matchAll(/process\.env(?:\.([A-Z0-9_]+)|\[\s*['"]([A-Z0-9_]+)['"]\s*\])/g)) names.add(m[1] || m[2]);
    stripMemoEnvNames = names.size ? Object.freeze([...names].sort()) : null;
  } catch (e) {
    stripMemoEnvNames = null;
  }
  return stripMemoEnvNames;
}
function stripMemoEnvKey() {
  const names = getStripMemoEnvNames();
  return names ? names.map((k) => process.env[k] || '').join('\0') : null;
}
function stripMemoEvict(text) {
  const old = stripMemo.get(text);
  if (!old) return;
  stripMemo.delete(text);
  stripMemoStats.heldChars -= text.length + old.result.length;
}
function stripVenueListingsTrailer(text, outletId) {
  if (typeof text !== 'string' || text.length > STRIP_MEMO_MAX_TEXT || process.env.STRIP_TRAILER_MEMO_DISABLED === 'true') {
    return stripVenueListingsTrailerUncached(text, outletId);
  }
  const envKey = stripMemoEnvKey();
  if (envKey === null) return stripVenueListingsTrailerUncached(text, outletId);
  const hit = stripMemo.get(text);
  if (hit && hit.outletId === outletId && hit.envKey === envKey) {
    stripMemoStats.hits++;
    stripMemo.delete(text); // refresh recency
    stripMemo.set(text, hit);
    return hit.result;
  }
  stripMemoStats.misses++;
  const result = stripVenueListingsTrailerUncached(text, outletId);
  stripMemoEvict(text);
  stripMemo.set(text, { outletId, envKey, result });
  stripMemoStats.heldChars += text.length + result.length;
  while (stripMemo.size > STRIP_MEMO_MAX || stripMemoStats.heldChars > STRIP_MEMO_MAX_CHARS) stripMemoEvict(stripMemo.keys().next().value);
  return result;
}
function stripVenueListingsTrailerUncached(text, outletId) {
  let t = text;
  for (let i = 0; i < 3; i++) {
    // BRO-8012: the literal check skips a full-text scan; the regex cannot match without it.
    const listings = /information/i.test(t) ? t.replace(LISTINGS_TRAILER_RE, '') : t;
    if (listings !== t) { t = listings; continue; }
    const addr = /([.!?]["'\u201d\u2019)]?)\s+(?:[A-Z0-9][\w'’&-]*,?\s+){1,10}(?:NY|NJ|CT)\s+\d{5}(?:-\d{4})?\s*$/.exec(t);
    if (addr) { t = t.slice(0, addr.index + addr[1].length); continue; }
    // UK `• At the Almeida, London, until 7 June` listing bullets, thefourthwalsh's
    // production-info block, one-minute-critic's related-post headlines
    // (scripts/lib/trailer-signatures.js, shared with stripTrailingJunk).
    const known = stripKnownTrailers(t, outletId);
    if (known !== t) { t = known; continue; }
    break;
  }
  return t;
}

/**
 * Detect truncation signals in text
 * @param {string} text - Text to analyze
 * @returns {{ signals: string[], severeCount: number, moderateCount: number, likelyTruncated: boolean }}
 */
function detectTruncationSignals(text, opts = {}) {
  if (!text) return { signals: [], severeCount: 0, moderateCount: 0, likelyTruncated: false };

  const signals = [];
  let severeCount = 0;
  let moderateCount = 0;

  // Check severe signals.
  // For long texts (1500+ chars), only check the first 70% — severe signals
  // in the footer region (e.g., "Read More" in navigation links) are not paywalls.
  const severeRegion = text.length >= 1500
    ? text.substring(0, Math.floor(text.length * 0.7))
    : text;
  for (const pattern of TRUNCATION_SIGNALS.severe) {
    if (pattern.test(severeRegion)) {
      signals.push('paywall_or_login_prompt');
      severeCount++;
      break; // One severe is enough
    }
  }

  // Check position-independent severe signals (full text scan).
  // These patterns are unambiguous — they never appear in real review prose,
  // so the 70% region restriction does not apply.
  if (severeCount === 0) {
    for (const pattern of TRUNCATION_SIGNALS.severeAnywhere) {
      if (pattern.test(text)) {
        signals.push('nyt_bot_stub');
        severeCount++;
        break;
      }
    }
  }

  // WSJ paywall CTA — position-gated: only flag as truncated when the CTA appears
  // before 90% of the text. At ≥90% it is footer chrome on a complete review
  // (cleanText() strips it); before 90% the article was cut off at the subscription
  // wall (same bug class as nyt_bot_stub, smaller scale — 1776-2022 observed 2026-06-06).
  if (severeCount === 0) {
    const wsjCtaPat = /reading\s+your\s+article\s+with\s*a?\s+WSJ\s+(?:membership|subscription)/i;
    const wsjM = wsjCtaPat.exec(text);
    if (wsjM && wsjM.index < text.length * 0.9) {
      signals.push('wsj_paywall_cta');
      severeCount++;
    }
  }

  // Check moderate signals
  for (const pattern of TRUNCATION_SIGNALS.moderate) {
    if (pattern.test(text)) {
      signals.push('ends_with_ellipsis');
      moderateCount++;
      break;
    }
  }

  // Check for footer junk (indicates text went past review ending)
  let hasFooterJunk = false;
  const lastChunk = text.slice(-500);
  for (const pattern of TRUNCATION_SIGNALS.footer) {
    if (pattern.test(lastChunk)) {
      hasFooterJunk = true;
      signals.push('has_footer_junk');
      break;
    }
  }

  // Check if text ends with proper punctuation (includes EW-style letter grades like B+, A-)
  // When footer junk is present, don't penalize for bad ending — the review likely
  // ends with proper punctuation before the footer.
  // Venue-address / "Listings and ticket information" trailers (stagebuddy,
  // theatreweekly) are not review prose: judge the ending on what precedes them.
  const trimmed = stripVenueListingsTrailer(text.trim(), opts && opts.outletId);
  if (!hasFooterJunk && trimmed.length > 100 && !endsWithSentencePunctuation(trimmed) && !/[.!?]\s*[A-DF][+-]?$/.test(trimmed)) {
    signals.push('no_ending_punctuation');
    moderateCount++;
  }

  return {
    signals,
    severeCount,
    moderateCount,
    likelyTruncated: severeCount > 0 || moderateCount >= 2
  };
}

// Truncation signal names that are unambiguous bot-detection/paywall STUB
// evidence — the site served a wall instead of the article, not "the
// article doesn't exist." Deliberately the 'severe'/'severeAnywhere' tier
// only (nyt_bot_stub, wsj_paywall_cta, paywall_or_login_prompt) — excludes
// the weaker 'moderate' tier (e.g. ends_with_ellipsis), which is genuinely
// ambiguous truncation evidence, not a definite wall.
//
// Distinct purpose from scripts/lib/incomplete-reason.js's own Layer
// A.5/A.6 nyt_bot_stub/wsj_paywall_cta checks: that module answers "why is
// this text incomplete" (routes to an incompleteReason bucket, and
// deliberately keeps paywall_or_login_prompt in a separate lower-priority
// bucket there). This one answers a narrower question for the ensemble
// scoreability check — "is a not_a_review/garbage_text verdict actually
// just evidence of a wall, not evidence this isn't a review" (BRO-2495: an
// NYT bot-stub body got the LLM ensemble to reject a real, correctly
// THUMB-scored review as not_a_review on opening night).
const BOT_STUB_TRUNCATION_SIGNALS = new Set([
  'nyt_bot_stub', 'paywall_or_login_prompt', 'wsj_paywall_cta'
]);

/**
 * True when a review file's stored body shows definite bot-detection/paywall
 * stub evidence — checked in priority order: the signals already computed by
 * classifyContentTier (data.truncationSignals), then the human-readable
 * contentTierReason string it was derived from (`Truncation detected:
 * ${signals.join(', ')}` — see classifyContentTier below), then (if fullText
 * is present) a live re-scan, mirroring the same stored-then-live-fallback
 * pattern incomplete-reason.js already uses for the identical signal names.
 *
 * @param {Object} data - review-text JSON
 * @returns {boolean}
 */
function hasBotStubTruncationSignal(data) {
  if (!data) return false;
  const stored = Array.isArray(data.truncationSignals) ? data.truncationSignals : [];
  if (stored.some(s => BOT_STUB_TRUNCATION_SIGNALS.has(s))) return true;
  if (typeof data.contentTierReason === 'string') {
    for (const sig of BOT_STUB_TRUNCATION_SIGNALS) {
      if (data.contentTierReason.includes(sig)) return true;
    }
  }
  if (data.fullText) {
    const { signals } = detectTruncationSignals(data.fullText);
    if (signals.some(s => BOT_STUB_TRUNCATION_SIGNALS.has(s))) return true;
  }
  return false;
}

/**
 * Count words in text
 * @param {string} text
 * @returns {number}
 */
function countWords(text) {
  if (!text) return 0;
  return text.trim().split(/\s+/).filter(w => w.length > 0).length;
}

/**
 * New Yorker "Goings On About Town" capsule, recognised from its own text:
 * a section label, the title, "By <critic>" and the date, within the first
 * 400 characters (page chrome may be glued in front: "...MenuNow Playing").
 * "Openings and Previews" blurbs are not reviews and are left out.
 * BRO-7171: these whole ~150-250-word capsules were labelled truncated
 * because their prose misses hasOpinionLanguage()'s vocabulary.
 *
 * @param {string} text
 * @returns {boolean}
 */
const NEW_YORKER_CAPSULE_HEAD_RE = /(?:the theatre|now playing|opera|classical music|dance)\s*.{1,120}?\s*by\s*(?:the new yorker|[A-Z][\p{L}.'’-]+(?:\s+[A-Z][\p{L}.'’-]+){1,3})\s*(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2},\s+(?:19|20)\d{2}/iu;
function isNewYorkerCapsule(text) {
  if (!text || typeof text !== 'string') return false;
  return NEW_YORKER_CAPSULE_HEAD_RE.test(text.slice(0, 400).replace(/\s+/g, ' '));
}

/**
 * Detect opinion/evaluative language in text.
 * Unlike hasReviewContent() which checks topic keywords (Broadway, production),
 * this checks for critical assessment language that distinguishes a review from
 * a press release, listing, or plot summary.
 *
 * @param {string} text
 * @returns {boolean} true if at least 2 opinion markers found
 */
function hasOpinionLanguage(text) {
  if (!text) return false;
  const lower = text.toLowerCase();
  // Evaluative/opinion words common in theater criticism
  const opinionMarkers = [
    /\b(brilliant|stunning|captivating|riveting|extraordinary|superb|magnificent)\b/,
    /\b(disappointing|lackluster|mediocre|uninspired|tedious|overwrought|clunky)\b/,
    /\b(succeeds|fails|struggles|excels|shines|falters|stumbles|soars|triumphs)\b/,
    /\b(unfortunately|thankfully|surprisingly|remarkably|impressively|sadly)\b/,
    /\b(best|worst|better|worse|strongest|weakest|finest|most\s+compelling)\b/,
    /\b(heartfelt|moving|powerful|gripping|dull|flat|lifeless|electrifying)\b/,
    /\b(recommended|must-see|skip|worth\s+(seeing|watching|the\s+trip))\b/,
    /\b(gives?\s+a?\s*(great|terrific|wonderful|solid|fine|nuanced|layered)\s+performance)\b/,
    /\b(direction\s+is|score\s+is|choreography\s+is|book\s+is|script\s+is)\b/,
    /\b(outshines|overshadows|steals\s+the\s+show|carries\s+the\s+show)\b/,
    // Common evaluative language in theater criticism — needed for long-biographical outlets
    /\b(hilarious|deliriously|razor-sharp|piercing|lacerating|incisive|impeccably)\b/,
    /\b(entertaining|enjoyable|engaging|charming|affecting|mesmerizing|hypnotic)\b/,
    /\b(perfectly\s+cast|well\s+cast|perfectly\s+suited|well\s+suited)\b/,
    // Terse capsule-review vocabulary (short WSJ-style drama columns) — these were
    // absent from the original list, causing legit 150-300 word reviews to read as
    // opinion-free and fall through to truncated (task #860).
    /\b(excellent|impressive|ideal|sublime|witty|elegant|charismatic|vivid|resonant|ingenious|delightful|first-rate|top-notch|well-made|well-crafted)\b/,
  ];
  let matches = 0;
  for (const pattern of opinionMarkers) {
    if (pattern.test(lower)) {
      matches++;
      if (matches >= 2) return true;
    }
  }
  return false;
}

// Raw review fields isEffectivelyWrongProductionOrShow() reads. Exported so callers
// that project a narrow field subset off the full review object (e.g. an audit
// script scanning thousands of files) can keep their projection in sync with the
// gate instead of hand-copying the field list and silently drifting out of sync.
const WRONG_PRODUCTION_OR_SHOW_FIELDS = [
  'wrongProduction', 'wrongShow', 'allowEarlyDate', 'allowCrossMarket',
  'wrongProductionManualClear', 'wrongProductionCleared', 'wrongProductionAutoCleared',
  'humanReviewedWrongProduction', 'wrongShowManualClear',
  'wrongProductionOverride', 'wrongShowOverride', // BRO-7944
];

/**
 * Whether a review's wrongProduction/wrongShow flags are still in effect (not
 * cleared by a later auto-clear/manual-clear pass). Extracted out of
 * classifyContentTier() so callers that need the same ground-truth gate — e.g.
 * scripts/audit-outlet-stub-rate.js, which excludes wrongProduction/wrongShow
 * noise from its broken-extractor detector — can reuse it directly instead of
 * re-deriving the gate from a cached tierReason/contentTierReason string that
 * can go stale (see scripts/collect-review-texts.js's reclassify block, which
 * historically wrote tierReason but not contentTierReason).
 *
 * wrongProduction=true is NOT invalidating when any of the clear-signaling
 * flags are set — the rebuild pipeline's later auto-clear passes will flip
 * wrongProduction to false. Without this gate, the early-pass safety-net writes
 * contentTier='invalid' to disk based on stale wrongProduction, and the
 * (later-running) auto-clear never re-runs the classifier. See Notion card
 * 34c637c5-416f-8199 (2026-04-24 reclassify backfill).
 *
 * @param {Object} review
 * @returns {{effectivelyWrongProduction: boolean, effectivelyWrongShow: boolean}}
 */
function isEffectivelyWrongProductionOrShow(review) {
  const effectivelyWrongProduction = !!(review.wrongProduction
    && !review.allowEarlyDate
    && !review.allowCrossMarket
    && !review.wrongProductionManualClear
    && !review.wrongProductionCleared
    && !review.wrongProductionAutoCleared
    && !review.wrongProductionOverride // BRO-7944: permanent human override = flag not in effect
    && review.humanReviewedWrongProduction !== false);
  const effectivelyWrongShow = !!(review.wrongShow && !review.wrongShowManualClear
    && !review.wrongShowOverride);
  return { effectivelyWrongProduction, effectivelyWrongShow };
}

/**
 * Classify a review into one of five content tiers
 *
 * @param {Object} review - Review object with fullText, excerpts, etc.
 * @returns {{
 *   contentTier: 'complete' | 'truncated' | 'excerpt' | 'stub' | 'invalid',
 *   wordCount: number,
 *   truncationSignals: string[],
 *   tierReason: string
 * }}
 */
function classifyContentTier(review) {
  // Manual override — mirrors the humanReviewScore pattern.
  // Set manualContentTier on a review source file during opening night corrections
  // to prevent rebuild from reclassifying it.
  const VALID_TIERS = new Set(['complete', 'truncated', 'excerpt', 'stub', 'invalid']);
  if (review.manualContentTier && VALID_TIERS.has(review.manualContentTier)) {
    // Exception: manualContentTier=complete is overridden when severe truncation
    // signals (e.g. nyt_bot_stub) are present. The text is objectively incomplete
    // regardless of what was manually set — the manual override was incorrect.
    if (review.manualContentTier === 'complete') {
      // BRO-6190: a registration-wall stub is invalid, not merely truncated, even
      // when the wall's own wording also trips a severe paywall signal.
      if (require('./paywall-detector').isRegistrationWallStub(review.fullText)) {
        return {
          contentTier: 'invalid',
          wordCount: countWords(review.fullText || ''),
          truncationSignals: [],
          manualOverrideRejected: true,
          tierReason: 'Garbage content: Registration wall stub: sign-up form text instead of a review (overrides manualContentTier: complete)'
        };
      }
      const sigs = detectTruncationSignals(review.fullText || '', { outletId: review.outletId, publishDate: review.publishDate });
      if (sigs.severeCount > 0) {
        return {
          contentTier: 'truncated',
          wordCount: countWords(review.fullText || ''),
          truncationSignals: sigs.signals,
          tierReason: `Downgraded from manual complete: severe signals ${sigs.signals.join(', ')}`
        };
      }
    }
    // BRO-3584: a manual tier never hides a stored 404 / error page. The
    // corpus's other manual-tier garbage hits (newsletter boxes, paywall
    // prompts on long pages) are false positives on real reviews, which is
    // exactly what a person set the override to say. BRO-6190 adds two stub
    // classes a clear script (not a reader) stamped complete: a registration
    // wall stub, and a paywall prompt on a page under 3000 chars (no review
    // fits behind it; FT Tristan und Isolde scored 50 on a sales pitch).
    // Longer pages keep the override: a prompt there is chrome. The "Garbage
    // content:" prefix is what review-guards isGarbageTierReason reads, so a
    // wrongProduction clear cannot lift this tier back.
    if (review.manualContentTier !== 'invalid' && review.fullText) {
      const garbage = isGarbageContent(review.fullText);
      const garbageReason = (garbage && garbage.reason) || '';
      if (garbage && garbage.isGarbage && (/^(Error\/404 page|Registration wall stub)/.test(garbageReason)
        || (/^Paywall\/subscription prompt/.test(garbageReason) && review.fullText.length < 3000))) {
        return {
          contentTier: 'invalid',
          wordCount: countWords(review.fullText),
          truncationSignals: [],
          manualOverrideRejected: true,
          tierReason: `Garbage content: ${garbage.reason} (overrides manualContentTier: ${review.manualContentTier})`
        };
      }
    }
    return {
      contentTier: review.manualContentTier,
      wordCount: countWords(review.fullText || ''),
      truncationSignals: [],
      tierReason: `Manual override (manualContentTier: ${review.manualContentTier})`
    };
  }

  // BRO-4429: a leading JSON blob must not count toward length/completeness.
  const rawFullText = stripLeadingJsonBlob(review.fullText || '');
  const djStripped = stripDowJonesReprintChrome(rawFullText);
  const fullText = stripMidTextChromeBlocks(djStripped);
  const hadDowJonesChrome = djStripped !== rawFullText || isDowJonesChromeTrim(review.fullTextTrimmed, review.fullText);
  const wordCount = countWords(fullText);
  const charCount = fullText.length;

  // Check for excerpts
  const hasExcerpt = hasAnyExcerpt(review);
  const longestExcerptLen = getLongestExcerpt(review).length;

  // T5: INVALID - Check first (garbage, wrong show, corrupted)
  const { effectivelyWrongProduction, effectivelyWrongShow } = isEffectivelyWrongProductionOrShow(review);
  if (review.textStatus === 'garbage_cleared' || effectivelyWrongProduction || effectivelyWrongShow) {
    return {
      contentTier: 'invalid',
      wordCount,
      truncationSignals: [],
      tierReason: review.textStatus === 'garbage_cleared' ? 'Marked as garbage'
        : effectivelyWrongShow ? 'Wrong show'
        : 'Wrong production'
    };
  }

  // Check if fullText is garbage
  if (charCount >= 100) {
    const garbageCheck = isGarbageContent(fullText);
    if (garbageCheck.isGarbage) {
      return {
        contentTier: 'invalid',
        wordCount,
        truncationSignals: [],
        tierReason: `Garbage content: ${garbageCheck.reason}`
      };
    }
  }

  // T4: STUB - No usable text at all
  if (charCount < 100 && !hasExcerpt) {
    return {
      contentTier: 'stub',
      wordCount,
      truncationSignals: [],
      tierReason: charCount === 0 ? 'No text content' : 'Insufficient text and no excerpts'
    };
  }

  // T3: EXCERPT - Only aggregator excerpts, no meaningful fullText
  if (charCount < 100 && hasExcerpt) {
    return {
      contentTier: 'excerpt',
      wordCount,
      truncationSignals: [],
      tierReason: 'Only aggregator excerpts available'
    };
  }

  // Now we have fullText with 100+ chars - check if complete or truncated
  const truncation = detectTruncationSignals(fullText, { outletId: review.outletId });

  // BRO-8691: independent copies of the stored url matched this exact text and were no
  // longer (gap-corroborated-complete.js). Revocable, unlike manualContentTier: it holds
  // only while the breadcrumb's hash matches the text, and after the invalid/garbage/stub
  // checks above, never over a severe (paywall/bot-stub) signal or a registration wall.
  const cc = review.corroboratedComplete;
  if (cc && typeof cc.storedHash === 'string' && truncation.severeCount === 0
    && cc.storedHash === require('./text-hash').sha16(review.fullText)
    && !require('./paywall-detector').isRegistrationWallStub(review.fullText)) {
    return {
      contentTier: 'complete',
      wordCount,
      truncationSignals: truncation.signals,
      tierReason: `Corroborated complete: independent copies matched this text (BRO-8691, ${String(cc.at || '').slice(0, 10)})`
    };
  }

  // T1: COMPLETE - Full review with no truncation issues
  // Check ending - allow URLs, ticket info at end (common footer pattern)
  const trimmed = stripVenueListingsTrailer(fullText.trim(), review.outletId); // BRO-4387: venue/listings trailer is not review prose
  let hasProperEnding = endsWithSentencePunctuation(trimmed) ||
    /\.(com|org|net|co\.uk)\/?$/.test(trimmed) ||
    /[.!?]\s*[A-DF][+-]?$/.test(trimmed);

  // If text has footer junk, the raw ending is unreliable.
  // Look for proper sentence ending before the footer region.
  if (!hasProperEnding && truncation.signals.includes('has_footer_junk')) {
    const backRegion = fullText.slice(-500);
    // Find earliest footer match position in last 500 chars
    let earliestFooter = backRegion.length;
    for (const pattern of TRUNCATION_SIGNALS.footer) {
      const m = backRegion.match(pattern);
      if (m && m.index < earliestFooter) earliestFooter = m.index;
    }
    // Check if text before footer has proper ending
    const beforeFooter = fullText.slice(0, fullText.length - 500 + earliestFooter).trim();
    if (endsWithSentencePunctuation(beforeFooter)) {
      hasProperEnding = true;
    }
  }

  const isLongEnough = wordCount >= 300 && charCount >= 1500;
  const isVeryLong = wordCount >= 500; // Very long reviews are likely complete
  const longerThanExcerpts = !hasExcerpt || charCount >= longestExcerptLen * 1.5;

  // Complete if: long enough with proper ending and no severe truncation
  // OR very long (500+ words) with no severe truncation (footer junk is OK)
  if (truncation.severeCount === 0 && longerThanExcerpts) {
    if ((isLongEnough && hasProperEnding && truncation.moderateCount <= 1) ||
        (isVeryLong && truncation.moderateCount <= 1)) {
      return {
        contentTier: 'complete',
        wordCount,
        truncationSignals: truncation.signals,
        tierReason: 'Full review text'
      };
    }
  }

  // Path 3: Short but structurally complete reviews (capsule reviews, Time Out, etc.)
  // Stricter structural requirements compensate for lower word count:
  // - ZERO truncation signals (not even moderate — no ellipsis, no missing punctuation)
  // - Must contain opinion/evaluative language (not just topic keywords)
  // - Must end with proper punctuation
  // - Must be longer than aggregator excerpts (relaxed 1.1x multiplier)
  //
  // Footer-junk tolerance: a trailing byline/bio footer (e.g. "Mr. Teachout ... Write
  // to him at tteachout@wsj.com") doesn't mean the review itself is truncated — the
  // hasProperEnding check above already salvages the real ending from before the
  // footer when 'has_footer_junk' is the only signal. Mirrors the same tolerance
  // Path 1 (longer reviews) already grants footer junk above.
  const path3SignalsOk = truncation.signals.every(s => s === 'has_footer_junk');
  // Trusted-capture relaxation: fetchMethod values ending in -subscriber-browser-session
  // (wsj-subscriber-browser-session, nyt-subscriber-browser-session,
  // newyorker-subscriber-browser-session) mean an authenticated session pulled the
  // real article DOM, not a scraped/truncated snippet — so the opinion-language
  // keyword list (a proxy for "is this a real review, not a press release") isn't
  // needed as a second signal for terse historical critics (e.g. WSJ's Terry
  // Teachout) whose capsule style doesn't hit the listed vocabulary. Task #860: this
  // fallback was silently reclassifying real, correctly-recovered T1 review text as
  // truncated.
  // BRO-5198: a Dow Jones reprint header ahead of the text (cut above) marks a
  // capture of the full WSJ article page — same kind of evidence. Cutting it
  // took terse Teachout capsules (the-gin-game-2015, 303 -> 259 words) under
  // Path 1's 300-word floor, where the header had been padding them over.
  const isTrustedSubscriberCapture = /-subscriber-browser-session$/.test(review.fetchMethod || '')
    || hadDowJonesChrome;
  const looseExcerptCheck = !hasExcerpt || charCount >= longestExcerptLen * 1.1;
  if (wordCount >= 150 && hasProperEnding &&
      truncation.severeCount === 0 && truncation.moderateCount === 0 &&
      path3SignalsOk &&
      looseExcerptCheck && (hasOpinionLanguage(fullText) || isTrustedSubscriberCapture)) {
    return {
      contentTier: 'complete',
      wordCount,
      truncationSignals: [],
      tierReason: 'Short but structurally complete review'
    };
  }

  // Path 3b (BRO-7171): a New Yorker listing capsule is whole at 100-250
  // words. Its own head (section label, "By", date) is the evidence that the
  // opinion-vocabulary proxy stands in for, the same reasoning as the
  // trusted-capture relaxation above. Every other Path 3 check still applies.
  if (review.outletId === 'newyorker' && wordCount >= 100 && hasProperEnding &&
      truncation.severeCount === 0 && truncation.moderateCount === 0 &&
      path3SignalsOk && looseExcerptCheck && isNewYorkerCapsule(fullText)) {
    return {
      contentTier: 'complete',
      wordCount,
      truncationSignals: [],
      tierReason: 'New Yorker listing capsule'
    };
  }

  // T2: TRUNCATED - Has text but known/likely incomplete
  return {
    contentTier: 'truncated',
    wordCount,
    truncationSignals: truncation.signals,
    tierReason: truncation.likelyTruncated
      ? `Truncation detected: ${truncation.signals.join(', ')}`
      : wordCount < 300
        ? `Short text (${wordCount} words)`
        : `Missing proper ending or other signals`
  };
}

/**
 * Get scraping priority for a review based on content tier
 * Higher number = higher priority for re-scraping
 *
 * @param {Object} review - Review with contentTier
 * @returns {{ priority: number, reason: string }}
 */
function getScrapingPriority(review) {
  const tier = review.contentTier;
  const hasUrl = !!review.url;

  switch (tier) {
    case 'truncated':
      return hasUrl
        ? { priority: 5, reason: 'Truncated with URL - try Archive.org or login' }
        : { priority: 2, reason: 'Truncated without URL - need to find URL first' };
    case 'excerpt':
      return hasUrl
        ? { priority: 4, reason: 'Excerpt only with URL - scrape full text' }
        : { priority: 1, reason: 'Excerpt only without URL - excerpts may suffice' };
    case 'stub':
      return hasUrl
        ? { priority: 3, reason: 'Stub with URL - attempt scraping' }
        : { priority: 0, reason: 'Stub without URL - lowest priority' };
    case 'needs-rescrape':
      return hasUrl
        ? { priority: 5, reason: 'Needs rescrape with URL - previous text was garbage' }
        : { priority: 2, reason: 'Needs rescrape without URL - find URL first' };
    case 'invalid':
      return { priority: -1, reason: 'Invalid - needs manual review or deletion' };
    case 'complete':
    default:
      return { priority: 0, reason: 'Complete - no action needed' };
  }
}

// ========================================
// BYLINE EXTRACTION (1B-i)
// ========================================

/**
 * Common byline patterns found at the start or end of review text.
 * @type {RegExp[]}
 */
const BYLINE_PATTERNS = [
  // "By Name" at start of text (within first 500 chars). Line breaks are fine after "By" (WSJ prints
  // "By", a blank line, then the name) but the gaps inside the name are horizontal
  // whitespace only (BRO-8564): `\s+` ran across line breaks, so "By Ross" + blank line + "Andrew ..."
  // read as the critic "Ross Andrew".
  /^(?:By|BY)\s+([A-Z][a-z]+(?:[^\S\r\n\u2028\u2029]+[A-Z]\.?)?[^\S\r\n\u2028\u2029]+[A-Z][a-z]+(?:-[A-Z][a-z]+)?)/m,
  // "— Name" or "– Name" (em dash attribution)
  /(?:—|–|--)[^\S\r\n\u2028\u2029]*([A-Z][a-z]+(?:[^\S\r\n\u2028\u2029]+[A-Z]\.?)?[^\S\r\n\u2028\u2029]+[A-Z][a-z]+(?:-[A-Z][a-z]+)?)\s*$/m,
  // "Reviewed by Name" or "Reported by Name" (NOT "Written by" — always means playwright)
  /(?:Reviewed|Report(?:ed)?)[^\S\r\n\u2028\u2029]+by[^\S\r\n\u2028\u2029]+([A-Z][a-z]+(?:[^\S\r\n\u2028\u2029]+[A-Z]\.?)?[^\S\r\n\u2028\u2029]+[A-Z][a-z]+(?:-[A-Z][a-z]+)?)/i,
];

/**
 * First `max` chars of text, extended to the next whitespace so a window never ends inside a word
 * (BRO-8564: a 500-char cut turned "The Neighborhood Playhouse" into the byline "The Nei").
 */
function wholeWordHead(text, max) {
  if (text.length <= max) return text;
  const rest = text.slice(max, max + 60).search(/\s/);
  if (rest !== -1) return text.slice(0, max + rest);
  // A token longer than the cap straddles the edge: drop it rather than hand back half a word.
  const lastGap = text.slice(0, max).search(/\s\S*$/);
  return lastGap === -1 ? '' : text.slice(0, lastGap);
}

// Words that appear in false-positive byline matches (not person names)
const NON_NAME_WORDS = new Set([
  'prize', 'weekly', 'crown', 'theatre', 'theater', 'broadway',
  'award', 'playwright', 'starring', 'actual', 'norwegian',
  'american', 'entertainment', 'daily', 'musical', 'production'
]);

/**
 * Check if an extracted name is likely not a person name.
 * Rejects names where any word is a known non-name word.
 */
function isNonNameWord(name) {
  const parts = name.toLowerCase().split(/\s+/);
  return parts.some(p => NON_NAME_WORDS.has(p));
}

/**
 * Check if an extracted byline name matches a known show person (cast/creative).
 * Uses full last-name + 3-char first-name prefix matching.
 *
 * @param {string} matchedName - Name extracted from text
 * @param {string[]} excludeNames - Names to exclude (cast + creative team)
 * @returns {boolean}
 */
function isExcludedName(matchedName, excludeNames) {
  if (!excludeNames || excludeNames.length === 0) return false;
  const matched = normalizeName(matchedName);
  if (!matched) return false;
  const mParts = matched.split(' ').filter(p => p.length > 0);

  return excludeNames.some(name => {
    const excluded = normalizeName(name);
    if (!excluded) return false;

    // Exact match
    if (matched === excluded) return true;

    const eParts = excluded.split(' ').filter(p => p.length > 0);
    if (mParts.length < 2 || eParts.length < 2) return false;

    // Same last name + first name prefix (3+ chars) match
    const mLast = mParts[mParts.length - 1];
    const eLast = eParts[eParts.length - 1];
    if (mLast !== eLast) return false;

    const mFirst = mParts[0];
    const eFirst = eParts[0];
    const minLen = Math.min(mFirst.length, eFirst.length);
    if (minLen >= 3 && mFirst.substring(0, 3) === eFirst.substring(0, 3)) return true;

    return false;
  });
}

/**
 * Extract byline (author name) from review text.
 * Searches first 500 chars and last 200 chars for common byline patterns.
 *
 * @param {string} text - Review text
 * @param {Object} [options] - Options
 * @param {string[]} [options.excludeNames] - Names to exclude (cast/creative team)
 * @returns {{ found: boolean, name: string | null, position: 'start' | 'end' | null }}
 */
function extractByline(text, options = {}) {
  if (!text || text.length < 50) {
    return { found: false, name: null, position: null };
  }

  // Words after a blog's "Post navigation" / "More Stories" heading are other posts and widgets, so a
  // name there is not this review's author (BRO-10300: Around the Town Chicago stored a sidebar critic).
  // Second half only: the same words inside an article's opening are prose.
  const chrome = text.slice(Math.floor(text.length / 2)).search(/\b(?:Post navigation|More Stories)\b/);
  if (chrome >= 0) text = text.slice(0, Math.floor(text.length / 2) + chrome).trimEnd();

  const startChunk = wholeWordHead(text, 500);
  // Same rule at the front of the end window: start it on a word boundary.
  let endChunk = text;
  if (text.length > 200) {
    const from = text.length - 200;
    endChunk = /\s/.test(text[from - 1]) ? text.substring(from) : text.substring(from).replace(/^\S*/, '');
  }

  // Check start of text
  for (const pattern of BYLINE_PATTERNS) {
    const match = startChunk.match(pattern);
    if (match && match[1]) {
      const name = match[1].trim().replace(/\s+/g, ' ');
      if (isNonNameWord(name) || /^(?:The|An?)\s/.test(name)) continue;
      if (isExcludedName(name, options.excludeNames)) continue;
      return { found: true, name, position: 'start' };
    }
  }

  // Check end of text
  for (const pattern of BYLINE_PATTERNS) {
    const match = endChunk.match(pattern);
    if (match && match[1]) {
      const name = match[1].trim().replace(/\s+/g, ' ');
      if (isNonNameWord(name) || /^(?:The|An?)\s/.test(name)) continue;
      if (isExcludedName(name, options.excludeNames)) continue;
      return { found: true, name, position: 'end' };
    }
  }

  return { found: false, name: null, position: null };
}

// ========================================
// FUZZY CRITIC MATCHING (1B-ii)
// ========================================

/**
 * Normalize a name for comparison: lowercase, trim, collapse whitespace
 * @param {string} name
 * @returns {string}
 */
function normalizeName(name) {
  if (!name) return '';
  return name.toLowerCase().trim().replace(/\s+/g, ' ').replace(/[.,]/g, '');
}

/**
 * Check if an extracted byline name matches the expected critic name.
 * Handles: exact match, reversed order, last-name-only, abbreviated first name.
 *
 * @param {string} extractedName - Name found in the text
 * @param {string} expectedCritic - Expected critic name from metadata
 * @returns {boolean}
 */
function matchesCritic(extractedName, expectedCritic) {
  if (!extractedName || !expectedCritic) return false;

  const extracted = normalizeName(extractedName);
  const expected = normalizeName(expectedCritic);

  if (!extracted || !expected) return false;

  // 1. Exact match
  if (extracted === expected) return true;

  // Split into parts
  const extractedParts = extracted.split(' ').filter(p => p.length > 0);
  const expectedParts = expected.split(' ').filter(p => p.length > 0);

  if (extractedParts.length === 0 || expectedParts.length === 0) return false;

  // 2. Reversed order (e.g., "Green, Jesse" vs "Jesse Green")
  if (extractedParts.length >= 2 && expectedParts.length >= 2) {
    const extractedReversed = [...extractedParts].reverse().join(' ');
    if (extractedReversed === expected) return true;
  }

  // 3. Last name only match (e.g., "Green" matches "Jesse Green")
  const extractedLast = extractedParts[extractedParts.length - 1];
  const expectedLast = expectedParts[expectedParts.length - 1];
  if (extractedParts.length === 1 && extractedLast === expectedLast) return true;
  if (expectedParts.length === 1 && expectedLast === extractedLast) return true;

  // 4. Abbreviated first name (e.g., "J. Green" matches "Jesse Green")
  if (extractedParts.length >= 2 && expectedParts.length >= 2) {
    // Last names must match
    if (extractedLast !== expectedLast) return false;

    const extractedFirst = extractedParts[0];
    const expectedFirst = expectedParts[0];

    // Check if one is an abbreviation of the other
    if (extractedFirst.length <= 2 && expectedFirst.startsWith(extractedFirst.replace('.', ''))) return true;
    if (expectedFirst.length <= 2 && extractedFirst.startsWith(expectedFirst.replace('.', ''))) return true;

    // 5. One dropped/added letter in a first name of 4+ letters, same last name and part count
    // (BRO-6716: 1 Minute Critic printed "By Emly Chackerian" for Emily Chackerian, and the
    // byline check dropped her review as another author's).
    if (extractedParts.length === expectedParts.length && Math.min(extractedFirst.length, expectedFirst.length) >= 4
      && extractedParts.slice(1).join(' ') === expectedParts.slice(1).join(' ')
      && isOneEditApart(extractedFirst, expectedFirst)) return true;
  }

  return false;
}

/**
 * True when a and b differ by exactly one inserted or deleted character. A swapped
 * letter is not counted: Mark and Mary Smith are two people, Emly is Emily misprinted.
 */
function isOneEditApart(a, b) {
  if (Math.abs(a.length - b.length) !== 1) return false;
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  let i = 0;
  while (i < short.length && long[i] === short[i]) i++;
  // Interior edits only (Emly/Emily). An edit at either end is usually another
  // name (Eric/Erica, Jess/Jesse, Alan/Alana), so it never matches.
  if (i === 0 || i >= long.length - 1) return false;
  return long.slice(i + 1) === short.slice(i);
}

// ========================================
// CONTENT FINGERPRINT / HASH DEDUP (1C)
// ========================================

/**
 * Compute a content fingerprint for deduplication.
 * Normalizes text (lowercase, strip whitespace/punctuation), takes first N chars, and hashes.
 *
 * @param {string} text - Review text
 * @param {number} [length=500] - Number of chars to use for fingerprint
 * @returns {string} - Hex digest fingerprint
 */
function computeContentFingerprint(text, length = 500) {
  if (!text || text.trim().length === 0) return '';

  // Normalize: lowercase, strip whitespace and punctuation, take first N chars
  const normalized = text.toLowerCase()
    .replace(/[\s\r\n]+/g, '')
    .replace(/[^a-z0-9]/g, '')
    .substring(0, length);

  if (normalized.length < 50) return ''; // Too short to fingerprint

  // Simple hash (djb2) - no need for crypto dependency
  let hash = 5381;
  for (let i = 0; i < normalized.length; i++) {
    hash = ((hash << 5) + hash) + normalized.charCodeAt(i);
    hash = hash & hash; // Convert to 32-bit integer
  }

  return Math.abs(hash).toString(16).padStart(8, '0');
}

/**
 * Detect garbage from LLM reasoning text.
 * When LLM confidence is "low" and reasoning matches known patterns indicating
 * the text is not a real review, flag it for re-scraping.
 *
 * @param {string} reasoning - The LLM reasoning text
 * @param {string} confidence - The LLM confidence level
 * @returns {{ isGarbage: boolean, matchedPattern: string|null }}
 */
function detectGarbageFromReasoning(reasoning, confidence) {
  if (!reasoning || confidence !== 'low') {
    return { isGarbage: false, matchedPattern: null };
  }

  const lowerReasoning = reasoning.toLowerCase();

  const GARBAGE_PATTERNS = [
    { pattern: 'not a review', label: 'not-a-review' },
    { pattern: 'not a theater review', label: 'not-a-theater-review' },
    { pattern: 'not a broadway review', label: 'not-a-broadway-review' },
    { pattern: 'plot summary without evaluation', label: 'plot-summary-only' },
    { pattern: 'headline only', label: 'headline-only' },
    { pattern: 'appears to be an advertisement', label: 'advertisement' },
    { pattern: 'paid placement', label: 'paid-placement' },
    { pattern: 'press release', label: 'press-release' },
    { pattern: 'not related to', label: 'unrelated-content' },
    { pattern: 'completely unrelated', label: 'unrelated-content' },
    { pattern: 'wrong article', label: 'wrong-article' },
    { pattern: 'different show', label: 'different-show' },
    { pattern: 'news feed', label: 'news-feed' },
    { pattern: 'news article', label: 'news-article' },
    { pattern: 'health article', label: 'health-article' },
    { pattern: 'drug disposal', label: 'wrong-content' },
    { pattern: 'no review content', label: 'no-review-content' }
  ];

  for (const { pattern, label } of GARBAGE_PATTERNS) {
    if (lowerReasoning.includes(pattern)) {
      return { isGarbage: true, matchedPattern: label };
    }
  }

  return { isGarbage: false, matchedPattern: null };
}

// ========================================
// CONTENT-TO-SHOW VERIFICATION (1D)
// ========================================

/**
 * Common English words that are also surnames — skip these in name matching
 * to avoid false positives (e.g., "Young" appearing in review text ≠ director named Young).
 * @type {Set<string>}
 */
const COMMON_WORD_NAMES = new Set([
  'young', 'lee', 'green', 'white', 'king', 'rose', 'grace', 'grey', 'gray',
  'long', 'stone', 'wood', 'fields', 'love', 'page', 'rice', 'cross', 'bell',
  'day', 'park', 'fox', 'wolf', 'ford', 'chase', 'rich', 'wall', 'grant',
  'joy', 'hope', 'may', 'mark', 'art', 'new', 'best', 'fine', 'bright',
  'strong', 'fair', 'sharp', 'will', 'cash', 'bush', 'lane', 'miles',
]);

/**
 * Check if a person name appears in text, with safeguards against false positives.
 *
 * @param {string} text - Lowercased review text
 * @param {string} name - Person name (e.g., "Marc Bruni")
 * @returns {boolean}
 */
function nameFoundInText(text, name) {
  if (!name || !text) return false;

  const parts = name.toLowerCase().replace(/-/g, ' ').trim().split(/\s+/).filter(p => p.length > 0);
  if (parts.length === 0) return false;

  const lastName = parts[parts.length - 1];
  const firstName = parts[0];

  // Skip if last name is a common English word
  if (COMMON_WORD_NAMES.has(lastName)) {
    // For common-word last names, require BOTH first and last name present
    if (parts.length >= 2 && firstName.length >= 3) {
      return text.includes(firstName) && text.includes(lastName);
    }
    return false;
  }

  // Short last names (<5 chars) require first+last to avoid false positives
  if (lastName.length < 5 && parts.length >= 2) {
    return text.includes(firstName) && text.includes(lastName);
  }

  // For longer last names, last name alone is sufficient
  // Also try hyphen-stripped version ("Lin-Manuel" → "lin manuel")
  const nameNormalized = name.toLowerCase().replace(/-/g, ' ');
  if (text.includes(nameNormalized)) return true;
  if (text.includes(lastName)) return true;

  return false;
}

/**
 * Broadway venue aliases — groups of names that refer to the same physical theater
 * or to a producer that uses that theater as its Broadway home.
 *
 * Without this map the content classifier marks reviews "Wrong production"
 * when a critic names the producing company instead of the venue, e.g. an
 * NYSR review of a Becky Shaw revival at the Hayes Theater that says
 * "Second Stage Theater" (Second Stage's Broadway home is the Hayes).
 *
 * Each inner array is a group: any one alias matched in review text is
 * sufficient to count as a venue-name hit for any show whose venue is in the
 * same group.
 */
const VENUE_ALIAS_GROUPS = [
  // Hayes Theater — Second Stage's Broadway home
  ['Hayes Theater', 'Helen Hayes Theater', 'Helen Hayes Theatre', 'Second Stage Theater', 'Second Stage Theatre', 'Second Stage'],
  // Friedman Theatre — Manhattan Theatre Club's Broadway home
  ['Samuel J. Friedman Theatre', 'Friedman Theatre', 'Friedman Theater', 'Manhattan Theatre Club', 'Manhattan Theater Club', 'MTC'],
  // Lincoln Center Theater — three venues
  ['Vivian Beaumont Theater', 'Vivian Beaumont Theatre', 'Beaumont Theater', 'Beaumont Theatre', 'Lincoln Center Theater', 'Lincoln Center Theatre', 'LCT'],
  ['Mitzi E. Newhouse Theater', 'Newhouse Theater', 'Mitzi Newhouse', 'Lincoln Center Theater', 'LCT'],
  // Roundabout Theatre Company — multiple Broadway venues
  ['American Airlines Theatre', 'American Airlines Theater', 'Roundabout Theatre Company', 'Roundabout Theatre', 'Roundabout'],
  ['Studio 54', 'Roundabout Theatre Company', 'Roundabout'],
  ['Stephen Sondheim Theatre', 'Sondheim Theatre', 'Sondheim Theater', 'Roundabout Theatre Company', 'Roundabout'],
  ['Todd Haimes Theatre', 'Todd Haimes Theater', 'Roundabout Theatre Company', 'Roundabout'],
  // Lyceum — sometimes referred to by producer
  ['Lyceum Theatre', 'Lyceum Theater'],
  // City Center Encores — at NY City Center (counted as Broadway when the producer says so)
  ['New York City Center', 'NY City Center', 'City Center Encores', 'Encores'],
];

const _venueAliasIndex = (() => {
  const map = new Map();
  for (const group of VENUE_ALIAS_GROUPS) {
    for (const alias of group) {
      const key = alias.toLowerCase().replace(/\s+/g, ' ').trim();
      if (!map.has(key)) map.set(key, group);
    }
  }
  return map;
})();

/**
 * Return all alias names for a given venue. Always includes the venue itself
 * even if no alias group is registered.
 */
function getVenueAliasGroup(venue) {
  if (!venue) return [];
  const key = venue.toLowerCase().replace(/\s+/g, ' ').trim();
  const group = _venueAliasIndex.get(key);
  if (group) return group;
  return [venue];
}

/**
 * Verify whether fullText content matches the expected show.
 *
 * Uses weighted signals from show metadata (title, director, venue, cast, creative team)
 * to determine if the scraped text is actually about the right show. Designed to catch
 * wrong-show content (film reviews, different productions, unrelated articles) while
 * minimizing false positives.
 *
 * Key design decisions (informed by critique review):
 * - Title matching uses word-level matching, not just exact substring, to handle
 *   informal names ("Gatsby" for "The Great Gatsby", "Outsiders" for "The Outsiders")
 * - Film/movie penalty REMOVED: 40%+ of Broadway shows are adaptations where critics
 *   routinely compare stage to screen — this caused mass false deletions in testing
 * - Auto-null threshold requires score <= -5 with 2+ independent negative signals
 *   (the function returns the score; callers enforce the threshold)
 * - Reuses show title list from loadBroadwayShows() for "wrong show" detection
 *
 * @param {string} fullText - The review full text to verify
 * @param {Object} showMetadata - Show object from shows.json
 * @param {string} showMetadata.title - Show title
 * @param {string} [showMetadata.venue] - Theater/venue name
 * @param {Array<{name: string, role: string}>} [showMetadata.creativeTeam] - Creative team
 * @param {Array<{name: string}>} [showMetadata.cast] - Cast members
 * @param {string} [showMetadata.id] - Show ID (e.g., "great-gatsby-2024")
 * @returns {{
 *   verdict: 'confident_match' | 'probable_match' | 'uncertain' | 'probable_mismatch' | 'confident_mismatch',
 *   score: number,
 *   negativeSignalCount: number,
 *   positiveSignals: string[],
 *   negativeSignals: string[],
 *   details: { titleFound: boolean, directorFound: boolean, venueFound: boolean, castFound: number, wrongShowMentioned: string|null }
 * }}
 */
function verifyFullTextContent(fullText, showMetadata) {
  if (!fullText || !showMetadata) {
    return {
      verdict: 'uncertain',
      score: 0,
      negativeSignalCount: 0,
      positiveSignals: [],
      negativeSignals: ['Missing fullText or showMetadata'],
      details: { titleFound: false, directorFound: false, venueFound: false, castFound: 0, wrongShowMentioned: null }
    };
  }

  // Normalize text: lowercase and normalize apostrophes/quotes for matching
  const text = fullText.toLowerCase().replace(/[\u2018\u2019\u201C\u201D\u2032\u2033]/g, c =>
    c === '\u2018' || c === '\u2019' || c === '\u2032' ? "'" : '"'
  );
  const title = (showMetadata.title || '').toLowerCase().trim().replace(/[\u2018\u2019\u201C\u201D\u2032\u2033]/g, c =>
    c === '\u2018' || c === '\u2019' || c === '\u2032' ? "'" : '"'
  );
  let score = 0;
  const positiveSignals = [];
  const negativeSignals = [];
  let negativeSignalCount = 0;
  const details = {
    titleFound: false,
    directorFound: false,
    venueFound: false,
    castFound: 0,
    wrongShowMentioned: null
  };

  // --- POSITIVE SIGNALS ---

  // 1. Show title check (+3)
  // Use multiple matching strategies to handle informal names
  if (title.length > 0) {
    let titleFound = false;

    // Exact title match
    if (text.includes(title)) {
      titleFound = true;
    }

    // Without "The"/"A"/"An" prefix
    if (!titleFound) {
      const withoutArticle = title.replace(/^(the|a|an)\s+/, '');
      if (withoutArticle.length > 3 && text.includes(withoutArticle)) {
        titleFound = true;
      }
    }

    // Title words check: for multi-word titles, check if significant words appear
    // This handles "Gatsby" for "The Great Gatsby", "Outsiders" for "The Outsiders"
    if (!titleFound) {
      const titleWords = title
        .replace(/^(the|a|an)\s+/, '')
        .replace(/['\u2018\u2019]/g, '') // Strip apostrophes so "doll's" → "dolls", matches text "dolls"
        .split(/[\s:,\-–—]+/)
        .filter(w => w.length > 3 && !['the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'part', 'musical'].includes(w));

      // Also search in apostrophe-stripped text
      const textNoApostrophe = text.replace(/['\u2018\u2019]/g, '');

      if (titleWords.length > 0) {
        const matchedWords = titleWords.filter(w => text.includes(w) || textNoApostrophe.includes(w));
        // For single-word titles, require exact match
        // For multi-word titles, require half of significant words (50% threshold)
        // 50% catches "A Bronx Tale The Musical" matching on "bronx" + "tale" (2/3)
        if (titleWords.length === 1 && matchedWords.length === 1) {
          titleFound = true;
        } else if (titleWords.length >= 2 && matchedWords.length >= Math.ceil(titleWords.length * 0.5)) {
          titleFound = true;
        }
      }
    }

    // Check show ID words as fallback (e.g., "back-to-the-future-2023" → "back", "future")
    // Task #947: filter through GENERIC_ID_WORDS first — same generic-word
    // rubber-stamp risk as validateShowMentioned's Check 2 (e.g.
    // 'a-woman-among-women-off-broadway-2026' -> ['woman','among','women','broadway'],
    // all generic, none of which should count as show-specific evidence here.
    if (!titleFound && showMetadata.id) {
      const idBase = showMetadata.id.replace(/-\d{4}$/, '');
      const idWords = idBase.split('-')
        .filter(w => w.length > 4 && !['the', 'and', 'for'].includes(w))
        .filter(w => !GENERIC_ID_WORDS.has(w));
      if (idWords.length >= 2) {
        const matchedIdWords = idWords.filter(w => text.includes(w));
        if (matchedIdWords.length >= 2) {
          titleFound = true;
        }
      }
    }

    if (titleFound) {
      score += 3;
      positiveSignals.push(`Show title "${showMetadata.title}" found in text`);
      details.titleFound = true;
    }
  }

  // 2. Director name (+2)
  const creativeTeam = showMetadata.creativeTeam || [];
  const directors = creativeTeam.filter(c =>
    c.role && c.role.toLowerCase().includes('direct')
  );
  for (const director of directors) {
    if (nameFoundInText(text, director.name)) {
      score += 2;
      positiveSignals.push(`Director "${director.name}" found`);
      details.directorFound = true;
      break; // Only count once
    }
  }

  // 3. Theater/venue name (+1) — checks the venue and its aliases.
  // Many Broadway theaters are referenced by producer name or shortened form
  // ("Second Stage Theater" for Hayes Theater = Second Stage's Broadway home;
  // "MTC" for Friedman Theatre, etc.). Without alias awareness the classifier
  // flags accurate reviews as wrongProduction.
  if (showMetadata.venue) {
    const aliasGroups = getVenueAliasGroup(showMetadata.venue);
    let venueHit = null;
    for (const alias of aliasGroups) {
      const venueWords = alias.toLowerCase().replace(/\s*(theatre|theater)\s*/gi, '').trim();
      if (venueWords.length > 3 && text.includes(venueWords)) {
        venueHit = alias;
        break;
      }
    }
    if (venueHit) {
      score += 1;
      positiveSignals.push(`Venue "${showMetadata.venue}" found${venueHit !== showMetadata.venue ? ` (via alias "${venueHit}")` : ''}`);
      details.venueFound = true;
    }
  }

  // 4. Cast members (+2 if 2+ found)
  const cast = showMetadata.cast || [];
  if (cast.length > 0) {
    let castMatches = 0;
    for (const member of cast) {
      if (nameFoundInText(text, member.name)) {
        castMatches++;
        if (castMatches >= 2) break;
      }
    }
    if (castMatches >= 2) {
      score += 2;
      positiveSignals.push(`${castMatches} cast members found`);
      details.castFound = castMatches;
    }
  }

  // 5. Other creative team (choreographer, playwright, composer) (+1 each, cap +2)
  let creativeBonus = 0;
  const nonDirectorCreative = creativeTeam.filter(c =>
    c.role && !c.role.toLowerCase().includes('direct') &&
    /choreograph|book|music|lyrics|playwright|compos/i.test(c.role)
  );
  for (const person of nonDirectorCreative) {
    if (nameFoundInText(text, person.name)) {
      creativeBonus++;
      positiveSignals.push(`Creative team "${person.name}" (${person.role}) found`);
      if (creativeBonus >= 2) break;
    }
  }
  score += Math.min(creativeBonus, 2);

  // --- NEGATIVE SIGNALS ---

  // 6. Show title NOT found (-3)
  if (!details.titleFound && title.length > 0) {
    score -= 3;
    negativeSignals.push(`Show title "${showMetadata.title}" not found in text`);
    negativeSignalCount++;
  }

  // 7. Different show title mentioned 3+ times (-2)
  // Use cached show titles from loadBroadwayShows()
  const allShowTitles = loadBroadwayShows();
  const titleLower = title.toLowerCase();
  for (const otherTitle of allShowTitles) {
    // Skip if it's the current show or a substring of the current show
    if (otherTitle === titleLower) continue;
    if (titleLower.includes(otherTitle) || otherTitle.includes(titleLower)) continue;
    // Skip very short titles that match common words
    if (otherTitle.length <= 4) continue;

    // Count occurrences
    let count = 0;
    let searchStart = 0;
    while (searchStart < text.length) {
      const idx = text.indexOf(otherTitle, searchStart);
      if (idx === -1) break;
      count++;
      searchStart = idx + otherTitle.length;
      if (count >= 3) break;
    }

    if (count >= 3) {
      score -= 2;
      negativeSignals.push(`Different show "${otherTitle}" mentioned ${count}+ times`);
      negativeSignalCount++;
      details.wrongShowMentioned = otherTitle;
      break; // Only flag the first wrong show
    }
  }

  // --- VERDICT ---
  let verdict;
  if (score >= 3) {
    verdict = 'confident_match';
  } else if (score >= 1) {
    verdict = 'probable_match';
  } else if (score === 0) {
    verdict = 'uncertain';
  } else if (score >= -2) {
    verdict = 'probable_mismatch';
  } else {
    verdict = 'confident_mismatch';
  }

  return {
    verdict,
    score,
    negativeSignalCount,
    positiveSignals,
    negativeSignals,
    details
  };
}

// ========================================
// AUTHOR EXTRACTION FROM HTML (1B-iii)
// ========================================
// Multi-strategy author extraction: meta tags → JSON-LD → byline CSS → text byline.

function isValidAuthorName(name) {
  if (!name) return false;
  const trimmed = name.trim();
  if (trimmed.length < 3 || trimmed.length > 60) return false;
  if (trimmed.includes('<') || trimmed.includes('>')) return false;
  if (trimmed.includes('http') || trimmed.includes('www')) return false;
  const words = trimmed.split(/\s+/);
  if (words.length < 2 || words.length > 5) return false;
  const skipNames = ['the new', 'associated press', 'nbc', 'abc', 'cbs', 'fox', 'bloomberg',
                     'entertainment weekly', 'time out', 'daily news', 'new york',
                     'los angeles', 'chicago tribune', 'washington post', 'staff writer',
                     'staff reporter', 'theater critic', 'drama critic', 'theatre critic',
                     'arts editor', 'culture editor', 'guest writer', 'special to',
                     'tribune news', 'news service', 'wire service'];
  if (skipNames.some(s => trimmed.toLowerCase().includes(s))) return false;
  // A CMS account ("Sam - Admin") is the site, not the critic (BRO-5317).
  if (require('./byline-recovery').CMS_ADMIN_HANDLE_RE.test(trimmed)) return false;
  // The Recs house signature ("The Recs IT", "The Recs RDC - Name") is never a
  // name as-is; extractTheRecsByline takes the name out of it (BRO-7477).
  if (/^the\s+recs\b/i.test(trimmed)) return false;
  return true;
}

function cleanAuthorName(name) {
  let cleaned = name.trim();
  // ", Editor-in-Chief" / ", Chief Theatre Critic" ride along in meta authors
  // (Theater Scene, BRO-7745): one implementation, byline-normalization's.
  cleaned = require('./byline-normalization').stripBylineSuffixes(cleaned) || cleaned;
  // Strip any residual HTML tags (e.g., "Lisa Martland<br>")
  cleaned = cleaned.replace(/<[^>]+>/g, '').trim();
  // Strip HTML entities
  cleaned = cleaned.replace(/&[a-z]+;/gi, '').trim();
  cleaned = cleaned.replace(/^By\s+/i, '');
  // A link label read as the name ("Read more articles by Loren Noveck", Exeunt; "View all
  // posts by X", Jetpack) and a one-word CamelCase house name before the critic ("CurtainUp,
  // Dan Rubins" in CurtainUp's meta author) are not part of the name (BRO-7780). The CamelCase
  // word must be followed by a two-word name, and Mc/Mac/De/Van surnames are left alone, so an
  // inverted "McDonald, John" is untouched.
  cleaned = cleaned.replace(/^(?:read\s+more|view\s+all|see\s+all|more)\s+(?:articles|posts|stories|reviews)\s+by\s+/i, '');
  cleaned = cleaned.replace(/^(?!(?:Mc|Mac|De|Di|Da|Du|La|Le|Van|Von|O)[A-Z])[A-Z][a-z]+[A-Z][A-Za-z]+,\s+(?=[A-Z][a-z'’-]+\s+[A-Z])/, '');
  // Strip sentence-start prefixes that leak into critic names from text extraction
  // (e.g., "Although Dominic Cavendish", "For Chris Omaweng", "Only Andrzej Lukowski")
  cleaned = cleaned.replace(/^(?:Although|For|Only|When|While|Since|Because|But|And|With|From|Despite|Unlike|After|Before|During|Reviews?)\s+/i, '');
  // Strip wire service suffixes (AP, Associated, Associated Press, Reuters)
  cleaned = cleaned.replace(/\s+(?:Associated(?:\s+Press)?|AP|Reuters|UPI)\s*$/i, '').trim();
  cleaned = cleaned.replace(/[,;|]+$/, '').trim();
  // Fix double punctuation (e.g., "A.. " → "A. ")
  cleaned = cleaned.replace(/\.{2,}/g, '.');
  // Title-case: convert ALL CAPS to proper case, preserve abbreviations and small words
  const PRESERVE_UPPER = new Set(['II', 'III', 'IV', 'UK', 'US', 'USA', 'NYC', 'THR', 'NBC', 'CBS', 'AP']);
  const KEEP_LOWER = new Set(['and', 'or', 'the', 'of', 'in', 'for', 'to', 'by', 'de', 'van', 'von', 'di', 'del', 'la', 'le', 'el']);
  cleaned = cleaned.split(/\s+/).filter(Boolean).map((w, i) => {
    if (w.length <= 2) return w;
    if (PRESERVE_UPPER.has(w.toUpperCase())) return w.toUpperCase();
    if (/^[A-Z]\./.test(w)) return w; // Preserve dot-separated initials (A.R.)
    if (/^\(/.test(w)) return w; // Preserve parenthetical words as-is
    if (i > 0 && KEEP_LOWER.has(w.toLowerCase())) return w.toLowerCase();
    // If word is all-caps, convert to title case
    if (w === w.toUpperCase()) return w[0].toUpperCase() + w.slice(1).toLowerCase();
    return w[0].toUpperCase() + w.slice(1);
  }).join(' ');
  return cleaned;
}

// Months — used to stop byline capture before a trailing publish date.
const _BYLINE_MONTHS = new Set([
  'january', 'february', 'march', 'april', 'may', 'june', 'july',
  'august', 'september', 'october', 'november', 'december',
]);

/**
 * Extract the real critic byline from a theaterlife.com review body.
 *
 * theaterlife.com (WordPress) attributes EVERY post to the site owner
 * "Barry Gordin" via the author vcard (class="author vcard" → /author/barry/).
 * That is the CMS account, never the review's critic — the real byline is the
 * in-body "By: <name>" line near the top of the article (e.g. "By: Samuel L.
 * Leiter"). The generic extractors pick the vcard first, so 366 reviews were
 * mis-bylined "Barry Gordin" before this. See Notion 39b637c5.
 *
 * Conservative First-[MiddleInitial]-Last parse: returns null when the shape is
 * ambiguous so the caller can route the file to manual triage rather than guess.
 * The "By:" colon form (double-spaced on some pages) is not caught by the shared
 * BYLINE_PATTERNS, which is why this is a dedicated parser.
 *
 * @param {string} text - Cleaned article text
 * @returns {string|null} Canonical critic name, or null if not confidently parseable
 */
function extractTheaterLifeByline(text) {
  if (!text) return null;
  const head = String(text).slice(0, 1200);
  // "By: Name" anywhere near the top — the colon makes this safe (prose almost
  // never writes "By:"). Fall back to "By Name" only at text-start or line-start
  // (no-colon form some posts use), anchored so it can't match "directed by" /
  // "produced by" in the body.
  let m = head.match(/\bBy:\s+([A-Z][^\n]{2,60})/);
  // No-colon form ("By <Name>" then the publish date). Require a "Month DD, YYYY"
  // to follow the name — theaterlife bylines are always "By <Name> <date>". The
  // trailing date distinguishes the real byline (even when an ALL-CAPS headline
  // precedes it) from a mid-body playwright credit ("By David Mamet, …"), and
  // works whether the byline and date are newline- or space-separated.
  if (!m) {
    m = head.match(/\bBy\s+([A-Z][A-Za-zÀ-ÿ.'’ -]{2,40}?)\s*\n*\s*(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2}/);
  }
  if (!m) return null;
  // Some posts glue the article text straight onto the byline with no space
  // ("By: Alix Cohen“We are merchants…" or "By: Alix CohenSeptember 19, 2025").
  // Cut at the first quote/paren, and cut a glued-on month ONLY when it's followed
  // by a date (digit) — so a real month-surname ("John March", "Ada DeMay") is
  // preserved while the glued publish date is dropped.
  const captured = m[1]
    .split(/[“”"«»(){}]/)[0]
    .replace(/([a-z])(?:January|February|March|April|May|June|July|August|September|October|November|December)(?=\s*\d)[\s\S]*/i, '$1');
  const tokens = captured.trim().split(/\s+/);
  const isCap = (t) => /^[A-ZÀ-Þ]/.test(t);
  const isInitial = (t) => /^[A-Z]\.?$/.test(t);
  const isName = (t) => /^[A-ZÀ-Þ][A-Za-zÀ-ÿ'’.\-]*$/.test(t) && !_BYLINE_MONTHS.has(t.toLowerCase());
  if (tokens.length < 2 || !isName(tokens[0]) || !isName(tokens[1])) return null;
  let name;
  // "Samuel L. Leiter" — First + middle initial + Last
  if (isInitial(tokens[1]) && tokens[2] && isName(tokens[2]) && !isInitial(tokens[2])) {
    name = `${tokens[0]} ${tokens[1]} ${tokens[2]}`;
  } else {
    // First + Last (stop here — extra tokens are body text, e.g. "Isa Goldberg Transferred…")
    name = `${tokens[0]} ${tokens[1]}`;
  }
  if (isNonNameWord(name)) return null;
  if (!isValidAuthorName(name)) return null;
  const cleaned = cleanAuthorName(name);
  // The vcard owner is never a real byline; if the body somehow says "By: Barry
  // Gordin", treat it as unparseable rather than re-stamping the phantom.
  if (/^barry\s+gordin$/i.test(cleaned)) return null;
  return cleaned;
}

/**
 * culturesauce.com inline byline: "... Date: October 4, 2026 Author: Thom Geier ..."
 * @param {string} text
 * @returns {string | null}
 */
function extractCultureSauceInlineAuthor(text) {
  const m = String(text || '').slice(0, 1500).match(/\bDate:\s*[A-Z][a-z]+ \d{1,2}, \d{4}\s+Author:\s+([A-Z][\p{L}'’.-]+(?: [A-Z][\p{L}'’.-]+))(?=\s|$)/u);
  return m ? m[1] : null;
}

/**
 * Extract author name from HTML using multiple strategies.
 * Priority: meta tags → JSON-LD → byline CSS → text-based extractByline()
 *
 * options.excludeNames (the show's cast + creative team) also vetoes the
 * meta/JSON-LD/CSS answer. It used to reach only the text-byline fallback, so
 * a meta author was returned unchecked: a Theatricalia production page credits
 * the play's author, and the collector renamed
 * night-of-january-16th-off-broadway-2026's --unknown file to the playwright
 * "Ayn Rand" (BRO-5065). The veto is an EXACT normalized-name match (the
 * text fallback's fuzzy last-name rule would drop a real critic who merely
 * resembles a cast member), and a vetoed answer falls through to the text
 * byline, which can still find the real critic.
 */
function extractAuthorFromHtml(html, text, options = {}) {
  const name = withPrintedCredit(extractAuthorFromHtmlUnfiltered(html, text, options), text, options);
  const excluded = options && Array.isArray(options.excludeNames)
    ? new Set(options.excludeNames.map(normalizeName).filter(Boolean))
    : null;
  if (!name || !excluded || !excluded.has(normalizeName(name))) return name;
  if (!text) return null;
  const bylineResult = extractByline(text, options);
  if (bylineResult.found && isValidAuthorName(bylineResult.name)
    && !excluded.has(normalizeName(cleanAuthorName(bylineResult.name)))) {
    return cleanAuthorName(bylineResult.name);
  }
  return null;
}

/**
 * BRO-7745: outlets in byline-from-text's PRINTED_BYLINE_OVERRIDES print the
 * critic in the article ("Review by Ruth Sealey", "Written by Roby for Theatre
 * and Tonic") while their meta/JSON-LD/CMS author is the account that posted it.
 * The record writer already applies that credit on write, but this extractor is
 * what ingest and the collector read first, and it returned the poster. Same
 * rule as the writer: a credit naming the same person keeps the fuller name.
 */
function withPrintedCredit(name, text, options = {}) {
  if (!text || !options) return name;
  let outletId = options.outletId || null;
  if (!outletId && options.url) {
    try { outletId = (require('./review-normalization').resolveOutletFromUrl(options.url) || {}).outletId || null; } catch { outletId = null; }
  }
  if (!outletId) return name;
  const printed = require('./byline-from-text').printedBylineOverride(outletId, text, options.url, name || undefined);
  return printed ? (cleanAuthorName(printed) || printed) : name;
}

// Outlets whose only author markup is a site-wide account (BRO-6518); see the
// check in extractAuthorFromHtmlUnfiltered. Matched on the parsed hostname or the
// outlet id, so a query string naming the domain cannot trigger it.
const SITE_WIDE_AUTHOR_HOSTS = new Set(['aroundthetownchicago.com', 'picksinsix.com', 'conversationswithedtracy.com', 'chicagotheaterandarts.com']);
// The account names those pages print on every post. Only these are treated as
// "no byline" when a stored review carries them; a real critic stored on the
// same outlet (Julia W. Rath, Reno Lovison) is a real byline.
const SITE_WIDE_AUTHOR_ACCOUNTS = new Set(['jacob davis', 'frank meccia', 'ed tracy', 'jodie jacobs']);
function isSiteWideAuthorAccount(name) { return SITE_WIDE_AUTHOR_ACCOUNTS.has(String(name || '').trim().toLowerCase()); }
const SITE_WIDE_AUTHOR_OUTLETS = new Set(['around-the-town-chicago', 'picksinsix', 'chicagotheaterandarts']);
function isSiteWideAuthorSource({ url, outletId } = {}) {
  if (outletId && SITE_WIDE_AUTHOR_OUTLETS.has(String(outletId))) return true;
  if (!url) return false;
  let host;
  try { host = new URL(String(url)).hostname.toLowerCase().replace(/^www\./, ''); } catch { return false; }
  for (const h of SITE_WIDE_AUTHOR_HOSTS) if (host === h || host.endsWith(`.${h}`)) return true;
  return false;
}

// "The Recs RDC - Randall David Cook" -> "Randall David Cook" (BRO-7477).
// Returns { signed, name }: signed=true when the page carries a "The Recs ..."
// house signature at all, so a bare "The Recs IT" yields no name instead of
// falling through to the generic meta reader (which would accept it).
const THE_RECS_SIGNED_RE = /^\s*the\s+recs\b/i;
const THE_RECS_SIGNATURE_RE = /^\s*[Tt]he\s+[Rr]ecs\s+[A-Z]{1,4}\s*[-\u2013\u2014]\s*(.+?)\s*$/;
function extractTheRecsByline(html) {
  if (!html) return { signed: false, name: null };
  const { decodeHtmlEntities } = require('./text-cleaning');
  const candidates = [];
  const meta = /<meta\b[^>]*\bname=["']author["'][^>]*>/i.exec(html);
  const metaContent = meta && /\bcontent=(["'])(.*?)\1/i.exec(meta[0]);
  if (metaContent) candidates.push(metaContent[2]);
  const ld = /"author"\s*:\s*\{[^}]*?"name"\s*:\s*"((?:[^"\\]|\\.)+)"/.exec(html);
  if (ld) { try { candidates.push(JSON.parse(`"${ld[1]}"`)); } catch { candidates.push(ld[1]); } }
  let signed = false;
  for (const raw of candidates) {
    const value = decodeHtmlEntities(raw).replace(/\s+/g, ' ');
    if (!THE_RECS_SIGNED_RE.test(value)) continue;
    signed = true;
    const m = THE_RECS_SIGNATURE_RE.exec(value);
    if (m && isValidAuthorName(m[1])) return { signed, name: cleanAuthorName(m[1]) };
  }
  return { signed, name: null };
}
/**
 * BRO-7780: the outlet-specific byline rules, split out so the shared page reader
 * (page-byline.js) runs them first and honours their verdict. Returns undefined when no rule
 * applies to this page, a name when one does, and null when the rule says the page names
 * nobody (site-wide account hosts, a TheaterMania page with an empty or missing author area).
 * A null must END the read: falling through hands the page to the JSON-LD/meta readers, which
 * credit the account that posted it (BRO-6518, BRO-7745).
 */
function outletBylineOverride(html, text, options = {}) {
  if (!html) return undefined;

  // Outlet override: theaterlife.com's author vcard is the site owner "Barry
  // Gordin" on every post, so the generic byline-CSS strategy mis-attributes
  // every review. Prefer the in-body "By: <name>" for this outlet. Notion 39b637c5.
  if (options && options.url && /(^|\/\/|\.)theaterlife\.com/i.test(String(options.url))) {
    const tl = extractTheaterLifeByline(text);
    if (tl) return tl;
  }

  // Outlets whose only author markup is a site-wide account (BRO-6518): every
  // Around the Town Chicago post read as "Jacob Davis" or "Frank Meccia", every
  // PicksInSix post as "Ed Tracy", every Chicago Theater and Arts post as
  // "Jodie Jacobs", whoever wrote it (476 of 1,764 Chicago
  // reviews misnamed). No name beats a wrong one: callers that know the byline
  // pass it (ingest-urls "URL | Critic"), backfill-tic-bylines.js fixes the rest.
  if (options && isSiteWideAuthorSource(options)) return null;

  // Outlets that print the critic in their own page layout (BRO-9989). A miss falls through.
  {
    const own = require('./outlet-page-author').outletPageAuthor(html, options || {});
    if (own === null) return null;
    if (own && isValidAuthorName(own)) return cleanAuthorName(own);
  }

  // Outlet override: thestage.co.uk prints the critic as an inline anchor
  // right under the headline — <a class="aos-ArticleAuthor ..." title="Holly
  // O'Mahony" href="/hollyom">by&nbsp;Holly O'Mahony</a>. The title attribute
  // is per-article (not a shared site account), so it's a reliable signal,
  // but it's HTML-entity-encoded (numeric entities like &#x27;) which the
  // generic byline patterns below don't decode — decode before validating.
  // Attribute order isn't assumed (capture the whole anchor, pull title from
  // within it) since a template/cache variant could emit title before class.
  // BRO-171 (545 Unknown-critic recovery sweep).
  if (options && options.url && /(^|\/\/|\.)thestage\.co\.uk/i.test(String(options.url))) {
    const tsAnchor = /<a\b[^>]*\baos-ArticleAuthor\b[^>]*>/.exec(html);
    const tsTitle = tsAnchor && /\btitle="([^"]+)"/.exec(tsAnchor[0]);
    if (tsTitle) {
      const { decodeHtmlEntities } = require('./text-cleaning');
      const decoded = decodeHtmlEntities(tsTitle[1]).replace(/\s+/g, ' ').trim();
      if (isValidAuthorName(decoded)) return cleanAuthorName(decoded);
    }
  }

  // Outlet override: therecs.co.uk signs every post "The Recs <initials> -
  // <Full Name>" in both <meta name="author"> and the JSON-LD author. The whole
  // string fails isValidAuthorName, so every Recs review landed as "Unknown"
  // (47 files, BRO-7477). Take the name after the initials; a bare
  // "The Recs IT" (no name) stays unresolved.
  // The signature is self-identifying, so this runs for every caller (some pass
  // no url/outletId). A bare "The Recs IT" falls through, and isValidAuthorName
  // refuses it in the generic readers, so the page's own "Reviewer:"/"By" line
  // still wins.
  {
    const recs = extractTheRecsByline(html);
    if (recs.name) return recs.name;
  }

  // Outlet override: theatermania.com's JSON-LD only references the author by
  // an opaque WP username slug ("@id":".../author/phempstead/#author") — the
  // display name is never inlined on the page. Resolve the slug against the
  // outlet's known critic roster (data/critic-registry.json) using ONLY an
  // unambiguous "first-initial + lastname" or "firstname" match; anything
  // else is left unresolved rather than guessed — a wrong default critic
  // previously misattributed 30/31 Plays International reviews (2026-08-03).
  // BRO-171.
  //
  // BRO-7745: that JSON-LD author is whoever POSTED the article (often editor
  // David Gordon), not the critic. The visible byline
  // <a id="article-author-tag" href="/authors/<slug>">Name</a> names the critic,
  // so it wins; it is TheaterMania's own markup, so it is read without a url.
  // A current-template page whose author area is empty names nobody, and the
  // slug is only trusted on the old template that has no author area at all.
  {
    const visible = require('./byline-extraction').extractTheaterManiaAuthorTag(html);
    if (visible && isValidAuthorName(visible)) return cleanAuthorName(visible);
  }
  if (options && options.url && /(^|\/\/|\.)theatermania\.com/i.test(String(options.url))) {
    // Any name inside the author area (a markup variant the strict tag regex
    // misses) is the byline; an empty area names nobody, never the poster slug.
    const area = /<section\b[^>]*\bclass=["'][^"']*\bauthor-area\b[^>]*>([\s\S]*?)<\/section>/i.exec(html);
    if (area) {
      const p = /<p\b[^>]*\bclass=["'][^"']*\bauthor-name\b[^>]*>([\s\S]*?)<\/p>/i.exec(area[1]);
      const name = p ? require('./text-cleaning').decodeHtmlEntities(p[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() : '';
      return name && isValidAuthorName(name) ? cleanAuthorName(name) : null;
    }
    // BRO-7777: a page with no author area (old template, or a dead "Nothing Found" page) names
    // nobody. The JSON-LD @id slug is the POSTING account (David Gordon on 13+ reviews,
    // BRO-7745), so it is never read here: a printed "By Name" opening line, else null.
    return theaterManiaPrintedByline(text);
  }

  return undefined;
}

/** "By First Last" as the article text's opening line (TheaterMania's old template printed it there). */
function theaterManiaPrintedByline(text) {
  const m = /^\s*By:?\s+([A-Z][A-Za-z.'’-]+(?:\s+[A-Z][A-Za-z.'’-]+){1,3})\s*(?:\n|$)/.exec(String(text || '').slice(0, 200));
  return m && isValidAuthorName(m[1]) ? cleanAuthorName(m[1]) : null;
}

function extractAuthorFromHtmlUnfiltered(html, text, options = {}) {
  if (!html) return null;
  {
    const override = outletBylineOverride(html, text, options);
    if (override !== undefined) return override;
  }

  // An explicit "Reviewer: Name" line under the headline beats a house-account
  // meta author (The Reviews Hub: meta "The Reviews Hub - London", sub-title
  // "Reviewer: Scott Matthewman"; BRO-4431). One reader:
  // byline-extraction.js extractReviewerLine.
  {
    const bx = require('./byline-extraction');
    const reviewer = bx.extractReviewerLine(html);
    if (reviewer && isValidAuthorName(reviewer)) return cleanAuthorName(reviewer);
    // Same shape of problem: the page's meta/rel=author is a house account, the critic is printed in
    // the body ("Reviewed on <date> by <Name>" headings; a bold-italic sign-off before the share widget).
    const printed = bx.extractReviewedByLine(html) || bx.extractSignOffBeforeShare(html);
    if (printed && isValidAuthorName(printed)) return cleanAuthorName(printed);
  }

  const metaPatterns = [
    /<meta\s+name="author"\s+content="([^"]+)"/i,
    /<meta\s+content="([^"]+)"\s+name="author"/i,
    /<meta\s+property="article:author"\s+content="([^"]+)"/i,
    /<meta\s+content="([^"]+)"\s+property="article:author"/i,
    /<meta\s+property="mrf:authors"\s+content="([^"]+)"/i,
    /<meta\s+name="parsely-author"\s+content="([^"]+)"/i,
    /<meta\s+content="([^"]+)"\s+name="parsely-author"/i,
  ];
  for (const pattern of metaPatterns) {
    const match = html.match(pattern);
    if (match && isValidAuthorName(match[1])) return cleanAuthorName(match[1]);
  }

  const jsonLdPatterns = [
    /"author"\s*:\s*\[\s*\{[^}]*?"name"\s*:\s*"([^"]+)"/i,
    /"author"\s*:\s*\{\s*"@type"\s*:\s*"Person"[^}]*"name"\s*:\s*"([^"]+)"/i,
    /"author"\s*:\s*\{[^}]*?"name"\s*:\s*"([^"]+)"/i,
    /"author"\s*:\s*"([A-Z][a-z]+ [A-Z][a-z]+[^"]*)"/,
    /"author"\s*:\s*\[\s*"([A-Z][a-z]+ [A-Z][a-z]+[^"]*)"\s*\]/,
  ];
  for (const pattern of jsonLdPatterns) {
    const match = html.match(pattern);
    if (match && isValidAuthorName(match[1])) return cleanAuthorName(match[1]);
  }

  // Name tokens allow accents, apostrophes and hyphens (José Solís, Sean O'Connor,
  // Mary-Louise Parker); the old [A-Z][a-z]+ tokens dropped those bylines (BRO-733).
  const bylinePatterns = [
    /class="[^"]*byline[^"]*"[^>]*>(?:<[^>]+>)*\s*(?:By\s+)?([A-Z](?:[a-zÀ-ÿ]+|['’][A-Za-zÀ-ÿ]{2,})(?:['’\-][A-Za-zÀ-ÿ]{2,})* (?:[A-Z]\. )?[A-Z](?:[a-zÀ-ÿ]+|['’][A-Za-zÀ-ÿ]{2,})(?:['’\-][A-Za-zÀ-ÿ]{2,})*(?:\s+[A-Z](?:[a-zÀ-ÿ]+|['’][A-Za-zÀ-ÿ]{2,})(?:['’\-][A-Za-zÀ-ÿ]{2,})*)?)/i,
    /class="article-byline"[^>]*>\s*(?:By\s+)?([A-Z](?:[a-zÀ-ÿ]+|['’][A-Za-zÀ-ÿ]{2,})(?:['’\-][A-Za-zÀ-ÿ]{2,})* (?:[A-Z]\. )?[A-Z](?:[a-zÀ-ÿ]+|['’][A-Za-zÀ-ÿ]{2,})(?:['’\-][A-Za-zÀ-ÿ]{2,})*(?:\s+[A-Z](?:[a-zÀ-ÿ]+|['’][A-Za-zÀ-ÿ]{2,})(?:['’\-][A-Za-zÀ-ÿ]{2,})*)?)/i,
    /itemprop="author"[^>]*>(?:<[^>]+>)*\s*([A-Z](?:[a-zÀ-ÿ]+|['’][A-Za-zÀ-ÿ]{2,})(?:['’\-][A-Za-zÀ-ÿ]{2,})* (?:[A-Z]\. )?[A-Z](?:[a-zÀ-ÿ]+|['’][A-Za-zÀ-ÿ]{2,})(?:['’\-][A-Za-zÀ-ÿ]{2,})*(?:\s+[A-Z](?:[a-zÀ-ÿ]+|['’][A-Za-zÀ-ÿ]{2,})(?:['’\-][A-Za-zÀ-ÿ]{2,})*)?)/i,
    /rel="author"[^>]*>([A-Z](?:[a-zÀ-ÿ]+|['’][A-Za-zÀ-ÿ]{2,})(?:['’\-][A-Za-zÀ-ÿ]{2,})* (?:[A-Z]\. )?[A-Z](?:[a-zÀ-ÿ]+|['’][A-Za-zÀ-ÿ]{2,})(?:['’\-][A-Za-zÀ-ÿ]{2,})*(?:\s+[A-Z](?:[a-zÀ-ÿ]+|['’][A-Za-zÀ-ÿ]{2,})(?:['’\-][A-Za-zÀ-ÿ]{2,})*)?)/i,
    // class="author" or class="foo author" — matches Theatrely, other CMS sites
    // Does NOT match class="author-area" or class="authors-box" (hyphen/plural after "author")
    // "Written by <a>Name</a>" (Squarespace) used to capture "Written by" itself (BRO-7745).
    /class="(?:[^"]*\s)?author"[^>]*>(?:\s*<[^>]+>)*\s*(?:(?:Written\s+)?By\s+(?:<[^>]+>\s*)*)?(?!Written\s+by\b)([A-Z](?:[a-zÀ-ÿ]+|['’][A-Za-zÀ-ÿ]{2,})(?:['’\-][A-Za-zÀ-ÿ]{2,})* (?:[A-Z]\. )?[A-Z](?:[a-zÀ-ÿ]+|['’][A-Za-zÀ-ÿ]{2,})(?:['’\-][A-Za-zÀ-ÿ]{2,})*(?:\s+[A-Z](?:[a-zÀ-ÿ]+|['’][A-Za-zÀ-ÿ]{2,})(?:['’\-][A-Za-zÀ-ÿ]{2,})*)?)/i,
    // class="author-name" — matches WhatsOnStage, DCTheatreScene
    /class="[^"]*author-name[^"]*"[^>]*>(?:\s*<[^>]+>)*\s*([A-Z](?:[a-zÀ-ÿ]+|['’][A-Za-zÀ-ÿ]{2,})(?:['’\-][A-Za-zÀ-ÿ]{2,})* (?:[A-Z]\. )?[A-Z](?:[a-zÀ-ÿ]+|['’][A-Za-zÀ-ÿ]{2,})(?:['’\-][A-Za-zÀ-ÿ]{2,})*(?:\s+[A-Z](?:[a-zÀ-ÿ]+|['’][A-Za-zÀ-ÿ]{2,})(?:['’\-][A-Za-zÀ-ÿ]{2,})*)?)/i,
    // WordPress author vcard microformat
    /class="author vcard"[^>]*>(?:\s*<[^>]+>)*\s*([A-Z](?:[a-zÀ-ÿ]+|['’][A-Za-zÀ-ÿ]{2,})(?:['’\-][A-Za-zÀ-ÿ]{2,})* (?:[A-Z]\. )?[A-Z](?:[a-zÀ-ÿ]+|['’][A-Za-zÀ-ÿ]{2,})(?:['’\-][A-Za-zÀ-ÿ]{2,})*(?:\s+[A-Z](?:[a-zÀ-ÿ]+|['’][A-Za-zÀ-ÿ]{2,})(?:['’\-][A-Za-zÀ-ÿ]{2,})*)?)/i,
    // Talkin' Broadway: "<p>Theatre Review by <a href="mailto:...">Name</a> - Date</p>"
    // The anchor typically wraps a mailto: link; tolerate bio links and the
    // no-anchor variant. Name charset allows hyphens (Mary-Louise), ASCII and
    // curly apostrophes (Sean O'Connor / Sean O’Connor), and accented letters
    // (Zoë Anderson). Case-sensitive on "Theatre Review by" to reject mid-body
    // sentences containing "theatre review by". See memory/feedback_tb_mailto_byline.md.
    // Token separator is [ \t]+ (not \s+) so a blank-line-separated dateline
    // that follows the byline on some pages ("Thomas Burke \n\n NEW YORK -
    // March 10, 2000") can't be swallowed into the name capture — BRO-171.
    /Theatre Review by[ \t]+(?:<a\b[^>]*>\s*)?([A-Z][A-Za-zÀ-ÿ'’\-]+(?:[ \t]+[A-Z][A-Za-zÀ-ÿ'’\-]+){0,3})(?:\s*<\/a>)?/,
  ];
  for (const pattern of bylinePatterns) {
    const match = html.match(pattern);
    if (match && isValidAuthorName(match[1])) return cleanAuthorName(match[1]);
  }

  if (text) {
    const bylineResult = extractByline(text, options);
    if (bylineResult.found && isValidAuthorName(bylineResult.name)) {
      return cleanAuthorName(bylineResult.name);
    }
  }

  // Outlet-specific fallback for WSJ theater. WSJ's HTML structure and paywall
  // chrome routinely defeat our generic byline extractors, leaving criticName
  // 'Unknown' on real Charles Isherwood reviews. Since Charles Isherwood has
  // been the sole WSJ theater critic since Terry Teachout died 2022-01-13,
  // a WSJ theater review with a post-2022 publishDate is overwhelmingly likely
  // his. This is a soft fallback — the guard tags it _bylineInferred so callers
  // can audit/override.
  if (options && options.url && options.publishDate) {
    const inferred = inferWsjTheaterByline(options.url, options.publishDate);
    if (inferred) return inferred;
  }

  // Outlet-specific fallback for culturesauce.com. Its current "Date: ...
  // Author: <name>" byline is inline prose (no HTML markup the generic
  // strategies above recognize) and its older archive template has no
  // inline byline at all. Resolve via data/critic-registry.json instead of
  // a hardcoded name — self-disarming the moment a 2nd critic accumulates
  // reviews for this outlet, same as resolveTheaterManiaByline() below.
  // Anchored so a lookalike host (culturesauce.com.evil.net) can't match —
  // require end-of-string or a path/port/query/fragment separator right
  // after ".com" (adversarial review, 2026-09-15).
  if (options && options.url && /(^|\/\/|\.)culturesauce\.com(?:[/:?#]|$)/i.test(String(options.url))) {
    // Read the page's own "Date: <date> Author: <name>" line first: the
    // registry is gitignored, so a cloud ingest (no registry) left
    // Slam Frank's review as 'Unknown' on 2026-10-05.
    const inline = extractCultureSauceInlineAuthor(text);
    if (inline) return inline;
    const single = resolveSingleCriticOutletByline('culturesauce');
    if (single) return single;
  }

  return null;
}

// data/critic-registry.json is gitignored (generated by
// audit-critic-outlets.js) and may not exist on a fresh checkout — cache +
// fail-safe to an empty roster rather than letting a bare require() throw and
// take down the whole extraction call for that review. Mirrors
// loadBroadwayShows()'s shape above.
let _cachedTheaterManiaCritics = null;

function loadTheaterManiaCritics() {
  if (_cachedTheaterManiaCritics) return _cachedTheaterManiaCritics;
  try {
    // Raw map, untracked: lookups go through theaterManiaSlugLookup() so each show records its own (BRO-8543).
    _cachedTheaterManiaCritics = Object.values(registryReads.rawCritics())
      .filter((c) => c.displayName && c.displayName !== 'Unknown' && (c.knownOutlets || []).includes('theatermania'))
      .map((c) => c.displayName);
  } catch {
    _cachedTheaterManiaCritics = [];
  }
  return _cachedTheaterManiaCritics;
}
const registryReads = require('./critic-registry-reads');
registryReads.onReset(() => { _cachedTheaterManiaCritics = null; });
const theaterManiaSlugLookup = registryReads.defineLookup('theatermania-slug', (slug) => matchTheaterManiaSlug(slug, loadTheaterManiaCritics()));

/**
 * Resolve the dominant critic for outletId from data/critic-registry.json's
 * outletCounts (generated by audit-critic-outlets.js from confidently-
 * attributed reviews — not a hand-maintained list). Empirically, a raw
 * "knownOutlets.includes()" distinct-critic-count of 1 is NOT safe to use
 * alone: culturesauce.com shows Thom Geier at 166 reviews but also "Erin
 * Strecker" at 1 (a one-off guest/mis-scraped byline, not a second regular
 * critic) — found live while building this function (2026-09-15). Requiring
 * the top critic to have >=10x the next candidate's count, AND that next
 * candidate to have <=2 reviews, treats that kind of noise as not-a-second-
 * critic while still refusing to guess when a real second critic exists.
 *
 * MIN_REVIEWS_FOR_DOMINANCE also gates the single-candidate case (no other
 * critic on record at all) — a lone 1-review candidate is one observation,
 * not dominance, and offers no protection against a brand-new outlet whose
 * real second critic just hasn't accumulated enough reviews to appear in
 * this generated registry yet (adversarial review, 2026-09-15).
 * @param {string} outletId
 * @returns {string | null}
 */
const MIN_REVIEWS_FOR_DOMINANCE = 5;

function resolveSingleCriticOutletByline(outletId) {
  if (!outletId) return null;
  return singleCriticBylineLookup(outletId);
}
// Tracked per outlet for the rebuild row cache (BRO-8543); computed from the raw map.
const singleCriticBylineLookup = registryReads.defineLookup('single-critic-outlet', (outletId) => {
  try {
    const matches = Object.values(registryReads.rawCritics())
      .filter((c) => c.displayName && c.displayName !== 'Unknown' && (c.outletCounts || {})[outletId] > 0)
      .map((c) => ({ name: c.displayName, count: c.outletCounts[outletId] }))
      .sort((a, b) => b.count - a.count);
    if (matches.length === 0) return null;
    const top = matches[0];
    if (top.count < MIN_REVIEWS_FOR_DOMINANCE) return null;
    if (matches.length === 1) return top.name;
    const second = matches[1];
    if (second.count <= 2 && top.count >= 10 * second.count) return top.name;
    return null;
  } catch {
    return null;
  }
});

/**
 * TheaterMania: resolve the WP author slug referenced by the article's
 * JSON-LD (no inline display name on the page) against the outlet's known
 * critic roster. Only an unambiguous first-initial+lastname or bare-firstname
 * match is accepted; anything else returns null rather than a guess.
 * @param {string} html live-fetched article HTML
 * @returns {string | null}
 */
function resolveTheaterManiaByline(html, critics) {
  const idMatch = /"author"\s*:\s*\{\s*"@id"\s*:\s*"([^"]+)#author"\s*\}/.exec(html);
  if (!idMatch) return null;
  const authorUrl = idMatch[1].replace(/\\\//g, '/');
  const slugMatch = /\/author\/([a-z0-9-]+)\/?$/i.exec(authorUrl);
  if (!slugMatch) return null;
  // `critics`: roster override (tests); defaults to data/critic-registry.json.
  const slug = slugMatch[1].toLowerCase();
  return Array.isArray(critics) ? matchTheaterManiaSlug(slug, critics) : theaterManiaSlugLookup(slug);
}

/**
 * Pure matcher: WP author slug + known-critic roster -> unambiguous name, or
 * null. Split out from resolveTheaterManiaByline so it's testable without the
 * gitignored data/critic-registry.json on disk.
 * @param {string} slug lowercased WP username slug, e.g. "phempstead"
 * @param {string[]} critics candidate display names, e.g. ["Pete Hempstead"]
 * @returns {string | null}
 */
function matchTheaterManiaSlug(slug, critics) {
  const matches = (critics || []).filter((name) => {
    const parts = name.trim().split(/\s+/);
    if (parts.length < 2) return false;
    const first = parts[0].toLowerCase().replace(/[^a-z0-9]/g, '');
    const last = parts[parts.length - 1].toLowerCase().replace(/[^a-z0-9]/g, '');
    return slug === first[0] + last || slug === first;
  });
  const unique = [...new Set(matches)];
  return unique.length === 1 ? unique[0] : null;
}

/**
 * Infer WSJ theater byline when extractors fail.
 * Returns null unless URL is unambiguously a WSJ theater review and publishDate
 * is within the Charles-Isherwood-only era (2022-04 onward, after Teachout's
 * last published reviews cleared).
 */
function inferWsjTheaterByline(url, publishDate) {
  if (!url || !publishDate) return null;
  const u = String(url).toLowerCase();
  if (!u.includes('wsj.com')) return null;
  // Theater reviews live at /articles/* with -review- or -theater- in slug
  const looksTheater = /-review-/.test(u) || u.includes('/theater/') || u.includes('-broadway-') || u.includes('-musical-') || u.includes('-play-');
  if (!looksTheater) return null;
  // Use article date — Isherwood replaced Teachout effective ~2022-04
  const iso = (() => {
    const s = String(publishDate);
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    const t = Date.parse(s);
    return isNaN(t) ? null : new Date(t).toISOString().slice(0, 10);
  })();
  if (!iso || iso < '2022-04-01') return null;
  return 'Charles Isherwood';
}

/**
 * Extract a high-confidence author name from HTML.
 *
 * High-confidence = the article itself declares the author via structured data
 * that CMSs emit per-article (not per-site). The site-masthead meta name="author"
 * is EXCLUDED because it's commonly the outlet's editor-in-chief, not the piece's
 * byline (failure mode observed 2026-04-19: NYTG masthead name "Gillian Russo"
 * kept overriding the real review author "Allison Considine").
 *
 * Sources checked (in priority order):
 *   1. <meta property="article:author"> — OG/FB-standard per-article field
 *   2. JSON-LD  "author":{"@type":"Person","name":...}  — schema.org per-article
 *
 * Returns { name, source } on match, null otherwise.
 */
function extractHighConfidenceAuthor(html) {
  if (!html) return null;

  const articleAuthorPatterns = [
    /<meta\s+property="article:author"\s+content="([^"]+)"/i,
    /<meta\s+content="([^"]+)"\s+property="article:author"/i,
  ];
  for (const pattern of articleAuthorPatterns) {
    const m = html.match(pattern);
    if (m && isValidAuthorName(m[1])) {
      return { name: cleanAuthorName(m[1]), source: 'article:author' };
    }
  }

  // JSON-LD @type=Person anchored tightly — requires the Person type to appear
  // before the name inside the author object. Looser jsonLdPatterns in
  // extractAuthorFromHtml include a catch-all that matches editor@graph nodes
  // and sidebar widgets; those aren't safe overrides.
  const personJsonLd = html.match(/"author"\s*:\s*\{\s*"@type"\s*:\s*"Person"[^}]*"name"\s*:\s*"([^"]+)"/i);
  if (personJsonLd && isValidAuthorName(personJsonLd[1])) {
    return { name: cleanAuthorName(personJsonLd[1]), source: 'jsonld-person' };
  }
  // Also allow name-before-@type shape (order-agnostic) by bounding to short objects
  const personJsonLd2 = html.match(/"author"\s*:\s*\{\s*"name"\s*:\s*"([^"]+)"[^}]*"@type"\s*:\s*"Person"/i);
  if (personJsonLd2 && isValidAuthorName(personJsonLd2[1])) {
    return { name: cleanAuthorName(personJsonLd2[1]), source: 'jsonld-person' };
  }

  return null;
}

/**
 * Post-fetch URL→content sanity check (Schmigadoon 2026 Bug #2).
 *
 * Before persisting fullText fetched from a URL we believe is a review of SHOW_X,
 * verify the content actually mentions SHOW_X enough to trust it. This catches
 * the class of failure where BrightData/ScrapingBee returns a completely
 * different article (e.g., Everybody's Talking About Jamie content served on
 * a Schmigadoon URL due to CDN misrouting, stale cache, or wrong-slug redirect).
 *
 * Two independent checks, BOTH must pass:
 *   1. Body mention count: the show title (or significant show-ID word) appears
 *      at least N times, where N scales with text length.
 *   2. HTML <title> match (when html provided): the <title> contains a
 *      significant title word or ID word — a completely unrelated title is a
 *      strong signal we fetched the wrong page.
 *
 * Returns { valid, reason, mentionCount, threshold, htmlTitle, htmlTitleMatch }.
 *
 * @param {string} text - The fetched fullText (post-cleaning)
 * @param {string} [html] - Raw HTML (for <title> check, optional)
 * @param {string} showTitle - Human-readable show title (e.g., "Schmigadoon")
 * @param {string} [showId] - Show ID slug (e.g., "schmigadoon-2026")
 * @param {Object} [opts]
 * @param {number} [opts.minMentionsLong=3] - Threshold for text ≥1500 chars
 * @param {number} [opts.minMentionsShort=1] - Threshold for text <1500 chars
 * @returns {{ valid: boolean, reason?: string, mentionCount: number, threshold: number, htmlTitle: string|null, htmlTitleMatch: boolean|null }}
 */
// Bump when validateContentMentionsShow changes what it rejects. A
// url_content_mismatch recorded under an older version gets one fresh fetch
// (failed-fetch-policy.js shouldReopenStaleContentMismatch): the rule was
// loosened repeatedly (diacritics, titleMatch, punctuation) but abandoned
// ledger entries were never re-examined (BRO-4185 H).
// 3 (BRO-7060): collect-review-texts.js now decides through
// url-content-mismatch.js, which waives dedicated review headlines. Reopens
// are capped at REFUSAL_REOPEN_PER_RUN (20) per collector run.
const URL_CONTENT_CHECK_VERSION = 3;

// Bump when assessTextQuality stops refusing long pages it used to refuse. A garbage_content refusal recorded under an
// older version gets one fresh fetch (failed-fetch-policy.js shouldReopenStaleGarbageRefusal).
// 2 (BRO-9452, BRO-10544): one "now playing at the X Theatre" line, or a column's closing listings, is one boundary.
// 3 (BRO-10544): British Theatre's redesigned pages are read without the cards for other reviews below the article.
const TEXT_GARBAGE_RULES_VERSION = 3;

function validateContentMentionsShow(text, html, showTitle, showId, opts = {}) {
  const minLong = opts.minMentionsLong != null ? opts.minMentionsLong : 3;
  const minShort = opts.minMentionsShort != null ? opts.minMentionsShort : 1;

  if (!text || typeof text !== 'string') {
    return {
      valid: false,
      reason: 'empty text',
      mentionCount: 0,
      threshold: minShort,
      htmlTitle: null,
      htmlTitleMatch: null,
    };
  }

  // Normalize curly quotes/dashes to straight ASCII before matching. shows.json
  // uses straight apostrophes ("Joe Turner's") while many outlets render curly
  // ones ("Joe Turner's") — without normalization the multi-word title token
  // never matches and short paywalled excerpts get rejected as
  // url_content_mismatch (NY Sun Joe Turner 2026-04-26 incident).
  // Includes U+02BC (modifier-letter apostrophe), U+FF07 (full-width
  // apostrophe), and U+00A0 (NBSP) — collapse NBSP to regular space so
  // "Joe Turner's" with NBSP between words still matches.
  // ALSO fold diacritics (NFD + strip combining marks). showId slugs are ASCII
  // ("les-miserables-...") but outlets spell the show correctly ("Miserables" with
  // an accent), so without folding NO showId token can match the headline or body
  // of a correctly-accented review. That made the <title> backstop below reject
  // genuine reviews of accented-title shows: NY Sun / Les Miserables Arena Concert
  // (2026-07-30) had 12 body mentions and was still dropped as url_content_mismatch.
  // title-match.js:50 and review-guards.js:676 already fold this way — this
  // function was the lone holdout.
  const normalize = (s) => s
    .replace(/[‘’‚‛ʼ＇]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/ /g, ' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  const lower = normalize(text).toLowerCase();
  const threshold = text.length >= 1500 ? minLong : minShort;

  // Build the set of title tokens to count — show title, title-without-"The",
  // significant ID words. One occurrence of ANY token counts toward the total
  // (we're asking "does this page really cover SHOW_X?", not "is the exact
  // official title used 3 times"). De-duplicate tokens so "Schmigadoon" in
  // both title and ID doesn't double-weight.
  const tokens = new Set();
  // A 1-3 digit title ("44", "13") contributes NO bare-digit token (dates, prices,
  // ages); it is counted only where printed as a title (countNumericTitleMentions,
  // BRO-8100). 1-2 digit titles used to yield zero tokens, so every review failed.
  const numericTitle = isNumericTitle(showTitle);
  if (showTitle && showTitle.length > 2 && !numericTitle) {
    const t = normalize(showTitle).toLowerCase();
    tokens.add(t);
    // Strip trailing/sentence punctuation so long titles match body + headline
    // text that omits it — "Are You Now or Have You Ever Been?" is written
    // "...Are You Now or Have You Ever Been, a Red Scare..." in headlines and
    // "...Are You Now or Have You Ever Been" in prose. Without this the "?"-laden
    // token never matches and legit reviews are rejected as url_content_mismatch
    // (2026-06-15).
    const tStripped = t.replace(/[?!.,;:'"]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (tStripped && tStripped !== t && tStripped.length > 2) tokens.add(tStripped);
    const noThe = t.replace(/^the\s+/, '');
    if (noThe.length > 2) tokens.add(noThe);
    // For possessive titles add the prefix before "'s" as a token — body text
    // typically uses the short form. Two patterns:
    // - Multi-word possessive ("Joe Turner's Come and Gone" → "Joe Turner")
    // - Single-word possessive ("Hell's Kitchen" → "Hell", "Marvin's Room"
    //   → "Marvin"). 47 shows in the catalog are single-word possessive; the
    //   original `/\s/` check filtered all of them out — caught in QA review
    //   2026-04-27. Joe Turner 2026-04-26 incident is the multi-word case.
    // Match either "'s " (with space) for mid-title or "'s" before EOL for
    // titles ending in possessive ("Hell's"). Threshold of 2 chars catches
    // "It's"/"Amy's"/"Who's" prefixes.
    const apostropheMatch = /^([^']{2,})'s(\s|$)/.exec(t);
    if (apostropheMatch) {
      const prefix = apostropheMatch[1].trim();
      if (prefix.length >= 2) tokens.add(prefix);
    }
  }
  if (showId) {
    const idBase = showId.replace(/-\d{4}$/, '');
    for (const w of idBase.split('-')) {
      // Task #947: skip generic idWords (see GENERIC_ID_WORDS above) — a
      // word like 'women'/'broadway' would otherwise count toward
      // mentionCount purely on generic-English-usage rate, not any actual
      // reference to the show.
      if (w.length > 4 && !['the', 'and', 'for', 'with', 'from'].includes(w) && !GENERIC_ID_WORDS.has(w.toLowerCase())) {
        tokens.add(w.toLowerCase());
        // Also add singular form of plural ID words (>5 chars to avoid noise):
        // "turners" → "turner" matches the natural body usage. Joe Turner.
        if (w.length > 5 && w.endsWith('s')) tokens.add(w.slice(0, -1).toLowerCase());
      }
    }
  }

  // Literal count (pre-2026-09-24 behavior, kept so no page ever counts FEWER
  // mentions than before).
  let literalCount = 0;
  for (const token of tokens) {
    if (!token) continue;
    // Count non-overlapping occurrences, word-boundary when single word.
    const isSingleWord = !/\s/.test(token);
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = isSingleWord
      ? new RegExp(`\\b${escaped}\\b`, 'gi')
      : new RegExp(escaped, 'gi');
    const matches = lower.match(re);
    if (matches) literalCount += matches.length;
  }

  // Punctuation-insensitive count (scripts/lib/show-title-variants.js). shows.json
  // "Dog Man - The Musical" vs prose "Dog Man: The Musical"/"Dog Man", and "Oh,
  // Mary!" vs "Oh Mary!", never matched the literal tokens above, so real reviews
  // counted 0 mentions and were nulled as url_content_mismatch (2026-09-24).
  // The same token set is re-counted in the normalized space; the pre-subtitle
  // short title ("dog man") adds ONLY occurrences not already covered by another
  // token's match, so one "Les Misérables" in a roundup is not double-counted as
  // prefix + ID word (keeps the roundup single-mention rejection intact).
  const normMentionText = normalizeForMention(text);
  const baseVariants = new Set(
    (showTitle && showTitle.length > 2 && !numericTitle) ? buildShowTitleVariants(showTitle, { includePrefix: false }) : [],
  );
  for (const tok of tokens) {
    const nt = normalizeForMention(tok);
    if (nt) baseVariants.add(nt);
  }
  const prefixVariants = ((showTitle && showTitle.length > 2 && !numericTitle) ? buildShowTitleVariants(showTitle) : [])
    .filter((v) => !baseVariants.has(v));
  const titleVariants = [...baseVariants, ...prefixVariants];
  let normalizedCount = 0;
  const coveredSpans = [];
  for (const v of baseVariants) {
    const spans = findVariantSpans(normMentionText, v);
    normalizedCount += spans.length;
    coveredSpans.push(...spans);
  }
  for (const v of prefixVariants) {
    for (const [a, b] of findVariantSpans(normMentionText, v)) {
      if (coveredSpans.some(([c, d]) => a < d && c < b)) continue;
      normalizedCount++;
      coveredSpans.push([a, b]);
    }
  }
  const mentionCount = Math.max(literalCount, normalizedCount, numericTitle ? countNumericTitleMentions(text, showTitle) : 0);

  // HTML <title> check (optional — only when html is provided)
  let htmlTitle = null;
  let htmlTitleMatch = null;
  if (html && typeof html === 'string') {
    const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (m) {
      // Decode entities: THR's "&#039;The Motherf—ker With the Hat&#039; Theater
      // Review" never led with the title until the quote entity was decoded (BRO-5222).
      const { decodeHtmlEntities } = require('./text-cleaning');
      htmlTitle = decodeHtmlEntities(m[1]).replace(/\s+/g, ' ').trim();
      // An empty/blank <title> carries NO signal — leave htmlTitleMatch=null
      // (unknown), never false. Wix/SPA pages (e.g. allthatdazzles.co.uk) ship an
      // empty raw <title> that JS fills after load. Setting htmlTitleMatch=false
      // here tripped the mismatch backstop below and false-rejected legitimate
      // reviews whose body amply mentions the show — Glengarry Glen Ross / All
      // That Dazzles: 17 body mentions, empty <title>, marked permanently-failed
      // (2026-06-19). A genuine different-show <title> is non-empty, so this does
      // not weaken real url_content_mismatch protection.
      if (htmlTitle) {
        const titleLower = normalize(htmlTitle).toLowerCase();
        htmlTitleMatch = false;
        if (numericTitle && countNumericTitleMentions(htmlTitle, showTitle) > 0) htmlTitleMatch = true;
        for (const token of tokens) {
          if (token && titleLower.includes(token)) {
            htmlTitleMatch = true;
            break;
          }
        }
        // Same punctuation-insensitive variants the body count uses ("Dog Man: The
        // Musical review" <title> vs shows.json "Dog Man - The Musical").
        if (!htmlTitleMatch) {
          const normHtml = normalizeForMention(htmlTitle);
          if (titleVariants.some((v) => countVariant(normHtml, v) > 0)) htmlTitleMatch = true;
        }
      }
    }
  }

  // Long, distinctive titles (>=4 words) are rarely repeated verbatim in prose —
  // critics write the full title once (often only in the headline), then switch to
  // "the play"/"the production". The generic >=3-mention threshold therefore
  // false-rejects them (Are You Now Or Have You Ever Been: TheaterMania/CultureSauce/
  // Theater Pizzazz reviews all dropped as url_content_mismatch, 2026-06-15).
  const strippedTitle = normalize(showTitle || '').toLowerCase().replace(/[?!.,;:'"]+/g, ' ').replace(/\s+/g, ' ').trim();
  const titleWordCount = strippedTitle ? strippedTitle.split(' ').length : 0;
  const isLongTitle = titleWordCount >= 4 && strippedTitle.length >= 12;
  const normHtmlTitle = htmlTitle ? normalize(htmlTitle).toLowerCase() : '';

  // GUARDED <title> signal: a DEDICATED review's headline LEADS with the show title
  // (after an optional "Review:"/quote prefix). Requiring a LEADING match — not the
  // title appearing anywhere in the <title> — excludes roundup/"shows to see" pages
  // that list the show mid-headline (the false-accept Codex flagged in ship-check
  // 2026-06-15). A leading match means the <title> is unambiguously about THIS show,
  // so this early-return cannot bypass the htmlTitleMatch===false backstop below —
  // that condition is false here by construction. This is what recovers long-titled
  // reviews whose body never repeats the title (Theater Pizzazz: 0 body mentions).
  const headlineLead = normHtmlTitle.replace(/^["'\s]*(?:review\s*[:\-]?\s*)?["'\s]*/i, '').trim();
  // Reject even leading matches when the headline carries roundup/multi-show markers
  // ("...and more", "shows to see", "5 shows", "this week") — handles the "leads with
  // show A then lists B, C" comparison-piece case Codex raised in re-review.
  const ROUNDUP_HEADLINE_MARKERS = /\b(roundup|shows? to see|things to do|what to see|best (?:plays|musicals|shows|of)|this week|and more|top \d+|\d+ shows)\b/i;
  // Full title in the punctuation-insensitive space ("dog man the musical") — the
  // literal strippedTitle keeps " - " and so never matched a "Dog Man: The Musical"
  // headline or body.
  const fullMentionTitle = normalizeForMention(showTitle || '');
  const mentionLeadForLong = htmlTitle
    ? normalizeForMention(htmlTitle).replace(/^(?:review\s+)?/, '')
    : '';
  const titleLeadsWithShow = isLongTitle && !!normHtmlTitle
    && (headlineLead.startsWith(strippedTitle)
      || (!!fullMentionTitle && (mentionLeadForLong === fullMentionTitle || mentionLeadForLong.startsWith(`${fullMentionTitle} `))))
    && !ROUNDUP_HEADLINE_MARKERS.test(normHtmlTitle);
  if (titleLeadsWithShow) {
    return {
      valid: true,
      mentionCount: Math.max(mentionCount, 1),
      threshold,
      htmlTitle,
      htmlTitleMatch: true,
    };
  }

  // A long full-title phrase in the BODY lowers the mention threshold to 1. This is
  // NOT an early return — the htmlTitleMatch===false backstop below still rejects a
  // page whose <title> is about a DIFFERENT show even if it name-drops this title
  // once in passing.
  const bodyHasLongTitlePhrase = isLongTitle
    && (lower.includes(strippedTitle) || (!!fullMentionTitle && countVariant(normMentionText, fullMentionTitle) > 0));

  // When the HTML <title> matches the show, the URL is provably correct — relax
  // the body-mention threshold by 1 (but require at least 1 body mention so a
  // title-only page can't sneak through). Beaches NY Sun 2026-04-27: paywalled
  // article with `htmlTitleMatch=true` and 2 body mentions of "Beaches" was
  // being rejected against the 3-mention threshold for >1500-char text.
  //
  // SHORT / one-word titles (2026-07-04, Sting @ Young Vic): an affirmative
  // htmlTitleMatch IS the URL-correctness proof this guard exists to establish, so a
  // SINGLE body mention then suffices. Requiring 2 repeats false-rejected genuine
  // reviews of one-word titles ("Sting", "Cats") that name the show once and then use
  // "the show"/"this production" (WhatsOnStage: 3706-char review, 1 mention,
  // titleMatch=true, dropped as url_content_mismatch → unscored despite an extracted
  // 3/5 star). Excludes roundup <title>s (which list the show among others) so a
  // multi-show page cannot pass on a single mention; the htmlTitleMatch===false
  // backstop below is untouched, so a wrong-article CDN misroute still fails.
  const htmlTitleIsRoundup = !!normHtmlTitle && ROUNDUP_HEADLINE_MARKERS.test(normHtmlTitle);
  // The single-mention drop demands a STRONG "page is about THIS show" signal — not the
  // substring htmlTitleMatch (line ~2603 uses .includes()), which false-matches short/
  // common tokens: "Sting"⊂"Stingray"/"casting", "Cats"⊂"Aristocats", and even as a whole
  // word "Company" in "Manhattan Theatre Company" (ship-check P1 2026-07-04, two models).
  // Require the headline to LEAD with a show token (after an optional "Review:" prefix) —
  // the same proof titleLeadsWithShow uses for long titles. A review headline opens with
  // the show name; an unrelated article that merely contains the word does not. Reuses
  // headlineLead (computed above, "review:"-prefix stripped).
  const mentionHeadlineLead = mentionLeadForLong;
  const headlineLeadsWithShow = (!!headlineLead
    && [...tokens].some((tok) => tok && headlineLead.startsWith(tok)))
    || (!!mentionHeadlineLead && titleVariants.some((v) => v
      && (mentionHeadlineLead === v || mentionHeadlineLead.startsWith(`${v} `))));
  const titleProvesShow = htmlTitleMatch === true && !htmlTitleIsRoundup && headlineLeadsWithShow;
  // A numeric title printed AS a title in the body ("N The Musical", "musical, N",
  // quoted twice) is the same strong identity proof as a long-title phrase: critics
  // then write the bare number, which never counts (BRO-8100, TheaterMania "44").
  // Same backstop below still applies when the <title> names another subject.
  // Only the unambiguous forms ("N The Musical", "musical, N") discount: a news brief
  // that quotes “13” twice keeps the normal length-scaled threshold (review).
  const bodyHasNumericTitle = numericTitle && numericTitleHits(text, showTitle).musical >= 1;
  const effectiveThreshold = (bodyHasLongTitlePhrase || bodyHasNumericTitle)
    ? 1
    : (titleProvesShow && mentionCount >= 1)
      ? 1
      : (htmlTitleMatch === true && mentionCount >= 1)
        ? Math.max(1, threshold - 1)
        : threshold;

  if (mentionCount < effectiveThreshold) {
    return {
      valid: false,
      reason: `show mentioned ${mentionCount}× (below ${effectiveThreshold} threshold for ${text.length}-char text${htmlTitleMatch === true ? ', titleMatch=true' : ''})`,
      mentionCount,
      threshold,
      htmlTitle,
      htmlTitleMatch,
    };
  }

  // BRO-4058: htmlTitleMatch===false only proves the <title> doesn't contain
  // THIS show's title — it says nothing about whether the page is actually
  // about a DIFFERENT show. Tabloid/feature headlines ("The Essex girl whose
  // debut play charmed Margot Robbie", "Mamet With an Accent - WSJ") never
  // name the show at all, yet the backstop below was rejecting them outright
  // even with a body that names the show 5-15 times — 45 of 163
  // url_content_mismatch drops (2026-09-22 scan) were reviews like this, none
  // of them wrong-article. Only reject when the <title> headline actually
  // LEADS WITH a different catalog show's title — the same "leads with" proof
  // titleLeadsWithShow/headlineLeadsWithShow use above to establish a
  // dedicated review — which is what a genuinely wrong-article fetch (CDN
  // misroute, stale cache, wrong-slug redirect) looks like. Each catalog title
  // is compared both after the same normalize() fold used for headlineLead/
  // tokens above (loadBroadwayShows() only lowercases, so an accented title
  // like "Les Misérables" would otherwise be silently exempted) and after the
  // same trailing-punctuation strip applied to the CURRENT show's own title
  // above (tStripped) — without it "Oliver review" wouldn't be recognized as
  // leading with catalog title "Oliver!" (adversarial review, 2026-09-22).
  if (htmlTitleMatch === false) {
    const otherShowTitles = loadBroadwayShows();
    const namesOtherShow = !!headlineLead && otherShowTitles.some((rawOtherTitle) => {
      const otherTitle = normalize(rawOtherTitle).toLowerCase();
      const otherTitleStripped = otherTitle.replace(/[?!.,;:'"]+/g, ' ').replace(/\s+/g, ' ').trim();
      return [otherTitle, otherTitleStripped].some((candidate) => {
        if (candidate.length <= 4) return false;
        if (candidate === strippedTitle) return false;
        if (strippedTitle && (strippedTitle.includes(candidate) || candidate.includes(strippedTitle))) return false;
        return headlineLead.startsWith(candidate);
      });
    });
    // The long-title body-mention discount (bodyHasLongTitlePhrase, below)
    // exists to rescue reviews whose <title> PROVES the show — with
    // htmlTitleMatch===false there is no positive title proof, so a single
    // incidental body mention of the full title phrase in an otherwise
    // unrelated article must not be enough to survive a negative title
    // signal (adversarial review, 2026-09-22). Require the full, undiscounted
    // length-scaled threshold here regardless of bodyHasLongTitlePhrase.
    const insufficientBodyEvidence = mentionCount < threshold;
    if (namesOtherShow || insufficientBodyEvidence) {
      return {
        valid: false,
        reason: namesOtherShow
          ? `HTML <title> "${htmlTitle}" does not reference show "${showTitle || showId}"`
          : `show mentioned ${mentionCount}× (below undiscounted ${threshold} threshold required when HTML <title> doesn't reference the show)`,
        mentionCount,
        threshold,
        htmlTitle,
        htmlTitleMatch,
      };
    }
  }

  return {
    valid: true,
    mentionCount,
    threshold,
    htmlTitle,
    htmlTitleMatch,
  };
}

module.exports = { detectScriptResidue, isExcludedName, outletBylineOverride, withPrintedCredit, extractTheRecsByline, isSiteWideAuthorSource, isSiteWideAuthorAccount,
  PROMO_BOOKING_COPY_PATTERNS,
  PROMO_BOOKING_COPY_STRONG_PATTERNS,
  PROMO_BOOKING_COPY_WEAK_PATTERNS,
  PROMO_BOOKING_COPY_MIN_HITS,
  detectPromoBookingCopy,
  LISTING_PAGE_TEXT_PATTERNS,
  detectListingPageText,
  URL_CONTENT_CHECK_VERSION,
  TEXT_GARBAGE_RULES_VERSION,
  stripVenueListingsTrailer,
  stripVenueListingsTrailerUncached,
  stripMemoStats,
  getStripMemoEnvNames,
  isGarbageContent,
  stripLeadingJsonBlob,
  stripLeadingCookieConsentBlock,
  stripLeadingFetchDebris,
  hasReviewContent,
  assessTextQuality,
  detectGarbageFromReasoning,
  // New enhanced validation functions
  validateShowMentioned,
  validateContentMentionsShow,
  detectMultiShowContent,
  titleCaseMatch,
  urlNamesShow,
  qualityOptsFor,
  validateShowMentionedOrNamedByUrl,
  detectConcatenatedArticles,
  // Content tier classification (5-tier taxonomy)
  classifyContentTier,
  isEffectivelyWrongProductionOrShow,
  WRONG_PRODUCTION_OR_SHOW_FIELDS,
  detectTruncationSignals,
  hasBotStubTruncationSignal,
  stripExemptedChrome,
  getScrapingPriority,
  countWords,
  // Phase 1: Post-scrape validation functions
  extractByline,
  matchesCritic,
  computeContentFingerprint,
  // Phase 1D: Content-to-show verification
  verifyFullTextContent,
  // Venue aliases (for testing + reuse by other validators)
  getVenueAliasGroup,
  VENUE_ALIAS_GROUPS,
  // Export individual detectors for testing/debugging
  detectAdBlocker,
  detectPaywall,
  detectLegalPage,
  detectErrorPage,
  detectStrongErrorPageAnywhere,
  BROWSER_ERROR_PAGE_PATTERN,
  detectStrongWsjArchiveTruncationAnywhere,
  detectWsjRegistrationInterstitial,
  stripDowJonesReprintChrome,
  stripMidTextChromeBlocks,
  isDowJonesChromeTrim,
  DOW_JONES_TRIM_REASON,
  detectStrongChromeDumpAnywhere,
  detectNewsletter,
  detectUrlOnly,
  detectNavigationJunk,
  detectWrongArticle,
  detectHorrorFilmContent,
  // Author extraction from HTML
  extractAuthorFromHtml,
  extractTheaterLifeByline,
  resolveSingleCriticOutletByline,
  extractCultureSauceInlineAuthor,
  resolveTheaterManiaByline,
  matchTheaterManiaSlug,
  extractHighConfidenceAuthor,
  isValidAuthorName,
  cleanAuthorName,
  // Export constants for reference
  THEATER_KEYWORDS,
  CURRENT_BROADWAY_SHOWS,
  ARTICLE_BOUNDARY_PATTERNS,
  TRUNCATION_SIGNALS,
  // Pattern arrays — consumed by scripts/audit-regex-patterns.js FP gate
  AD_BLOCKER_PATTERNS,
  PAYWALL_PATTERNS,
  LEGAL_PAGE_PATTERNS,
  COOKIE_CONSENT_PATTERNS,
  ERROR_PAGE_PATTERNS,
  STRONG_ERROR_PAGE_PATTERNS,
  STRONG_WSJ_ARCHIVE_TRUNCATION_PATTERNS,
  WSJ_REGISTRATION_INTERSTITIAL_PATTERNS,
  STRONG_CHROME_DUMP_PATTERNS,
  PARKED_DOMAIN_PATTERNS,
  NEWSLETTER_PATTERNS,
  NAVIGATION_PATTERNS,
  WRONG_ARTICLE_PATTERNS,
  HORROR_FILM_PATTERNS,
  // Opinion language detection — used by content-verifier shouldDeferCvWrongShow
  hasOpinionLanguage,
  isNewYorkerCapsule,
};
