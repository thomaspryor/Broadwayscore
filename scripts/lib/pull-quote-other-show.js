/**
 * pull-quote-other-show (BRO-8326): a pull quote must come from the part of the
 * article that is about THIS show.
 *
 * Reported 2026-11-25 on Come From Away: the Village Voice quote ("Buloff's
 * comedy was gigantic; DeVito's feisty ...") is Feingold's paragraph on The
 * Price, written in the same column; the Out Magazine quote ("Friday night at
 * the Triad, his TransAtlantic Dame show ...") is a drag-act item that opens a
 * Musto column whose Come From Away blurb starts 3,900 characters later. Both
 * reviews are real Come From Away coverage, so only the displayed quote is
 * wrong. The older guards (quoteOutsideTargetSection, combinedColumnQuoteLacksOwnShow)
 * cover asterisk-split columns and files flagged isCombinedReview; neither
 * sees a column split by headings or a news column with a blurb in it.
 *
 * Two tests, both on positive evidence from data we already hold. A 2026-11-25
 * sweep of 50,375 stored quotes showed looser versions (a quote that merely
 * follows a mention of another title, or opens before the show is named) hit
 * ordinary reviews that compare to other plays or open with a general lede,
 * so each test is narrow on purpose:
 *   1. OTHER SHOW: the column names another show that opened within
 *      WINDOW_DAYS of the review, and the quote names one of that show's
 *      performers (or full cast name) and nobody from this show, within
 *      SECTION_CHARS after that other show's title.
 *   2. BEFORE THE SHOW: a record already classed isNonReview (a news column
 *      or profile that only counts through an aggregator blurb) whose quote
 *      sits more than FAR_BEFORE_CHARS ahead of the first mention of this show.
 *
 * Pure (CLAUDE.md §15): callers may pass the evidence index; the only I/O is the
 * lazy data/shows.json read in loadDefaultIndex().
 */

const { toDateMs } = require('./date-utils');

const FAR_BEFORE_CHARS = 1200;
// Test 3 (BRO-9268): a run this long since the last mention of this show, with another
// listed show named in it, is that show's section; a framing sentence about both sits closer.
const LISTED_RUN_CHARS = 500;
const PARAGRAPH_LEAD_CHARS = 250;
const SECTION_CHARS = 1800;
const WINDOW_DAYS = 150;

const fold = (s) => String(s || '')
  .normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"')
  .replace(/[–—]|--/g, '-')
  .replace(/\s+/g, (ws) => (ws.includes('\n') ? '\n' : ' '));
// Every whitespace run is one character either way, so fold(s) and fold(s) with its breaks
// turned to spaces line up position for position: matching reads the flat text (a quote may
// span a line break), Test 3 reads the paragraph breaks.

/**
 * Names that count as evidence for a show. Cast: full names and surnames of 6+
 * letters. Creative team: full names and, with creativeSurnames=true, surnames;
 * creativeSurnames=null leaves the creative team out. A director or writer
 * recurs across shows (Jamie Lloyd, Sondheim, Warchus), so the OTHER-show test
 * reads only performers.
 */
function showNames(show, { creativeSurnames = true } = {}) {
  const out = new Set();
  const add = (m, surnames) => {
    const name = fold(m && typeof m === 'object' ? m.name : m).trim();
    const parts = name.split(' ').filter(Boolean);
    if (parts.length < 2) return;
    out.add(name);
    const sur = parts[parts.length - 1];
    if (surnames && sur.length >= 6 && /^[A-Z]/.test(sur)) out.add(sur);
  };
  for (const m of (show && show.cast) || []) add(m, true);
  if (creativeSurnames !== null) for (const m of (show && show.creativeTeam) || []) add(m, creativeSurnames);
  return out;
}

function distinctiveTitle(title) {
  const t = fold(title).trim();
  if (!t) return null;
  // One short word ("Sweat", "Hir", "Gypsy", "Company") also reads as plain prose or an outlet name.
  if (t.split(' ').length < 2 && t.length < 8) return null;
  return t;
}

