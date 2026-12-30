/**
 * Turn a content-addition feedback submission into concrete, dispatchable
 * actions instead of a parked GitHub issue.
 *
 * WHY THIS EXISTS (2026-08-01, "3 Summers of Lincoln" incident, GH #505):
 * Task #461 taught the categorizer to mark content requests
 * (`contentRequest: true`) so they'd stop being misfiled as Feature
 * Request/Other and silently vanishing. That fixed *disappearance* — it never
 * built a path to *action*. The post-#461 flow was:
 *
 *   contentRequest -> diagnosis: null            (process-feedback.js)
 *     -> issue labelled [feedback-digest, needs-review]   (process-feedback.yml)
 *       -> auto-fix-feedback-bug.yml gates on label 'bug-diagnosis'  -> never fires
 *
 * and nothing else in the repo queries `needs-review`/`feedback-digest`, while
 * process-feedback.yml deliberately DELETEs the owner's repo subscription. So a
 * content request reached a terminal, unnotified dead end by construction. The
 * owner's real request sat untouched from 14:15 until they resubmitted it as a
 * live test.
 *
 * This module is the missing routing layer. It is deliberately PURE and
 * deterministic (CLAUDE.md §15): no LLM call, no network, no fs. The LLM still
 * decides *whether* something is a content request; this decides *what to run*,
 * so the dispatch target is auditable and unit-testable against the real
 * message text rather than re-derived by a model on every run.
 *
 * Two properties the old path lacked and this one has:
 *  - ONE SUBMISSION CAN CARRY SEVERAL ASKS. The Lincoln message contained two
 *    (add a missing show + a missing image on a different, already-catalogued
 *    show). One-issue-per-submission structurally could not represent that;
 *    the second ask was invisible even to a human reading the issue title.
 *    Scope of that support today: N missing-image asks (one per show named in
 *    an absence sentence) but at most ONE missing-show ask, because the
 *    add-show signal is the form's single `show` field. A message asking for
 *    two new shows at once yields only the one named in that field.
 *  - NOTHING FALLS OFF THE EDGE. Anything not confidently routable comes back
 *    as an `unroutable` action carrying a reason, so the caller still parks it
 *    for review. Silence is never an outcome.
 *
 * Colocated test: tests/unit/content-request-routing.test.mjs
 */

const { resolveShowMatches, extractShowTitlesFromText, labelShowCandidates } = require('./resolve-show.js');
const { foldDiacritics } = require('./title-match');
const { factConflicts } = require('./reader-fact-conflicts.js');
const { parseShowSubmission } = require('../../src/lib/show-submission.js');

/** Workflows this module is allowed to name. Keep in sync with .github/workflows/. */
const WORKFLOW_IMAGE = 'fetch-all-image-formats.yml';
const WORKFLOW_ADD_SHOW = 'add-requested-show.yml';
const WORKFLOW_REVIEWS = 'gather-reviews.yml';

/**
 * What each workflow means in English, for owner-facing mail.
 *
 * Owner, 2026-08-05, on a real notification: "I have no idea what this email is
 * telling me. It's all technical mumbo jumbo." It had printed
 * `add-requested-show.yml ({"title":"The Outsiders","venue_hint":"The Weiss"})`.
 * A filename and a JSON blob describe the mechanism; the owner needs the
 * outcome. Every workflow this module can dispatch must therefore have a
 * sentence here — enforced by tests/unit/content-request-routing.test.mjs, so a
 * new route cannot ship a raw filename into the owner's inbox.
 */
const WORKFLOW_LABELS = {
  [WORKFLOW_IMAGE]: { verb: 'Fetching poster art', noun: 'poster art' },
  [WORKFLOW_ADD_SHOW]: { verb: 'Adding to the site', noun: 'the show page' },
  [WORKFLOW_REVIEWS]: { verb: 'Collecting the missing reviews', noun: 'the reviews' },
};

/**
 * One plain sentence for a set of dispatches: what is now being done, and to
 * what. Titles come from the dispatch inputs, which is where the owner's own
 * words ended up after routing — so the sentence names the shows they asked
 * about rather than the machinery that will handle them.
 */
function describeDispatchesPlainly(dispatches) {
  const byWorkflow = new Map();
  for (const d of dispatches || []) {
    if (!d || !d.workflow) continue;
    const titles = byWorkflow.get(d.workflow) || [];
    // d.showTitle is the resolved show's display title. inputs.shows/
    // inputs.show_id are raw show IDs (gather-reviews.js/fetch-all-image-
    // formats.yml dispatch inputs), not titles — only inputs.title (the
    // add-show action) is ever actually a title. Prefer showTitle first so
    // those two dispatch kinds don't print a raw ID to the owner.
    const title = d.showTitle || (d.inputs && (d.inputs.title || d.inputs.shows || d.inputs.show_id));
    if (title) titles.push(String(title));
    byWorkflow.set(d.workflow, titles);
  }
  const parts = [];
  for (const [workflow, titles] of byWorkflow) {
    const label = WORKFLOW_LABELS[workflow];
    // Unlabelled workflow: name it, but say plainly that it is a workflow, so
    // the line still reads as English rather than as a stray filename.
    const verb = label ? label.verb : `Running the ${workflow} workflow`;
    const named = [...new Set(titles)];
    parts.push(named.length ? `${verb}: ${named.join(', ')}` : verb);
  }
  return parts.join('. ');
}

/**
 * Above this review count, "you're missing reviews for X" is not taken at face
 * value: no scrape is dispatched; the hourly aggregator gap audit (audit-aggregator-gap.yml)
 * ingests reviews that aggregators list and we lack (BRO-9550).
 * gather-reviews spends Bright Data / ScrapingBee credits, so the one thing
 * this route must not become is a free "burn credits" button for anyone with
 * the feedback form open. A show already carrying this many reviews is far
 * more likely to be a taste disagreement ("you're missing the Times") than a
 * genuinely unfinished gather — and parking is no longer a dead end (the
 * caller now alerts the owner on every unroutable ask).
 */
const REVIEW_COUNT_AUTOGATHER_CEILING = 5;

/**
 * "no picture", "there's no image for", "missing artwork", "needs a poster".
 * Scoped to a single sentence by the caller so the absence phrase and the show
 * title have to co-occur locally — a message that praises one show and reports
 * a missing image on another must not cross-wire the two.
 */
