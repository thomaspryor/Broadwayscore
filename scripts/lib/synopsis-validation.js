/**
 * Synopsis validation — shared between auto-fix-show-data.js (generation-time
 * gate) and pre-deploy-check.js (self-healing guard).
 *
 * Why this exists: Claude and other LLMs sometimes refuse to generate a
 * synopsis for an unfamiliar show and return a refusal paragraph instead.
 * The old validator only checked length, marketing openers, and trailing
 * punctuation, so "I do not have enough information about the specific plot
 * or premise of X to provide a factual synopsis..." passed every check and
 * was written to shows.json — from where it leaked into the public show
 * page AND the SEO meta description (src/app/show/[slug]/page.tsx:126).
 *
 * Extracted per project rule §15 (Test Extraction Pattern).
 */

// First-person refusal / hedging patterns the LLM emits when it lacks facts.
// Each regex targets a distinct phrasing so we can tell which one tripped.
const REFUSAL_PATTERNS = [
  /\bI do not have\b/i,
  /\bI don't have\b/i,
  /\bI'm afraid I (don't|do not)\b/i,
  /\bI am unable to\b/i,
  /\bI'm unable to\b/i,
  /\bI cannot (write|provide|generate|create|offer)\b/i,
  /\bI can't (write|provide|generate|create|offer)\b/i,
  /\bI'm sorry,? but\b/i,
  /\bI apologi[sz]e,? but\b/i,
  /\bUnfortunately,? I (do not|don't|cannot|can't)\b/i,
  /\bwithout more (details|information|context)\b/i,
  /\bwithout access to (details|information|reliable)\b/i,
  /\bto provide a (factual|concise|informative|brief|specific|accurate) (synopsis|summary|description)\b/i,
  /\b(enough|sufficient) (information|context|details) (about|to|regarding)\b/i,
  /\bbased on the (information|context|details) (provided|given|you provided)\b/i,
  /\bas (requested|an AI)\b/i,
  /\bas a (large )?language model\b/i,
];

// Generic "production-history placeholder" — describes who wrote it / where it
// premiered / that it's transferring, with no actual plot. The canonical shape
// is "<title> is a (stage) play/musical written by <name>." These pass the
// length/refusal/marketing checks but tell a reader nothing about the show.
// 1536 sat live with one of these for weeks (fixed 2026-06-21) because the only
// gate was length. Anchored on "is a … written by" so plot text that merely
// mentions a play-within-a-play ("a play written by his late wife") is safe.
//
// IMPORTANT: the "is a play written by X" opener ALSO appears in perfectly good
// synopses ("X is a play written by Y about [plot]..."), so the opener alone is
// NOT enough — that over-flagged real synopses and made the LLM backfill reject
// its own good output (2026-06-21). A synopsis is a placeholder only when the
// opener is paired with production-history sentences (premiere/transfer dates)
// OR the whole thing is just the bare attribution (no room for a plot).
const PLACEHOLDER_OPENER_RE = /\bis (a|an) (stage play|musical|play|new play|new musical|production)\b[^.]*\bwritten by\b/i;

// Production-history sentences that mark a placeholder when no plot is present.
const PRODUCTION_HISTORY_RE = /\b(had its world premiere|world[- ]?premiered?|premiered (at|in|on)|opened (at|on|in)|scheduled to (transfer|open|begin)|will transfer|transferred (to|from)|is set to (open|transfer|premiere)|made its [^.]{0,30}(debut|premiere)|originally (ran|opened|premiered|produced))\b/i;

// A synopsis this short with the bare attribution opener AND no plot signal has
// no room for a plot. The plot-signal guard is essential: "The Guest is a play
// written by Jane Doe about a grieving son..." is a GOOD short synopsis and must
// not be flagged just for being under the length bound (ship-check, 2026-06-21).
const BARE_ATTRIBUTION_MAX = 130;

// Phrases that signal a synopsis actually describes the plot (setting, premise,
// characters, conflict). If any are present, the text is not a bare placeholder.
const PLOT_SIGNAL_RE = /\b(about|set in|set during|set on|takes place|follows?|following|centers? on|centres? on|tells the (story|tale)|story of|tale of|in which|when |after |during |explores?|chronicles?|depicts?|portrays?|examines?|recounts?|charts?|traces?|where )\b/i;