/**
 * @param {Array<{id:string,title:string,openingDate?:string,cast?:any[],creativeTeam?:any[]}>} shows
 * @returns {Array<{id:string,title:string,titleKey:string,opening:number|null,names:Set<string>}>}
 */
function buildEvidenceIndex(shows) {
  const out = [];
  for (const s of shows || []) {
    const titleKey = distinctiveTitle(s && s.title);
    if (!titleKey) continue;
    const opening = s.openingDate ? toDateMs(s.openingDate) : NaN;
    out.push({ id: s.id, title: s.title, titleKey, titleLower: titleKey.toLowerCase(), opening: Number.isFinite(opening) ? opening : null, names: showNames(s, { creativeSurnames: null }) });
  }
  return out;
}

// A column's rating footer, one entry per show: "Spring Awakening **** Sept. 27-Jan. 24. Brooks
// Atkinson Theatre...", "Daddy Long Legs **Opened Sept. 28...", "Time and the Conways: *** 1/2".
// Theater Life / ArtsinNY (David Sheward) review two to four shows per column this way.
const FOOTER_ENTRY_RE = /([^\n*]{1,80}?):?\s?\*{1,5}(?:\s?(?:½|1[/⁄]2))?\s*(?=Opened|Through|Closed|Open|Until|Previews|Extended|Limited|[A-Z][a-z]{2,8}\.?\s?\d{1,2}\b)/g;

const ALIAS_STOP = new Set(['The', 'And', 'From', 'With', 'Into', 'Over', 'When', 'What', 'This', 'That', 'Part', 'Musical', 'Play', 'Show', 'Broadway', 'Off-Broadway', 'Theater', 'Theatre', 'Story', 'World', 'Live', 'Love', 'Life', 'Night', 'Your', 'Some', 'Who', 'Have', 'Considered']);

/**
 * Shows a multi-show column lists in its own rating footer, read from the text alone, so
 * it works when the other show is not in data/shows.json (Daddy Long Legs, Off-Broadway
 * 2015). The text before a footer entry runs into captions and credits ("Photos: Joan
 * MarcusDaddy Long Legs"), so a title is the longest trailing run of words that the article
 * body also names; a long title also counts by its longest leading run ("For Colored
 * Girls" of "For Colored Girls Who Have Considered Suicide/When the Rainbow Is Enuf").
 * Each show also gets its short names: a capitalised title word of 4+ letters that no
 * other listed show shares ("Body", "Heart", "Daddy"), which is how the critic refers back.
 * Returns { shows: [{ title, names, words }], footerAt } or null when under two shows.
 */