const IMAGE_ABSENCE_RE =
  /\b(?:no|missing|lacks?|lacking|without|needs?\s+(?:an?\s+)?|there'?s\s+no)\b[^.!?]{0,60}?\b(?:picture|image|photo|artwork|poster|key\s*art|thumbnail)\b/i;

/**
 * "finish the reviews", "reviews are incomplete", "missing reviews", "only one
 * review". Sentence-scoped by the caller for the same cross-wiring reason as
 * IMAGE_ABSENCE_RE.
 *
 * Deliberately does NOT match bare "reviews" or positive mentions ("great
 * reviews", "I read the reviews here every day") — an absence/completion verb
 * has to be present. This only runs on submissions the categorizer already
 * marked contentRequest:true, so the residual false-positive risk is bounded,
 * and REVIEW_COUNT_AUTOGATHER_CEILING is the second line of defence.
 */
const REVIEW_ABSENCE_RE = new RegExp(
  [
    // verb/quantifier first: "finish the reviews", "no reviews", "only one review"
    /\b(?:finish|complete|update|missing|lacks?|lacking|without|incomplete|unfinished|needs?\s+(?:more\s+)?|there'?s\s+no|only\s+(?:one|two|1|2|a\s+few))\b[^.!?]{0,40}?\breviews?\b/.source,
    // noun first: "reviews are incomplete", "reviews aren't finished", "reviews missing"
    /\breviews?\b[^.!?]{0,30}?\b(?:missing|incomplete|unfinished|not\s+(?:yet\s+)?(?:done|finished|complete|up))\b/.source,
    // outlet request (GH #552): "Please add Stage West, Stage and Cinema ... to X's scorecard".
    // Needs the add/include verb AND the scorecard noun in one sentence.
    /\b(?:add|include)\b[^.!?]{0,160}?\bscore\s?cards?\b/.source,
  ].join('|'),
  'i'
);

/** Market/category parentheticals the feedback form appends to the show field. */
const MARKET_PARENTHETICAL_RE =
  /\s*\((?:regional|broadway|off[-\s]?broadway|west[-\s]?end|tryout|pre[-\s]?broadway)\)\s*$/i;

/**
 * Venue hints worth passing to the show-add lookup. Free-text venue extraction
 * is unreliable in general, so this only recognises phrasings that explicitly
 * mark a venue ("at X", "from its run at X").
 *
 * `.` is deliberately EXCLUDED from the token class. With it allowed, the
 * capture ran straight through the sentence terminator: "...at La Jolla. PS:
 * there's no picture..." yielded the hint "La Jolla. PS". Abbreviated venues
 * ("St. Ann's Warehouse") therefore truncate to "St" — an acceptable loss for
 * an advisory hint, and the caller still has the full message.
 */
// BRO-8804 (#1218): readers write "at the Yard theatre": a lowercase "the" before
// the name and a lowercase venue noun after it. Both are optional; the name itself
// still has to start with a capital, so "at the end of the day" never matches.
const VENUE_HINT_RE = /\b(?:at|from its run at|during its run at)\s+((?:the\s+)?[A-Z][\w'’-]*(?:\s+[A-Z][\w'’-]*){0,3}(?:\s+(?:theatre|theater|playhouse|hall)\b)?)/;

/** Split on sentence terminators, keeping non-empty trimmed fragments. */
function splitSentences(message) {
  return String(message || '')
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Strip the form's trailing market parenthetical: "X (Regional)" -> "X". */
function cleanRequestedTitle(raw) {
  return String(raw || '').replace(MARKET_PARENTHETICAL_RE, '').trim();
}

/**
 * Market words the feedback form appends to a title, parenthesized or bare,
 * mapped to the `category` values used in shows.json.
 */
const MARKET_WORD_TO_CATEGORY = {
  regional: 'regional',
  tryout: 'regional',
  'pre-broadway': 'regional',
  'pre broadway': 'regional',
  broadway: 'broadway',
  'off-broadway': 'off-broadway',
  'off broadway': 'off-broadway',
  'west-end': 'west-end',
  'west end': 'west-end',
  'off-west-end': 'off-west-end',
  'us-tour': 'tour',
  'national-tour': 'tour',
};

/**
 * Every "<title> <market>" pair in the form's show field, in order.
 *
 * WHY (2026-08-05, GH #542): the field is ONE free-text string and users put
 * more than one show in it — "The Outsiders (Regional) and Two Strangers (Carry
 * a Cake Across New York) Regional". Treating it as a single title fuzzy-matched
 * that whole string to `two-strangers-bway-2025` and dropped The Outsiders
 * entirely. The old code's own header called this out as a known limit ("at most
 * ONE missing-show ask"); it cost the owner a real request.
 *
 * Splitting on " and " is NOT safe — "Sense and Sensibility" is a title. The
 * market word is the reliable delimiter instead: the form appends one to every
 * title, so each match ends a segment. A field with no market word at all falls
 * back to the whole string as a single untyped title, which is the pre-existing
 * behaviour.
 */
// A bare word counts only where a title can end: "Broadway Bound" and "Bullets Over Broadway (Regional)" are titles.
const MARKET_TOKEN_RE =
  /\s*(?:\((regional|broadway|off[-\s]?broadway|off[-\s]west[-\s]end|west[-\s]?end|tryout|pre[-\s]?broadway|us[-\s]tour|national[-\s]tour)\)|\b(regional|broadway|off[-\s]?broadway|off[-\s]west[-\s]end|west[-\s]?end|pre[-\s]?broadway)\b(?=\s*(?:$|and\b|&|,|;|\/)))/gi;

// Feedback #1192: "I see you have the Dirty Dancing Bway show added ... (same as
// the tour)" named no market in the form's show field, matched four Dirty
// Dancing productions, and was parked as ambiguous even though the reader said
// which one. Readers name the market in the message, often as "Bway".
const MESSAGE_MARKET_RE =
  /\b(off[-\s]?broadway|off[-\s]?west[-\s]?end|pre[-\s]?broadway|broadway|b'?way|west[-\s]?end|national tour|tour(?:ing)?|regional|tryout)\b/gi;
function messageMarketWord(w) {
  const k = w.toLowerCase().replace(/\s+/g, '-');
  if (k === 'bway' || k === "b'way") return 'broadway';
  if (k === 'off-west-end') return 'off-west-end';
  if (/^(national-tour|tour|touring)$/.test(k)) return 'tour';
  return MARKET_WORD_TO_CATEGORY[k] || null;
}
function marketsIn(text) {
  const out = [];
  MESSAGE_MARKET_RE.lastIndex = 0;
  let m;
  while ((m = MESSAGE_MARKET_RE.exec(text)) !== null) {
    const c = messageMarketWord(m[1]);
    if (c) out.push(c);
  }
  return out;
}
/**
 * The market a free-text message attaches to `title`: a market word within a
 * few words of the title, in the same sentence ("the Dirty Dancing Bway show").
 * Never the message at large: "Thanks for Broadway Scorecard! Hamilton has no
 * picture" or "I took a backstage tour. Hamilton..." must stay ambiguous
 * (second-opinion review, real shows.json). The site name is stripped first.
 */
function inferMarketFromMessage(title, message) {
  const msg = String(message || '').replace(/broadway\s*scorecard|broadway\.com|broadwayworld/gi, ' ');
  const t = String(title || '').trim();
  if (!msg || !t) return null;
  // Every mention of the title must point at the same single market, and a
  // negation near a mention ("not the Broadway one") means skip: wrong is worse
  // than unroutable (ship-check review of #1192).
  const lower = msg.toLowerCase();
  const needle = t.toLowerCase();
  const found = new Set();
  let mentions = 0;
  for (let idx = lower.indexOf(needle); idx >= 0; idx = lower.indexOf(needle, idx + needle.length)) {
    mentions += 1;
    const before = msg.slice(Math.max(0, idx - 30), idx).split(/[.!?\n]/).pop();
    const after = msg.slice(idx + t.length, idx + t.length + 30).split(/[.!?\n]/)[0];
    const near = `${before} ${after}`;
    if (/\b(not|isn'?t|wasn'?t)\b/i.test(near)) return null;
    // A sentence naming two different markets ("saw it in the West End, but the
    // Broadway one needs a cast") is a contrast the 30-char window can't read: skip.
    const sStart = Math.max(...['.', '!', '?', '\n'].map((c) => msg.lastIndexOf(c, idx))) + 1;
    // Search for the end after the title: "Mamma Mia!" or "Mr. Saturday Night" must not end it.
    const sEndRaw = msg.slice(idx + t.length).search(/[.!?\n]/);
    const sentence = msg.slice(sStart, sEndRaw < 0 ? msg.length : idx + t.length + sEndRaw);
    if (new Set(marketsIn(sentence)).size > 1) return null;
    for (const m of marketsIn(near)) found.add(m);
  }
  if (mentions === 0) return null;
  return found.size === 1 ? [...found][0] : null;
}

// BRO-7919: wording that asks for a change to a show we already carry.
// "add" counts ("add the synopsis / running time / a link"), except the bare
// "add it" / "add <the show>" ask itself, which stripBareAdd removes first (#1190).
const CHANGE_REQUEST_RE = /\b(missing|wrong|incorrect|outdated|out of date|updat\w*|fix\w*|error|mistake|closing|closed|cast|leads?|scores?|ratings?|reviews?|images?|photos?|pictures?|posters?|dates?|prices?|tickets?|remove|delete|duplicate|merge|add\w*)\b/i;
// Wording that may point at a DIFFERENT production of a title we carry. A place
// pin relaxes it (#1190: "Toronto run coming up" names the run we list) only when
// the message names no other market and no other known city.
const OTHER_PRODUCTION_RE = /\b(runs?|production|tour|revival|revived|transfer\w*|new)\b/i;

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The message with every "add it / add this show / add <title>" removed. */
function stripBareAdd(message, titles = []) {
  let m = String(message || '');
  for (const t of titles.filter((x) => x && String(x).trim().length >= 2)) {
    m = m.replace(new RegExp(escapeRe(String(t).trim()), 'gi'), ' THESHOW ');
  }
  return m.replace(/\badd(?:ed|ing)?\s+(?:it|this(?:\s+(?:one|show))?|that(?:\s+(?:one|show))?|them|(?:the\s+|this\s+|that\s+)?(?:new\s+)?show|THESHOW)\b/gi, ' ');
}
/** "toronto-on" -> "toronto", "new-york" -> "new york", "st-louis-mo" -> "st louis". */
function cityName(citySlug) {
  const parts = String(citySlug || '').toLowerCase().split('-').filter(Boolean);
  if (parts.length > 1 && parts[parts.length - 1].length <= 3) parts.pop();
  return parts.join(' ');
}
// Within three words before a city: the mention points AWAY from that production.
const PLACE_AWAY_RE = /\b(not|no|isn t|isnt|wasn t|wasnt|don t|dont|mean|except|instead|other than|rather than|besides|unlike|before|from|played|playing|after|left|previously|transferred|transferring|came|moved|moving)\s+(?:\w+\s+){0,3}$/;
const LONGER_PLACE_RE = /\b(new|north|south|east|west|upper|lower|port|fort|saint|st)\s$/;

/** Each whole-word mention of `city` in normalised text `t`: { away: bool }[]. */
function cityMentions(t, city) {
  const out = [];
  for (let idx = t.indexOf(` ${city} `); idx >= 0; idx = t.indexOf(` ${city} `, idx + 1)) {
    if (LONGER_PLACE_RE.test(t.slice(Math.max(0, idx - 7), idx + 1))) continue;
    out.push({ away: PLACE_AWAY_RE.test(t.slice(Math.max(0, idx - 40), idx + 1)) });
  }
  return out;
}
// Fold first so "Montréal" still matches a montreal-qc city slug (task #648).
const normWords = (s) => ` ${foldDiacritics(String(s || '')).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;

/**
 * The one candidate whose city the text names, or null (#1190: "13 Going on 30 -
 * Toronto run coming up" matched the Toronto and Manchester productions). Skip,
 * don't guess: a city shared by two candidates, a city that is part of the title
 * ("Chicago"), two named cities, or a negated mention all return null.
 */
function pickCandidateByPlace(candidates, text) {
  // Broadway, West End and Off-Broadway rows carry no city: a London or New York
  // word could mean one of them, so only pin when every candidate names its city
  // (dry run over real asks: "the Globe production" pinned a London regional).
  if (!candidates.length || candidates.some((s) => !s || cityName(s.city).length < 4)) return null;
  const t = normWords(text);
  const hits = [];
  for (const s of candidates) {
    const city = cityName(s && s.city);
    if (city.length < 4 || normWords(s.title).includes(` ${city} `)) continue;
    // "york" inside "new york" is skipped by cityMentions. A negated or origin
    // mention ("not the Toronto one", "transferred from Chicago", "played
    // Manchester") anywhere points away from that production: no pin at all.
    const ms = cityMentions(t, city);
    if (ms.some((m) => m.away)) return null;
    if (ms.length) hits.push(s);
  }
  if (hits.length !== 1) return null;
  if (candidates.some((s) => s !== hits[0] && cityName(s.city) === cityName(hits[0].city))) return null;
  return hits[0];
}

/**
 * BRO-8804: "Lear at the Yard theatre" with a Pitlochry Lear and a Yard Lear in
 * the catalog. The one candidate whose venue shares a word with the named venue,
 * or null when none or more than one does. PURE.
 */
function pickCandidateByVenue(candidates, venueHint, message = '') {
  const hint = venueWords(venueHint);
  if (!hint.length) return null;
  // Like pickCandidateByPlace: "not the one at Pitlochry" or "transferred from
  // the Yard" points away from a production, so any such mention means no pin.
  const t = normWords(message);
  if (candidates.some((c) => c && venueWords(c.venue).some((w) => cityMentions(t, w).some((m) => m.away)))) return null;
  const hits = candidates.filter((c) => c && c.venue && venueWords(c.venue).some((w) => hint.includes(w)));
  return hits.length === 1 ? hits[0] : null;
}

/**
 * resolveShowInMarket, but an ambiguous unscoped match gets one more try scoped
 * to the market the message itself names (inferMarketFromMessage). Still "skip,
 * don't guess": if that market does not narrow it to exactly one show, the
 * original ambiguity stands.
 */
function resolveShowUsingMessage(title, market, shows, message) {
  const first = resolveShowInMarket(title, market, shows);
  if (!first.ambiguous) return first;
  // A place word in the title field first (it is the reader's statement of
  // subject), then the message, picks one production when exactly one fits.
  const candidates = first.candidateIds.map((id) => shows.find((s) => s && s.id === id)).filter(Boolean);
  const placed = pickCandidateByPlace(candidates, title) || pickCandidateByPlace(candidates, message);
  if (placed) return { resolved: placed, ambiguous: false, candidateIds: [], candidateTitles: [], pinnedBy: 'place' };
  const byVenue = pickCandidateByVenue(candidates, extractVenueHintFor(title, message) || extractVenueHint(message), message);
  if (byVenue) return { resolved: byVenue, ambiguous: false, candidateIds: [], candidateTitles: [], pinnedBy: 'venue' };
  if (market) return first;
  const inferred = inferMarketFromMessage(title, message);
  if (!inferred) return first;
  const scoped = resolveShowInMarket(title, inferred, shows);
  if (scoped.resolved) return scoped;
  // Two runs in the same market ("Dirty Dancing in the West End 2013"): a year
  // written next to the title picks the one production with that year, else stay parked.
  if (scoped.ambiguous) {
    const year = yearNearTitle(title, message);
    if (year) {
      const hits = shows.filter((s) => s && scoped.candidateIds.includes(s.id) && showYear(s) === year);
      if (hits.length === 1) return { resolved: hits[0], ambiguous: false, candidateIds: [], candidateTitles: [] };
    }
  }
  return first;
}

/** The single 4-digit year within ~40 chars of a title mention, in the same sentence, or null. */
function yearNearTitle(title, message) {
  const msg = String(message || '');
  const needle = String(title || '').toLowerCase();
  if (!needle) return null;
  const years = new Set();
  const lower = msg.toLowerCase();
  const isWordChar = (c) => !!c && /[a-z0-9]/i.test(c);
  for (let idx = lower.indexOf(needle); idx >= 0; idx = lower.indexOf(needle, idx + needle.length)) {
    // whole-title mentions only ("Art" must not match inside "started")
    if (isWordChar(lower[idx - 1]) || isWordChar(lower[idx + needle.length])) continue;
    const before = msg.slice(Math.max(0, idx - 40), idx).split(/[.!?\n]/).pop();
    const after = msg.slice(idx + needle.length, idx + needle.length + 40).split(/[.!?\n]/)[0];
    // A bare year only: not part of a phone number, price, date or longer number ("212-555-1999", "$2012", "01/2013").
    for (const m of `${before} ${after}`.matchAll(/(?<![\d$£€/\-.,:])((?:19|20)\d{2})(?![\d/\-.,:%]|\.\d)/g)) years.add(Number(m[1]));
  }
  return years.size === 1 ? [...years][0] : null;
}

function showYear(show) {
  const m = /^((?:19|20)\d{2})/.exec(show.openingDate || show.previewsStartDate || '') || /-((?:19|20)\d{2})$/.exec(show.id || '');
  return m ? Number(m[1]) : null;
}

function parseRequestedTitles(raw) {
  const field = String(raw || '').trim();
  if (!field) return [];

  const out = [];
  let cursor = 0;
  MARKET_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = MARKET_TOKEN_RE.exec(field)) !== null) {
    const marketWord = (m[1] || m[2] || '').toLowerCase().replace(/\s+/g, '-');
    const title = field
      .slice(cursor, m.index)
      // Drop the conjunction/punctuation that joined this segment to the last.
      .replace(/^\s*(?:and\b|&|,|;|\/)\s*/i, '')
      .trim();
    cursor = m.index + m[0].length;
    if (!title) continue;
    out.push({ title, market: MARKET_WORD_TO_CATEGORY[marketWord] || null });
  }

  // Trailing text after the last market word, or a field with no market at all.
  const tail = field.slice(cursor).replace(/^\s*(?:and\b|&|,|;|\/)\s*/i, '').trim();
  if (tail) out.push({ title: tail, market: null });

  return out.length ? out : [{ title: field, market: null }];
}

// BRO-10016, BRO-10023 (#1254): "Hamilton (UK Tour)" matched every Hamilton and
// was parked as ambiguous. It is an ask to add the UK tour, which a worker does.
const UK_TOUR = String.raw`u\.?k\.?(?:\s*(?:and|&|\+)\s*ireland)?[-\s]+tour(?:ing)?(?:\s+(?:production|company|20\d\d(?:\s*[-–/]\s*(?:20)?\d\d)?))*`;
const UK_TOUR_SUFFIX_RE = new RegExp(String.raw`^(.+?)(?:\s*[(\[]\s*(?:national\s+)?${UK_TOUR}\s*[)\]]|\s*[-–—:]?\s+${UK_TOUR})$`, 'i');
const UK_TOUR_PREFIX_RE = new RegExp(String.raw`^${UK_TOUR}\s*(?::|[-–—]|\bof\b)\s*(.+)$`, 'i');
// Wording that may carry a second ask. Any of it leaves the issue to a worker.
const SECOND_ASK_RE = /\b(also|as well|another|cast|correct(?:ion|ed)?|fix|update)\b/i;

/**
 * The title, when the WHOLE submission is an ask about a UK tour, else null.
 * Strict on purpose: the issue gets closed on this, so anything unclear (a
 * second title, market or ask) keeps the normal routing. PURE.
 */
function ukTourOnlyTitle(show, message, shows) {
  const field = String(show || '').trim();
  const m = UK_TOUR_SUFFIX_RE.exec(field) || UK_TOUR_PREFIX_RE.exec(field);
  if (!m) return null;
  const title = m[1].trim();
  if (/[()\[\],;/]|\btour\b/i.test(title) || new RegExp(MARKET_TOKEN_RE.source, 'i').test(title)) return null;
  const matches = resolveShowMatches(title, shows);
  if (matches.length === 0 && /\s(?:and|&)\s/i.test(title)) return null;
  // A show of ours that records a UK tour leg may have reviews we do carry.
  const hasUkLeg = (s) => [...((s && s.priorRuns) || []), ...((s && s.tourLegs) || [])]
    .some((r) => r && /\buk\b.*\btour\b/i.test(r.venue || ''));
  if (matches.some(hasUkLeg)) return null;
  const msg = String(message || '');
  if (SECOND_ASK_RE.test(msg) || marketsIn(msg).some((x) => x !== 'tour')) return null;
  const named = extractShowTitlesFromText(msg, shows);
  if (named.some((t) => t.toLowerCase() !== title.toLowerCase())) return null;
  return title;
}

/**
 * Resolve a title to one show WITHIN an optional market, or flag ambiguity
 * instead of guessing a winner.
 *
 * When a market is named, only productions in that market count — matching
 * "The Outsiders (Regional)" to the Broadway production and concluding
 * "already in catalog" is how #542 was silently refused. The Broadway entry
 * existing says nothing about whether the tryout does.
 *
 * Multiple matches (within the named market, or across all of them when none
 * is named) used to get tie-broken silently — newest openingDate in-market,
 * resolveShow()'s status/category ranking unscoped. That is the #905 shape:
 * this router resolves a show and bakes the result into a dispatched
 * action's `showId` BEFORE the feedback-request ledger entry exists, so by
 * the time resolveEntryShowId() runs its own ambiguity gate
 * (verify-feedback-requests-live.js), `entry.showId` is already populated
 * and that gate trusts any populated showId as a manual override, never
 * re-checking it (caught by a Codex review of BRO-4659's fix there — the
 * gate only protected the showId-not-yet-set path). So this is the same
 * "skip, don't guess" treatment, applied where the guess actually happens.
 *
 * @returns {{resolved: object|null, ambiguous: boolean, candidateIds: string[]}}
 */
function resolveShowInMarket(title, market, shows) {
  const matches = market
    ? resolveShowMatches(title, shows).filter((s) => s && s.category === market)
    : resolveShowMatches(title, shows);
  if (matches.length > 1) {
    return {
      resolved: null,
      ambiguous: true,
      candidateIds: matches.map((s) => s.id),
      // Human-facing label for each candidate — notify-feedback-outcomes.js
      // quotes `reason` verbatim into the owner's plain-English digest email,
      // so raw show IDs (book-of-mormon-we-2024) do not belong in it.
      candidateTitles: labelShowCandidates(matches),
    };
  }
  if (matches.length === 0) {
    return { resolved: null, ambiguous: false, candidateIds: [], candidateTitles: [] };
  }
  return { resolved: matches[0], ambiguous: false, candidateIds: [], candidateTitles: [] };
}

/**
 * Best-effort venue phrase from the message, or null. Never throws.
 * Runs per sentence so a hint can never absorb text from the next one.
 */
function extractVenueHint(message) {
  for (const sentence of splitSentences(message)) {
    const m = VENUE_HINT_RE.exec(sentence);
    if (m) return m[1].trim();
  }
  return null;
}

/**
 * The venue hint belonging to ONE title in a multi-show message.
 *
 * "…The Outsiders out of town at The Weiss at La Jolla and Two Strangers out of
 * town from A.R.T in Cambridge…" carries two venues. extractVenueHint() returns
 * the first for both, which would send Two Strangers to La Jolla — a wrong hint
 * is worse than none, because add-requested-show searches on it.
 *
 * So: find where this title is mentioned, and take only the first venue phrase
 * AFTER it and BEFORE the next title's mention. Falls back to null (not to the
 * message-wide hint) when the title isn't found — an unfounded hint is exactly
 * what this avoids.
 */
function extractVenueHintFor(title, message, otherTitles = []) {
  const text = String(message || '');
  const needle = String(title || '').trim();
  if (!needle) return null;

  const start = text.toLowerCase().indexOf(needle.toLowerCase());
  if (start === -1) return null;

  // Stop at whichever other requested title is mentioned next, so a hint can
  // never reach across into the following show's clause.
  let end = text.length;
  for (const other of otherTitles) {
    const o = String(other || '').trim();
    if (!o || o.toLowerCase() === needle.toLowerCase()) continue;
    const at = text.toLowerCase().indexOf(o.toLowerCase(), start + needle.length);
    if (at !== -1 && at < end) end = at;
  }

  const window = text.slice(start + needle.length, end);
  const m = new RegExp(VENUE_HINT_RE.source).exec(window);
  return m ? m[1].trim() : null;
}

// Words that say nothing about WHICH venue: a market, a city, a venue noun.
const VENUE_FILLER_WORDS = new Set(['the', 'theatre', 'theater', 'playhouse', 'hall', 'center', 'centre', 'stage', 'company', 'broadway', 'off', 'west', 'end', 'london', 'new', 'york', 'city', 'nyc', 'regional', 'tour', 'touring', 'uk', 'us']);

const VENUE_NOUN_END_RE = /\b(?:theatre|theater|playhouse|hall|warehouse|opera house|arts cent(?:re|er)|studio)$/i;

function venueWords(text) {
  return String(text || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !VENUE_FILLER_WORDS.has(w));
}

/**
 * BRO-8804 (#1218): does the venue the reader named point at a production other
 * than `show`, the one the title resolved to? Only for a CLOSED show (a new run
 * is the likely ask): a running show named "at the TKTS booth" or "at Saturday's
 * matinee" is the reader describing it, and a duplicate add is worse than a
 * parked ask (which now carries a one-tap fix button). The hint must share no
 * word with the show's venue or city, and must read as a venue: it ends in a
 * venue noun or shares a word with some venue in the catalog. PURE.
 */
function namesAnotherProduction(venueHint, show, shows = []) {
  const hint = venueWords(venueHint);
  if (!hint.length || !show || !show.venue || show.status !== 'closed') return false;
  const own = new Set(venueWords(`${show.venue} ${show.city || ''}`));
  if (hint.some((w) => own.has(w))) return false;
  if (VENUE_NOUN_END_RE.test(String(venueHint || '').trim())) return true;
  return (shows || []).some((s) => s && s !== show && s.venue && venueWords(s.venue).some((w) => hint.includes(w)));
}

/**
 * Plan dispatchable actions for one content-request submission.
 *
 * @param {object} opts
 * @param {string} opts.message        Raw submission message.
 * @param {string} [opts.show]         Raw form "show" field.
 * @param {Array}  opts.shows          shows.json entries (id/title/slug/...).
 * @param {Set<string>} [opts.showIdsMissingImages]
 *        Show IDs known to have no image directory. Passed in (not read from
 *        disk) to keep this pure. When omitted, a missing-image ask still
 *        routes — the image workflow is itself idempotent and re-fetches only
 *        what it needs — but `imageAbsenceVerified` is false so the caller can
 *        report that it took the user's word for it.
 * @param {Map<string, number>|object} [opts.reviewCountsByShowId]
 *        Current review count per show ID. Passed in (not read from disk) to
 *        keep this pure. When omitted, a missing-reviews ask still routes and
 *        `reviewCountAtRequest` is null; when supplied, a show at or above
 *        REVIEW_COUNT_AUTOGATHER_CEILING parks instead of auto-dispatching.
 * @returns {Array<object>} actions; each has `kind` plus, when dispatchable,
 *          `workflow` and `inputs`. Never empty: an unroutable request yields a
 *          single `{kind:'unroutable', reason}` so the caller parks it.
 */
function planContentRequestActions({
  message,
  show,
  shows,
  showIdsMissingImages,
  reviewCountsByShowId,
  pickedShowIds,
} = {}) {
  const actions = [];
  const allShows = Array.isArray(shows) ? shows : [];
  // BRO-9550: ids a model picked for an ambiguous title (feedback-ambiguity-pick.js). A pick only breaks a
  // tie the clues above could not: it sets no pinnedBy, so the other-production and already-live checks
  // below still run against the FULL catalog.
  const picked = new Set(pickedShowIds || []);
  const pickedResolvedIds = new Set();
  const resolveWithPick = (title, market, catalog, text) => {
    const r = resolveShowUsingMessage(title, market, catalog, text);
    if (!r.ambiguous || picked.size === 0) return r;
    const hits = r.candidateIds.filter((id) => picked.has(id));
    const show1 = hits.length === 1 ? catalog.find((s) => s && s.id === hits[0]) : null;
    if (!show1) return r;
    pickedResolvedIds.add(show1.id);
    return { resolved: show1, ambiguous: false, candidateIds: [], candidateTitles: [] };
  };
  const missingImages = showIdsMissingImages instanceof Set ? showIdsMissingImages : null;

  // Accept either a Map or a plain object; anything else means "unknown".
  const reviewCount = (showId) => {
    if (reviewCountsByShowId instanceof Map) {
      return reviewCountsByShowId.has(showId) ? reviewCountsByShowId.get(showId) : null;
    }
    if (reviewCountsByShowId && typeof reviewCountsByShowId === 'object') {
      return Object.prototype.hasOwnProperty.call(reviewCountsByShowId, showId)
        ? reviewCountsByShowId[showId]
        : null;
    }
    return null;
  };

  /**
   * Build the missing-reviews action for an already-catalogued show, or an
   * `unroutable` row explaining why it wasn't dispatched. Shared by the
   * sentence-scoped pass and the form-field fallback so the credit-spend gate
   * cannot be bypassed by whichever path happens to match first.
   */
  const planReviewGather = (resolved) => {
    const count = reviewCount(resolved.id);
    if (count !== null && count >= REVIEW_COUNT_AUTOGATHER_CEILING) {
      return {
        kind: 'unroutable',
        reason:
          `show "${resolved.title}" already has ${count} review(s) ` +
          `(>= ${REVIEW_COUNT_AUTOGATHER_CEILING}); not auto-gathering: the hourly aggregator gap audit ` +
          `(audit-aggregator-gap.yml) ingests reviews that aggregators list and we lack`,
        showId: resolved.id,
      };
    }
    return {
      kind: 'missing-reviews',
      showId: resolved.id,
      showTitle: resolved.title,
      reviewCountAtRequest: count,
      workflow: WORKFLOW_REVIEWS,
      inputs: {
        // gather-reviews.js parses --shows= as show IDs (it matches on s.id),
        // NOT slugs, despite the workflow input's description. They diverge
        // for any show whose slug drops the year/market suffix.
        shows: resolved.id,
        // Tier 3, not the default 2 (owner: "make sure we search for reviews
        // beyond just aggregators", 2026-08-05). collect-outlet-reviews.js
        // defaults an outlet with no explicit tier to 3, so max_tier=2 searches
        // ONLY the national T1/T2 outlets and skips every local and untiered
        // one. Those locals are precisely who reviews the regional tryouts
        // these requests are about — the San Diego Union-Tribune is the sole
        // review 3 Summers of Lincoln has. A tier-2 gather on that show would
        // query the nationals, find nothing, and report success having changed
        // nothing, which is the silent no-op this whole pipeline keeps
        // producing. Costs more SERP searches (80 vs 30) but only ever fires
        // for a real user request that already passed the review-count ceiling.
        max_tier: '3',
      },
    };
  };

  const submission = parseShowSubmission(message);
  if (submission) return [planShowSubmission(submission, message, allShows)];

  const ukTitle = ukTourOnlyTitle(show, message, allShows);
  if (ukTitle) {
    return [{
      kind: 'unroutable',
      reason: `"${ukTitle}" (UK tour): the router cannot add a UK tour by itself, so a worker does`,
    }];
  }

  // --- Ask 1: a missing image on a show we already carry -------------------
  // Sentence-scoped so the absence phrase and the title must co-occur.
  // seenAmbiguousTitles is shared with Ask 1b below: same ambiguity, no need
  // to flag it twice. Keyed by the sorted candidate-id set, not the literal
  // extracted title string — extractShowTitlesFromText() can return more than
  // one distinct title string for the same sentence (e.g. "Hello, Dolly!" and
  // "Hello Dolly" both matching a two-show catalog), and those all resolve to
  // the identical ambiguous group.
  const seenImageShowIds = new Set();
  const seenAmbiguousTitles = new Set();
  for (const sentence of splitSentences(message)) {
    if (!IMAGE_ABSENCE_RE.test(sentence)) continue;
    for (const title of extractShowTitlesFromText(sentence, allShows)) {
      const { resolved, ambiguous, candidateIds, candidateTitles } = resolveWithPick(title, null, allShows, sentence);
      if (ambiguous) {
        const ambiguityKey = candidateIds.slice().sort().join('|');
        if (seenAmbiguousTitles.has(ambiguityKey)) continue;
        seenAmbiguousTitles.add(ambiguityKey);
        actions.push({
          kind: 'unroutable',
          reason:
            `title "${title}" matched ${candidateIds.length} shows (${candidateTitles.join(', ')}); ` +
            `ambiguous, so no missing-image fetch is dispatched (process-feedback asks a model to pick one first)`,
          candidateIds,
        });
        continue;
      }
      if (!resolved || seenImageShowIds.has(resolved.id)) continue;
      seenImageShowIds.add(resolved.id);
      actions.push({
        kind: 'missing-image',
        showId: resolved.id,
        showTitle: resolved.title,
        imageAbsenceVerified: missingImages ? missingImages.has(resolved.id) : null,
        workflow: WORKFLOW_IMAGE,
        inputs: {
          show_id: resolved.id,
          // The user says this specific show has no art, so don't let the
          // workflow's "only shows missing images" default skip it if a stale
          // or broken file exists on disk.
          only_missing: 'false',
        },
      });
    }
  }

  // --- Ask 1b: reviews never finished on a show we already carry -----------
  // Same sentence-scoping as the image pass. This is the ask that had NO route
  // before (2026-08-05, GH #543): "Please finish the reviews for 3 Summers of
  // Lincoln" resolved to a catalogued show, matched no image phrasing, and so
  // hit the unroutable branch below — a parked issue nothing consumed.
  const seenReviewShowIds = new Set();
  for (const sentence of splitSentences(message)) {
    if (!REVIEW_ABSENCE_RE.test(sentence)) continue;
    for (const title of extractShowTitlesFromText(sentence, allShows)) {
      const { resolved, ambiguous, candidateIds, candidateTitles } = resolveWithPick(title, null, allShows, sentence);
      if (ambiguous) {
        const ambiguityKey = candidateIds.slice().sort().join('|');
        if (seenAmbiguousTitles.has(ambiguityKey)) continue;
        seenAmbiguousTitles.add(ambiguityKey);
        actions.push({
          kind: 'unroutable',
          reason:
            `title "${title}" matched ${candidateIds.length} shows (${candidateTitles.join(', ')}); ` +
            `ambiguous, so no review gather is dispatched (process-feedback asks a model to pick one first)`,
          candidateIds,
        });
        continue;
      }
      if (!resolved || seenReviewShowIds.has(resolved.id)) continue;
      seenReviewShowIds.add(resolved.id);
      actions.push(planReviewGather(resolved));
    }
  }

  // --- Ask 2: a show that isn't in the catalog at all ----------------------
  // The form's `show` field is the primary signal: it is what the user typed
  // as the subject of the request. If it resolves to a catalog entry there is
  // nothing to add.
  // EVERY title in the field gets its own action — the field routinely holds
  // more than one (GH #542), and one show's ask must not swallow the other's.
  const requested = parseRequestedTitles(show);
  const requestedTitles = requested.map((r) => r.title);
  for (const { title: requestedTitle, market } of requested) {
    if (!requestedTitle) continue;

    // Market-scoped: a Broadway entry does not satisfy a request for the
    // regional tryout of the same title. See resolveShowInMarket().
    const { resolved: existing, ambiguous, candidateIds, candidateTitles, pinnedBy } =
      resolveWithPick(requestedTitle, market, allShows, message);
    if (ambiguous) {
      // Shared with Ask 1/1b's seenAmbiguousTitles: the same candidate set can
      // surface here too (e.g. the show field repeats a title already flagged
      // by a sentence-scoped pass above) — same ambiguity, still no need to
      // flag it twice.
      const ambiguityKey = candidateIds.slice().sort().join('|');
      if (seenAmbiguousTitles.has(ambiguityKey)) continue;
      seenAmbiguousTitles.add(ambiguityKey);
      actions.push({
        kind: 'unroutable',
        reason:
          `title "${requestedTitle}"${market ? ` (${market})` : ''} matched ${candidateIds.length} shows ` +
          `(${candidateTitles.join(', ')}); ambiguous, so it is not treated as a missing show ` +
          `(process-feedback asks a model to pick one first)`,
        candidateIds,
      });
      continue;
    }
    if (!existing && market === 'tour') {
      // add-requested-show looks for one theatre's production; a US tour's row comes from its schedule.
      actions.push({
        kind: 'unroutable',
        reason: `"${requestedTitle}" (US tour): the router cannot add a tour by itself, so a worker does`,
      });
      continue;
    }
    if (!existing) {
      const venueHint = extractVenueHintFor(requestedTitle, message, requestedTitles)
        // Only fall back to the message-wide hint for a single-title request,
        // where there is no other clause the hint could belong to.
        || (requested.length === 1 ? extractVenueHint(message) : null);
      actions.push({
        kind: 'missing-show',
        title: requestedTitle,
        market: market || null,
        venueHint,
        workflow: WORKFLOW_ADD_SHOW,
        inputs: {
          title: requestedTitle,
          venue_hint: venueHint || '',
        },
      });
    } else if (!pinnedBy && namesAnotherProduction(
      extractVenueHintFor(requestedTitle, message, requestedTitles) || (requested.length === 1 ? extractVenueHint(message) : null),
      existing, allShows)) {
      // BRO-8804 (#1218): "Lear at the Yard theatre" matched our only Lear, a
      // closed Pitlochry run, and was parked as "already in catalog". A venue
      // the reader names that is not the matched show's venue is a different
      // production, so it is a missing show, searched for with that venue.
      const venueHint = extractVenueHintFor(requestedTitle, message, requestedTitles)
        || (requested.length === 1 ? extractVenueHint(message) : null);
      actions.push({
        kind: 'missing-show',
        title: requestedTitle,
        market: market || null,
        venueHint,
        otherProductionOf: existing.id,
        workflow: WORKFLOW_ADD_SHOW,
        inputs: { title: requestedTitle, venue_hint: venueHint || '' },
      });
    } else if (!seenImageShowIds.has(existing.id) && !seenReviewShowIds.has(existing.id)) {
      // Named a show we already have, and neither sentence-scoped pass claimed
      // it. The form's `show` field is itself a statement of subject, so a
      // review-absence phrase ANYWHERE in the message applies to it — this is
      // what catches "Please finish the reviews for X" when the title in the
      // sentence doesn't extract cleanly (punctuation, an abbreviation, a
      // market suffix the user didn't type).
      if (REVIEW_ABSENCE_RE.test(String(message || ''))) {
        seenReviewShowIds.add(existing.id);
        actions.push(planReviewGather(existing));
      } else {
        const disagrees = factConflicts(message, existing, [requestedTitle]);
        // Real work, but not something this module can safely pick a workflow
        // for. Park it WITH the resolution so a human (or a later kind) starts
        // from a resolved show, not a string.
        actions.push({
          kind: 'unroutable',
          // Codex /ship-check review of BRO-4659: this leaked existing.id into
          // the owner's digest email the same way the ambiguous-title cases
          // used to — existing.title is the human-facing name, existing.id
          // stays on the structured showId field for machine/ledger use.
          reason:
            `show "${requestedTitle}"${market ? ` (${market})` : ''} already in catalog as ` +
            `"${existing.title}" and is already live on the site ` +
            (disagrees.length
              ? `but the reader's facts differ from ours: ${disagrees.join('; ')}. Check the theatre's own page and correct ours if the reader is right`
              : `(nothing to add); ask is not a recognised image or review-gap request`),
          showId: existing.id,
          // BRO-7919: the workflow closes the issue on this (nothing left to do).
          // Only for a bare "is X on here / please add X" ask: any wording that
          // asks for a change to the existing entry, or names another market,
          // is real work and stays parked for a human.
          alreadyInCatalog: isBareAskForExisting(message, pinnedBy, existing, { titles: [requestedTitle], shows: allShows }),
        });
      }
    }
  }

  if (actions.length === 0) {
    actions.push({
      kind: 'unroutable',
      reason:
        'no recognised content-request pattern (no missing-image or review-gap phrasing, no unknown show named)',
    });
  }
  for (const a of actions) if (a.showId && pickedResolvedIds.has(a.showId)) a.pickedBy = 'model';
  return actions;
}

/**
 * BRO-7919: the message only asks for a show we already carry, so there is
 * nothing to do but close the issue and reply. A change to the entry, another
 * market, or (unless a place word pinned the production) another production
 * is real work and stays parked for a human. A closed production never counts:
 * "please add X" when we only list a past run usually means a new one.
 */
function isBareAskForExisting(message, pinnedBy, show, { titles = [], shows = [] } = {}) {
  if (show && show.status === 'closed') return false;
  // BRO-10282: "please add X, it runs Jan 31 to Mar 21" about a show we list as ending Feb 17 is a
  // correction, whatever verb the reader used.
  if (factConflicts(message, show, titles).length) return false;
  const msg = stripBareAdd(message, [...titles, show && show.title]);
  if (CHANGE_REQUEST_RE.test(msg)) return false;
  const markets = marketsIn(msg);
  if (pinnedBy !== 'place') return !OTHER_PRODUCTION_RE.test(msg) && markets.length === 0;
  // Place-pinned: production words are fine ("the Toronto run"), but another
  // market ("the West End transfer") or another known city named outright ("add
  // the Boston production", "I live in Boston") means a different production.
  if (markets.some((m) => m !== show.category)) return false;
  const pinned = cityName(show.city);
  const t = normWords(msg);
  const cities = new Set((shows || []).map((s) => s && cityName(s.city)).filter((c) => c && c.length >= 4 && c !== pinned));
  for (const c of cities) {
    if (cityMentions(t, c).some((m) => !m.away)) return false;
  }
  return true;
}

/** Words that tell one theater from another: a shared city is not a shared theater. */
function theaterWords(venue, city) {
  const cityWords = new Set(venueWords(cityName(city)));
  return venueWords(venue).filter((w) => !cityWords.has(w));
}
/** Could these two names be the same theater? PURE. */
function sharesVenueWord(asked, venue, city) {
  const own = new Set(theaterWords(venue, city));
  const [name, ours] = [asked, String(venue || '').split(',')[0]].map(normWords);
  if (name.trim() && name === ours) return true; // "City Center": filler words only, yet the same name
  return theaterWords(asked, city).some((w) => own.has(w));
}

// The add-show job confirms these by itself; London, tours and anywhere else go to a worker.
const AUTO_ADD_KINDS = new Set(['broadway', 'off-broadway', 'regional']);

/**
 * The one action for a "Submit a show" form (src/lib/show-submission.js). Its answers are separate, so nothing is
 * guessed from free text: the title may hold a market word, a comma or "at", and the market is what the reader picked. PURE.
 */
function planShowSubmission({ title, kind, venue }, message, shows) {
  const market = kind === 'other' ? null : /tour$/.test(kind) ? 'tour' : kind;
  // Narrowed before the title is matched: a better title match in another market must not hide this market's run.
  const sameMarket = resolveShowMatches(title, shows.filter((s) => s && (!market || s.category === market)));
  const theater = String(venue || '').split(',')[0];
  const at = sameMarket.filter((s) => sharesVenueWord(theater, s.venue, s.city));
  const running = (s) => s.status !== 'closed';
  // A run elsewhere is another show only when the reader named a theater. New York has one run of a title at a time,
  // and a tour one row, so a running one there is checked first rather than looked up again.
  const have = at.find(running) || at[0]
    || (market !== 'regional' || !theaterWords(theater, sameMarket[0] && sameMarket[0].city).length ? sameMarket.find(running) : null);
  if (have) {
    const sure = running(have) && at.includes(have) && normWords(have.title) === normWords(title)
      && factConflicts(message, have, [title]).length === 0;
    return {
      kind: 'unroutable',
      reason: sure
        ? `show "${title}" already in catalog as "${have.title}" and is already live on the site (nothing to add)`
        : `"${title}" was submitted as a missing show, but we list "${have.title}" at ${have.venue || 'an unnamed theater'}: check whether this is another run or a correction`,
      showId: have.id,
      alreadyInCatalog: sure,
    };
  }
  if (!AUTO_ADD_KINDS.has(kind)) {
    return { kind: 'unroutable', reason: `"${title}" (${kind}) was submitted as a missing show: the router cannot add that kind by itself, so a worker does` };
  }
  const venueHint = String(venue || '').split(',')[0].trim();
  return {
    kind: 'missing-show',
    title,
    market,
    venueHint,
    workflow: WORKFLOW_ADD_SHOW,
    inputs: { title, venue_hint: venueHint, market },
  };
}

module.exports = {
  planShowSubmission,
  sharesVenueWord,
  factConflicts,
  planContentRequestActions,
  isBareAskForExisting,
  namesAnotherProduction,
  pickCandidateByPlace,
  stripBareAdd,
  // exported for tests / reuse
  cleanRequestedTitle,
  parseRequestedTitles,
  resolveShowInMarket,
  resolveShowUsingMessage,
  yearNearTitle,
  inferMarketFromMessage,
  extractVenueHint,
  extractVenueHintFor,
  splitSentences,
  IMAGE_ABSENCE_RE,
  REVIEW_ABSENCE_RE,
  WORKFLOW_IMAGE,
  WORKFLOW_ADD_SHOW,
  WORKFLOW_REVIEWS,
  WORKFLOW_LABELS,
  describeDispatchesPlainly,
  REVIEW_COUNT_AUTOGATHER_CEILING,
};