// Future-tense theatrical-transfer/premiere language that goes stale the moment a
// show actually opens ("scheduled to transfer to the West End in 2026" on a show
// that's now playing). MUST be anchored to a production context (a market, a
// theatre, or a year) WITHIN 40 chars of the verb, so ordinary plot verbs
// ("they will run away", "the show will open in Chicago") are NOT misread as
// stale (ship-check, 2026-06-21). The 40-char window is deliberately tight: a
// very verbose stale sentence (anchor >40 chars after the verb) is a tolerated
// FALSE NEGATIVE — it just leaves the synopsis as-is. Widening the window is the
// wrong trade because "theatre"/"Broadway" appearing in PLOT text within range
// would become a false positive, and stale ones strip the synopsis at deploy.
// Only stale when paired with an open/closed status.
//
// S4-T13 (2026 data audit, BRO-4204): four more pre-opening shapes that sat
// live on OPENED shows because none of them uses a "scheduled to"-style verb
// — Wikipedia's lede "<Title> is an upcoming 2026 musical with music and
// lyrics by…", marketing's "is coming to Broadway / the West End", and the
// dated "will open on 12 March 2026" / "opens on March 12, 2026". Each is
// scoped as narrowly as the original: "is an upcoming" allows at most two
// qualifier words before a work-noun ("is an upcoming Broadway musical"), so
// "she is an upcoming actress in a play" cannot trip it; "is coming to" needs
// a MARKET right after it ("a rich relative who is coming to visit" never
// matches); "opens on <month>" additionally needs a 20xx year or a
// theatre/market within 40 chars, because plot text does say "the action
// opens on June 6, 1944". A verbose stale sentence outside these shapes is,
// as before, a tolerated false negative.
const MONTH_RE_SRC = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const STALE_FUTURE_RE = new RegExp([
  // Original (2026-06-21): schedule verb + market/theatre/year within 40 chars.
  '\\b(?:scheduled to|set to|is set to|will|due to|expected to|slated to)\\s+(?:transfer|open|begin previews|begin its run|premiere|return|run|play)\\b[^.]{0,40}\\b(?:west end|broadway|off-?broadway|theatre|theater|in \\d{4})\\b',
  // "<Title> is an upcoming 2026 musical…" — Wikipedia's pre-opening lede.
  '\\bis an upcoming (?:[\\w\'’-]+ ){0,2}(?:musical|play|stage play|production|revival|comedy|drama|opera|adaptation)\\b',
  // "is coming to Broadway / the West End" — a market, never a verb phrase.
  '\\bis coming to (?:the )?(?:broadway|west end|off-?broadway|off-?west end)\\b',
  // "will open on 12 March 2026" / "will open in March 2026" / "will open in 2026".
  '\\bwill open (?:on|in) (?:\\d{1,2}(?:st|nd|rd|th)? )?(?:' + MONTH_RE_SRC + '|\\d{4})\\b',
  // "opens on March 12, 2026" / "opens on 5 March at the Adelphi Theatre".
  '\\bopens on (?:\\d{1,2}(?:st|nd|rd|th)? )?' + MONTH_RE_SRC + '\\b[^.]{0,40}\\b(?:20\\d{2}|west end|broadway|off-?broadway|theatre|theater)\\b',
].join('|'), 'i');