function listedShows(text) {
  // Each of the two required footer entries consumes at least one literal star.
  if (typeof text === 'string') {
    const first = text.indexOf('*');
    if (first < 0 || text.indexOf('*', first + 1) < 0) return null;
  }
  const entries = [];
  FOOTER_ENTRY_RE.lastIndex = 0;
  let m;
  while ((m = FOOTER_ENTRY_RE.exec(text)) !== null) entries.push({ at: m.index, raw: m[1] });
  if (entries.length < 2) return null;
  const footerAt = entries[0].at;
  const body = text.slice(0, footerAt);
  const inBody = (c) => c.length >= 4 && /^[A-Z0-9]/.test(c) && positionsOf(body, c, true).length > 0;
  const shows = [];
  for (const e of entries) {
    const words = e.raw.trim().split(/[\s/]+/).filter(Boolean);
    let suffix = null;
    for (let k = 1; k <= words.length; k++) { const c = words.slice(-k).join(' '); if (inBody(c)) suffix = c; }
    if (!suffix) continue;
    const titleWords = words.slice(words.length - suffix.split(' ').length);
    const names = [suffix];
    // Leading runs (every length the body uses): of the whole entry when it is a clean title (no caption or credit glued on).
    const lead = /[:.]|Photo/.test(e.raw) ? titleWords : words;
    for (let k = lead.length - 1; k >= 2; k--) { const c = lead.slice(0, k).join(' '); if (inBody(c) && c !== suffix) names.push(c); }
    if (shows.some((x) => x.title === suffix)) continue;
    shows.push({ title: suffix, names, words: titleWords.map((w) => w.replace(/[^\p{L}\p{N}'-]+$/u, '').replace(/'s$/, '')).filter((w) => /^[A-Z][\p{L}'-]{3,}$/u.test(w) && !ALIAS_STOP.has(w)) });
  }
  if (shows.length < 2) return null;
  const wordCount = new Map();
  for (const sh of shows) for (const w of new Set(sh.words)) wordCount.set(w, (wordCount.get(w) || 0) + 1);
  for (const sh of shows) sh.words = [...new Set(sh.words)].filter((w) => wordCount.get(w) === 1);
  return { shows, footerAt };
}

let _defaultIndex = null;
let _showsById = null;
let _loadedPath = null;
// Fail open: a missing or unreadable data/shows.json must not abort a rebuild or
// an extractor run; the guard then just has no cross-show evidence. The path is
// resolved per call (SHOWS_JSON_PATH, BRO-8107) so a test can point it at a fixture.
function loadShows() {
  const file = require('./shows-json-path').showsJsonPath();
  if (_showsById && _loadedPath === file) return _showsById;
  _loadedPath = file;
  _showsById = new Map();
  let list = [];
  try {
    const raw = JSON.parse(require('fs').readFileSync(file, 'utf8'));
    list = Array.isArray(raw) ? raw : (raw.shows || Object.values(raw));
  } catch (e) {
    console.warn(`[pull-quote-other-show] ${file} unreadable (${e.code || e.message}); other-show guard has no evidence`);
  }
  for (const sh of list) if (sh && sh.id) _showsById.set(sh.id, sh);
  _defaultIndex = buildEvidenceIndex(list);
  return _showsById;
}

function loadDefaultIndex() {
  loadShows();
  return _defaultIndex;
}

/** The full show record (cast, creative team) for an id, or null. Lets every caller judge a record with the same evidence. */
function lookupShow(id) {
  return (id && loadShows().get(id)) || null;
}

/** Whole-word positions of `needle` in `text`. */
function positionsOf(text, needle, caseSensitive) {
  const out = [];
  if (!needle) return out;
  const hay = caseSensitive ? text : text.toLowerCase();
  const nd = caseSensitive ? needle : needle.toLowerCase();
  let i = hay.indexOf(nd);
  while (i !== -1) {
    const before = i === 0 ? ' ' : text[i - 1];
    const after = i + nd.length >= text.length ? ' ' : text[i + nd.length];
    if (!/[A-Za-z0-9]/.test(before) && !/[A-Za-z0-9]/.test(after)) out.push(i);
    i = hay.indexOf(nd, i + nd.length);
  }
  return out;
}

function stripWrap(q) {
  return fold(q).replace(/^[\s"'(\[]+|[\s"')\]]+$/g, '').replace(/…/g, '...');
}

function locateQuote(text, q) {
  if (!q) return -1;
  const first = q.split(/\s*\.\.\.\s*/)[0];
  if (!first || first.length < 12) return -1;
  const lc = text.toLowerCase();
  const usable = lc.length === text.length;
  return (usable ? lc : text).indexOf(usable ? first.toLowerCase() : first);
}

// Folding the text and finding the co-article shows costs a pass over the whole
// show index, and the rebuild asks about several candidate quotes per review.
const _articleCache = new WeakMap();

// "Rent" must not hide "Current": nested titles count only on whole words.
function sameOrNestedTitle(a, b) {
  return a === b || ` ${a} `.includes(` ${b} `) || ` ${b} `.includes(` ${a} `);
}

function articleContext(data, show, index, ownKey) {
  const showId = (show && show.id) || data.showId || '';
  const hit = _articleCache.get(data);
  if (hit && hit.src === data.fullText && hit.showId === showId && hit.index === index) return hit;
  const textBreaks = fold(data.fullText);
  const text = textBreaks.replace(/\n/g, ' ');
  const ownTitleLower = ownKey.toLowerCase();
  const reviewDate = toDateMs(data.publishDate || '');
  const others = [];
  if (Number.isFinite(reviewDate)) {
    for (const o of index || loadDefaultIndex()) {
      if (o.id === showId || o.opening === null) continue; // no date evidence: not a "same time" show
      if (Math.abs(o.opening - reviewDate) > WINDOW_DAYS * 864e5) continue;
      const ok = o.titleLower;
      if (sameOrNestedTitle(ok, ownTitleLower)) continue;
      if (!positionsOf(text, o.titleKey, true).length) continue;
      others.push(o);
    }
  }
  const entry = { src: data.fullText, showId, index, text, textBreaks, others };
  _articleCache.set(data, entry);
  return entry;
}

/**
 * @param {string} quote
 * @param {{fullText?:string, publishDate?:string, showTitle?:string, showId?:string, isNonReview?:boolean}} data the review-texts record
 * @param {{id?:string,title?:string,cast?:any[],creativeTeam?:any[]}} show
 * @param {Array} [index] buildEvidenceIndex() of every show; defaults to data/shows.json
 * @returns {null | {rule:'other-show'|'before-show'|'listed-other-show', detail:string}}
 */
function quoteInOtherShowPassage(quote, data, show, index) {
  if (!quote || !data || typeof data.fullText !== 'string' || data.fullText.length < 400) return null;
  const title = (show && show.title) || data.showTitle;
  const ownKey = distinctiveTitle(title) || fold(title).trim();
  if (!ownKey) return null;
  const { text, textBreaks, others } = articleContext(data, show, index, ownKey);
  const q = stripWrap(quote).replace(/\n/g, ' ');
  if (!q) return null;
  const qLower = q.toLowerCase();

  const ownNames = showNames(show || {});
  const ownTitleLower = ownKey.toLowerCase();
  const ownBare = ownTitleLower.replace(/^(?:the|a|an) /, '');
  // A title in the quote counts only for a multi-word title that neither contains nor sits
  // inside this show's own title ("Romeo and Juliet" vs "Romeo and Juliet Suite"); a
  // one-word title ("Caroline") is also a character, a song, a first name.
  const titleNamedInQuote = (o) => o.titleKey.includes(' ') && !ownTitleLower.includes(o.titleLower)
    && !o.titleLower.includes(ownTitleLower) && positionsOf(q, o.titleKey, true).length > 0;
  // Every rule needs a located quote without an explicit mention of this show.
  const qStart = locateQuote(text, q);
  if (qStart < 0 || qLower.includes(ownBare) || [...ownNames].some((n) => positionsOf(q, n, true).length)) return null;

  const ownPositions = new Set();
  for (const n of [ownTitleLower, ownBare]) for (const p of positionsOf(text, n, false)) ownPositions.add(p);
  for (const n of ownNames) for (const p of positionsOf(text, n, true)) ownPositions.add(p);
  const own = [...ownPositions].sort((a, b) => a - b);

  // --- Test 1: another show that opened at the same time is named in this column.
  if (others.length) {
    for (const o of others) {
      // A performer of the other show, or its title ("the best rendition of The Price since 1979").
      // The title counts only through the heading test below, so a comparison in a review of this show stays.
      const named = [...o.names].filter((n) => !ownNames.has(n)).find((n) => positionsOf(q, n, true).length)
        || (titleNamedInQuote(o) ? o.title : null);
      if (!named) continue;
      // The other show's title must lead into the quote: a performer's name in a
      // review of this show can be a comparison, a title heading cannot.
      const heads = positionsOf(text, o.titleKey, true).filter((p) => p < qStart && qStart - p <= SECTION_CHARS);
      if (!heads.length) continue;
      const lead = Math.max(...heads);
      if (!own.some((p) => p > lead && p < qStart)) return { rule: 'other-show', detail: `names "${named}" in the ${o.title} section` };
    }
  }

  // --- Test 3 (BRO-9268): the column's own footer lists several shows, and the quote sits
  // in another listed show's run. The Spring Awakening copy of a Sheward column showed
  // "Fortunately, Megan McGinnis and Paul Alexander Nolan endow the two roles with wit..."
  // from its Daddy Long Legs paragraphs; Test 1 never saw it because that show is not
  // in shows.json. Needs no show index: the footer says which shows the column covers.
  const listed = listedShows(textBreaks);
  if (listed && qStart < listed.footerAt) {
    const ownHead = ownTitleLower.split(':')[0].trim();
    const isOwn = (t) => {
      const l = t.toLowerCase().replace(/^(?:the|a|an) /, '');
      // Whole words only, as sameOrNestedTitle: "Rent" is not inside "The Parent Trap".
      return sameOrNestedTitle(l, ownBare) || sameOrNestedTitle(l, ownTitleLower) || (ownHead.length >= 4 && ` ${l} `.startsWith(` ${ownHead} `));
    };
    const ownShows = listed.shows.filter((sh) => sh.names.some(isOwn));
    const otherShows = listed.shows.filter((sh) => !ownShows.includes(sh));
    // Titles match in any case; a single title word ("Body") only capitalised, as a name.
    const ownTerms = ownShows.flatMap((sh) => sh.names);
    if (ownHead.length >= 4) ownTerms.push(ownHead);
    const ownWords = ownShows.flatMap((sh) => sh.words);
    const quoteNamesOwn = ownTerms.some((t) => positionsOf(q, t, false).length) || ownWords.some((w) => positionsOf(q, w, true).length);
    if (ownShows.length && otherShows.length && !quoteNamesOwn) {
      const ownAll = [...own];
      for (const t of ownTerms) ownAll.push(...positionsOf(text, t, false));
      for (const w of ownWords) ownAll.push(...positionsOf(text, w, true));
      const lastOwn = Math.max(-1, ...ownAll.filter((p) => p < qStart));
      let between = null;
      let betweenAt = -1;
      for (const sh of otherShows) {
        // A one-word alias at the start of a sentence ("Everybody", "King", "Actually") is
        // ordinary prose as often as a title; mid-sentence and capitalised, it names the show.
        const sentenceStart = (p) => p === 0 || /(?:^|[.!?]["'”’)]?)\s*$/.test(text.slice(Math.max(0, p - 3), p)) || /\n\s*$/.test(textBreaks.slice(Math.max(0, p - 2), p));
        const hits = [
          ...sh.names.flatMap((t) => positionsOf(text, t, true)),
          ...sh.words.flatMap((w) => positionsOf(text, w, true).filter((p) => !sentenceStart(p))),
        ];
        for (const p of hits) if (p > lastOwn && p < qStart && p > betweenAt) { between = sh.title; betweenAt = p; }
      }
      // A long run without this show, or a new paragraph that opens on the other show
      // (Sunday in the Park's last line, then "Meanwhile, Off-Broadway, ... Linda").
      // The paragraph must open on the other show: a comparison later in this show's paragraph does not count.
      const paraStart = textBreaks.lastIndexOf('\n', betweenAt) + 1;
      const newParagraph = between && lastOwn >= 0 && paraStart > lastOwn && betweenAt - paraStart <= PARAGRAPH_LEAD_CHARS
        && !textBreaks.slice(betweenAt, qStart).includes('\n');
      if (between && (qStart - Math.max(lastOwn, 0) >= LISTED_RUN_CHARS || newParagraph)) {
        return { rule: 'listed-other-show', detail: `in the ${between} part of a column whose footer lists ${listed.shows.map((sh) => sh.title).join(', ')}` };
      }
    }
  }

  // --- Test 2: a news column or profile, quote far ahead of this show.
  if (data.isNonReview === true && own.length) {
    const firstOwn = own[0];
    if (qStart + q.length < firstOwn && firstOwn - qStart > FAR_BEFORE_CHARS) {
      return { rule: 'before-show', detail: `quote ends ${firstOwn - (qStart + q.length)} chars before the first mention of ${title}` };
    }
  }
  return null;
}

module.exports = {
  quoteInOtherShowPassage, buildEvidenceIndex, loadDefaultIndex, lookupShow, listedShows,
  FAR_BEFORE_CHARS, LISTED_RUN_CHARS, SECTION_CHARS, WINDOW_DAYS,
};