// "is coming to the Adelphi Theatre" — the venue form of "is coming to".
// Case-SENSITIVE on purpose (so it cannot live inside the /i regex above): the
// house name must be Capitalised Words ending in Theatre/Theater/Playhouse,
// which is what keeps "a critic is coming to the theatre to review the show"
// (plot, lowercase) from ever matching.
const STALE_COMING_TO_VENUE_RE = /\bis coming to (?:the )?(?:[A-Z][\w'’.&-]*\s){1,5}(?:Theatre|Theater|Playhouse)\b/;

// Page chrome a scraper grabbed instead of the blurb. Five West End/Off-Broadway
// shows carried "We use cookies to personalise your experience..." as their
// synopsis (found 2026-10-07, BRO-4853) because nothing here rejected it.
const SCRAPED_PAGE_CHROME_RE = /\b(we use cookies|this (web)?site uses cookies|accept (all )?cookies|cookie (policy|settings|preferences|consent)|enable javascript|javascript is (disabled|required))\b/i;

// Wikipedia scraps that are not prose: a leading "=" (heading/list remnant), infobox
// "key = value" lines, and disambiguation pages ("Peter Pan commonly refers to:").
// Sweep of 2,082 synopses on 2026-10-07 (BRO-4853) found each of these live on prod.
const WIKI_ARTIFACT_RE = /^\s*=|\b(?:characters|genre|setting|composer|language|executive_producer|premiere|place premiered) = |\b(?:most commonly|commonly|usually|may|can) refers? to\b/i;

// Wikitext debris anywhere in the text (BRO-5063): image-caption parameters
// ("thumb alt=middle aged white woman", "250px"), definition-list markers
// left mid-text (" ;Act I", " :Time:") and an act heading glued to the next
// sentence ("Act I Belle Poitrine writes ..."), or a "Place:"/"Time:" setting
// label opening a sentence. Prose says "Act I ends" or "In Act II, ...",
// which never matches.
const WIKITEXT_DEBRIS_RE = /\bthumb(?:nail)?\s+(?:alt=|upright|left|right|centre|center|\d+px)|\balt=|\b\d+px\b|(?:^|\s)[;:](?=[A-Za-z0-9'"(])|(?:^|[.!?]\s+)(?:Act (?:I{1,3}|IV|V|One|Two|Three|[1-5])\s+(?=[A-Z])|(?:Time|Place|Setting):\s)/;

// Copy that sells to the reader instead of telling the story: "Don't miss",
// "Join us", "invites you", "You'll find your heart growing" (BRO-5063: 18 live
// rows, 11 of them "Don’t miss" with a curly apostrophe the opener check below
// never matched). Shared with the TodayTix cleaner's nonStoryReason. Test
// it with isAudiencePitch: a song cue ("You'll Be Back") is plot. "Head to the Old Vic to experience ..."
// opened a live synopsis that passed (BRO-5031, The Real Thing 2024).
const AUDIENCE_PITCH_RE = /\b(?:join us|invites? you|you'll (?:find|love|be|see)|treat yourself)\b|^welcome to the\b|(?:^|[.!?]\s+)(?:Don't miss|Get (?:ready|set|your)|Get [^.!?]{1,60}?\btickets|Book (?:now|your|tickets|today)|Head (?:down |over |along )?to the)\b/i;

// A quoted Title-Case span is a song or show title ("You'll Be Back"), not
// copy addressed to the reader; a quoted tagline ("Join us for the party!")
// is not Title Case and stays in.
const QUOTED_TITLE_RE = /"((?:[^"\s]+\s?){1,8})"/g;
function isTitleCase(span) {
  return span.split(/\s+/).filter(w => /^[a-z]/i.test(w) && w.length > 3).every(w => /^[A-Z]/.test(w));
}

// A bulleted list ("include : • Characters include ... • Physical abuse ..."),
// a content-warning block, not story (BRO-5063). "Label•less" (no space) is a title.
const BULLET_LIST_RE = /(?:^|\s)•\s/;

// Fragments (BRO-10025): 156 live rows opened mid-sentence or stopped at an
// abbreviation. The old sentence splitters broke at every full stop and skipped
// pieces under 10 characters, so "Disaster! takes place in 1979" became "takes
// place in 1979" and "by T. S. Eliot" ended the text at "by T. S.".
const LOWERCASE_OPENER_RE = /^[^\p{L}\p{N}]*\p{Ll}/u;
const DANGLING_OPENER_RE = /^(?:Plus|And|Also|But|Or)\b/;
// A lone initial or a courtesy title cannot end a synopsis. "D.C." has no space
// before its C; "World War I." and "Act V." are numerals, not initials;
// "detective L." is a character's whole name (Death Note).
const ABBREV_CUT_RE = /(?:\b(?:Mr|Mrs|Ms|Dr|St|Prof|Capt|Gen|Lt|Col|Maj|Sgt|Cpl|Rev|Gov|Sen|Mt|vs)|(?<!\bdetective)\s(?![IVX]\.)[A-Z])\.$/;
// "... the [...]", "read more", or an ellipsis straight after a joining word.
const TEASER_CUT_RE = /(?:\[\s*(?:\.\.\.|\u2026)\s*\]|(?:[.!?\u2026]['\"\u2019\u201D)\]]?\s+)read more\W*(?:&raquo;)?|\b(?:a|an|the|and|or|of|by|to|in|with|for|into|from)\s*(?:\.\.\.|\u2026))$/i;
// Event-calendar boilerplate ("When: December 3 ... Listed admission: $35").
const LISTING_BOILERPLATE_RE = /\bListed admission:|\bCheck current availability\b/i;

/** True when the text stops at an abbreviation, unless that is the show's own title ("Dana H."). */
function cutAtAbbreviation(text, title) {
  if (!ABBREV_CUT_RE.test(text)) return false;
  const name = String(title || '').trim();
  return !(name.endsWith('.') && text.endsWith(name));
}

const foldTitle = s => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * Why a synopsis reads as a fragment, or null. A show's own title may start
 * lowercase ("yo ho.", "how to roll a blunt"), start with "And" ("And Then
 * There Were None") or end in an initial ("Dana H."), so pass it when known.
 * @param {string} text
 * @param {string} [title]
 * @returns {'fragment-opener'|'cut-at-abbreviation'|'teaser-cut'|'listing-boilerplate'|null}
 */
function synopsisFragmentReason(text, title) {
  const t = String(text || '').trim();
  if (!t) return null;
  const name = foldTitle(title);
  if ((LOWERCASE_OPENER_RE.test(t) || DANGLING_OPENER_RE.test(t))
    && !(name && `${foldTitle(t)} `.startsWith(`${name} `))) return 'fragment-opener';
  if (cutAtAbbreviation(t, title)) return 'cut-at-abbreviation';
  if (TEASER_CUT_RE.test(t)) return 'teaser-cut';
  if (LISTING_BOILERPLATE_RE.test(t)) return 'listing-boilerplate';
  return null;
}

/** Pitch copy, after folding curly quotes and dropping quoted titles. */
function isAudiencePitch(text) {
  const plain = String(text || '').replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');
  return AUDIENCE_PITCH_RE.test(plain.replace(QUOTED_TITLE_RE, (m, span) => (isTitleCase(span) ? '""' : m)));
}

const LIVE_STATUSES = new Set(['open', 'now-playing', 'closed']);

/**
 * Returns the first matching refusal pattern, or null.
 * @param {string} text
 * @returns {RegExp | null}
 */
function detectRefusalPattern(text) {
  if (!text || typeof text !== 'string') return null;
  for (const pattern of REFUSAL_PATTERNS) {
    if (pattern.test(text)) return pattern;
  }
  return null;
}

/**
 * True if the text is a generic production-history placeholder rather than a
 * plot synopsis.
 * @param {string} text
 * @returns {boolean}
 */
function isPlaceholderSynopsis(text) {
  if (!text || typeof text !== 'string') return false;
  if (!PLACEHOLDER_OPENER_RE.test(text)) return false;
  // Opener + production history (premiere/transfer) → placeholder.
  if (PRODUCTION_HISTORY_RE.test(text)) return true;
  // Opener + short + NO plot signal → bare attribution placeholder. The plot
  // signal guard prevents nulling good short synopses like "X is a play written
  // by Y about [premise]".
  if (text.trim().length < BARE_ATTRIBUTION_MAX && !PLOT_SIGNAL_RE.test(text)) return true;
  return false;
}

/**
 * True if a show's synopsis uses future-tense transfer/open language while the
 * show is already open or closed (stale pre-opening copy).
 * @param {{ synopsis?: string, status?: string }} show
 * @returns {boolean}
 */
function isStaleSynopsis(show) {
  const text = show && show.synopsis;
  if (!text || typeof text !== 'string') return false;
  const status = (show.status || '').toLowerCase();
  if (!LIVE_STATUSES.has(status)) return false;
  return STALE_FUTURE_RE.test(text) || STALE_COMING_TO_VENUE_RE.test(text);
}

/**
 * Author named by the synopsis's lead ("a play by Warren Leight", "a musical
 * by X and Y") that none of the row's stored credits carry. Home Front 1985
 * (James Duff) was saved with Warren Leight's 2023 Home Front (BRO-5080): a
 * same-titled work's article passed the wrong-show verifier. Only fires when
 * the row has writer credits to compare and the text names someone; matched
 * on surname, against every stored credit (adapters and composers included).
 * A write-time gate for NEW candidates (auto-fix-show-data.js, enrich-wikipedia-
 * synopsis.js), not a badness test for stored rows: when the stored credit is
 * the wrong side (Sweetmeats 2026 credits Kaufman and Hart), re-writing the
 * synopsis would not help.
 * @returns {string|null} the unmatched name, or null
 */
// "a play by [American playwright] Warren Leight": the descriptor is skipped,
// a name is capitalised words or initials ("J. M. Barrie"), never a sentence end.
const NAME_PART = "(?:[A-Z]\\.\\s*)*(?:Sir\\s+)?[A-Z][a-zA-Z'’-]+(?:\\s+(?:[A-Z]\\.\\s*)*[A-Z][a-zA-Z'’-]+){0,3}";
const AUTHOR_LEAD_RE = new RegExp(
  "\\b(?:play|musical|comedy|drama|tragedy|farce|opera|revue|operetta)\\s+(?:written\\s+)?by\\s+"
  + "(?:(?:[A-Za-z][\\w-]*\\s+){0,5}?(?:playwright|writer|author|dramatist|novelist|poet|comedian|composer|winner|nominee|actor)s?\\s+)?"
  + "(" + NAME_PART + ")(?:\\s*(?:,|and|&)\\s*(" + NAME_PART + "))?"
);
const WRITER_ROLE_RE = /playwright|book|music|lyric|composer|writ|adapt|libretto|author|creator|conceived/i;
// A capitalised word that is not part of a person's name ("by P. Set in", "by Tony Award nominee").
const NOT_NAME = /^(?:The|Set|In|A|An|Its|This|Prize|Award|Awards|Tony|Olivier|Pulitzer|Nominee|Disney|Theatre|Theater|Company|American|British|English|Irish|Scottish|Welsh|French|German|Norwegian)$/;
function synopsisAuthorMismatch(show) {
  const text = String((show && show.synopsis) || '').slice(0, 400);
  const m = text.match(AUTHOR_LEAD_RE);
  if (!m) return null;
  // "based on the play by William Shakespeare" names the source work's author.
  if (/\b(?:based on|adapted from|inspired by|version of)\s+(?:the\s+|a\s+|an\s+)?[\w\s'’-]{0,40}$/i.test(text.slice(0, m.index + m[0].search(/\sby\s/)))) return null;
  // A capitalised common word is not a name ("by P. Set in Providence").
  if ([m[1], m[2]].filter(Boolean).some(n => n.trim().split(/\s+/).some(t => NOT_NAME.test(t.replace(/[^A-Za-z]/g, ''))))) return null;
  const team = Array.isArray(show.creativeTeam) ? show.creativeTeam : [];
  const isWriter = c => WRITER_ROLE_RE.test(String(c && c.role || '')) && !/direct|supervis|orchestrat|arrang|design|coordinat/i.test(String(c && c.role || ''));
  if (!team.some(isWriter)) return null;
  const fold = x => String(x || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const credited = team.map(c => fold(c && c.name)).join(' | ');
  const names = [m[1], m[2]].filter(Boolean);
  // Any named author credited on the row is enough (a co-writer may be missing from the record).
  const surnames = names.map(n => fold(n.trim().split(/\s+/).pop()).replace(/[^a-z'-]/g, '')).filter(x => x.length >= 3);
  if (!surnames.length || surnames.some(x => credited.includes(x))) return null;
  return names[0].trim();
}

/**
 * Classify why a show's synopsis is bad, or null if it's fine. Single source of
 * truth for the freshness gate (check-show-freshness.js) and the deploy-time
 * self-heal (pre-deploy-check.js).
 * @param {{ synopsis?: string, status?: string }} show
 * @returns {{ bad: boolean, reason: 'missing'|'refusal'|'placeholder'|'stale'|'invalid'|null }}
 */
function classifyBadSynopsis(show) {
  const text = show && show.synopsis;
  if (!text || typeof text !== 'string' || text.trim().length < 50) {
    return { bad: true, reason: 'missing' };
  }
  if (detectRefusalPattern(text)) return { bad: true, reason: 'refusal' };
  if (isPlaceholderSynopsis(text)) return { bad: true, reason: 'placeholder' };
  if (isStaleSynopsis(show)) return { bad: true, reason: 'stale' };
  if (!isValidSynopsis(text, { title: show.title })) return { bad: true, reason: 'invalid' };
  return { bad: false, reason: null };
}

/**
 * True if the text looks like an LLM refusal rather than a real synopsis.
 * @param {string} text
 * @returns {boolean}
 */
function isLlmRefusal(text) {
  return detectRefusalPattern(text) !== null;
}

/**
 * A synopsis that a collector cut off and marked with an ellipsis (BRO-5859):
 * the Show Score scraper's 797 chars + "..." (800 total), a 300-char
 * meta-description cut ending "…", or an ellipsis right after an opening
 * quote ('saying in Act I, "...'). A teaser that ends on a deliberate
 * ellipsis ("your closest ally could be your enemy…") passes.
 *
 * @param {string} text
 * @returns {boolean}
 */
function isTruncatedSynopsis(text) {
  if (!text || typeof text !== 'string') return false;
  const t = text.trim();
  if (!/(\.\.\.|\u2026)$/.test(t)) return false;
  if (t.length === 800 || t.length === 300) return true;
  return /[,:]\s*["\u201C']\s*(\.\.\.|\u2026)$/.test(t);
}

/**
 * Validate whether text is a genuine synopsis (not accessibility info,
 * marketing copy, truncated text, or an LLM refusal).
 *
 * @param {string} text - Synopsis text to validate
 * @param {{ title?: string }} [opts] - the show's title, so a title that is itself
 *   lowercase or ends in an initial is not read as a fragment
 * @returns {boolean} true if the text is a valid synopsis
 */
function isValidSynopsis(text, { title } = {}) {
  if (!text || typeof text !== 'string') return false;

  const trimmed = text.trim();

  // Reject text shorter than 50 characters
  if (trimmed.length < 50) return false;

  // Reject LLM refusals
  if (isLlmRefusal(trimmed)) return false;

  // Reject generic production-history placeholders (no plot)
  if (isPlaceholderSynopsis(trimmed)) return false;

  // Reject accessibility keywords (word-boundary to avoid "adaptation" matching "ada")
  const accessibilityPattern = /\bwheelchair\b|\bhearing assist\b|\belevator access\b|\baccessible seating\b|\bada seating\b|\brestrooms\b|\bclosed captioning\b|\bassistive listening\b/i;
  if (accessibilityPattern.test(trimmed)) return false;

  // Reject scraped page chrome (cookie banners, JS-required notices)
  if (SCRAPED_PAGE_CHROME_RE.test(trimmed)) return false;

  if (BULLET_LIST_RE.test(trimmed)) return false;

  // Reject Wikipedia markup / disambiguation scraps
  if (WIKI_ARTIFACT_RE.test(trimmed.slice(0, 300))) return false;
  if (WIKITEXT_DEBRIS_RE.test(trimmed)) return false;

  // Reject marketing openers and audience-address pitch copy
  const straight = trimmed.replace(/[‘’]/g, "'");
  if (/^(See |Get tickets|Don't miss|Experience the|Come discover)/i.test(straight)) return false;
  if (isAudiencePitch(trimmed)) return false;

  if (isTruncatedSynopsis(trimmed)) return false;
  if (synopsisFragmentReason(trimmed, title)) return false;

  // Reject text that ends mid-sentence (ends with comma, or ends with lowercase letter without period)
  if (/,\s*$/.test(trimmed)) return false;
  if (/[a-z]$/.test(trimmed) && !/[.!?'")\]]$/.test(trimmed)) return false;

  return true;
}

/**
 * Trim a model reply that ran out of tokens back to its last complete
 * sentence (BRO-4884: 200-token replies cut mid-sentence failed
 * isValidSynopsis and were dropped). Returns '' when no sentence ends.
 *
 * @param {string} text
 * @param {string} [title]
 * @returns {string}
 */
function cutToLastSentence(text, title) {
  if (!text || typeof text !== 'string') return '';
  const trimmed = text.trim();
  if (/[.!?]['"\u2019\u201D)\]]?$/.test(trimmed) && !cutAtAbbreviation(trimmed, title)) return trimmed;
  let end = -1;
  for (const m of trimmed.matchAll(/[.!?]['"\u2019\u201D)\]]?(?=\s)/g)) {
    const upTo = m.index + m[0].length;
    if (!cutAtAbbreviation(trimmed.slice(0, upTo), title)) end = upTo;
  }
  return end > 0 ? trimmed.slice(0, end) : '';
}

module.exports = {
  synopsisFragmentReason,
  isTruncatedSynopsis,
  synopsisAuthorMismatch,
  PLOT_SIGNAL_RE,
  REFUSAL_PATTERNS,
  PLACEHOLDER_OPENER_RE,
  PRODUCTION_HISTORY_RE,
  STALE_FUTURE_RE,
  STALE_COMING_TO_VENUE_RE,
  SCRAPED_PAGE_CHROME_RE,
  WIKI_ARTIFACT_RE,
  WIKITEXT_DEBRIS_RE,
  isAudiencePitch,
  BULLET_LIST_RE,
  detectRefusalPattern,
  isLlmRefusal,
  isPlaceholderSynopsis,
  isStaleSynopsis,
  isValidSynopsis,
  classifyBadSynopsis,
  cutToLastSentence,
};
