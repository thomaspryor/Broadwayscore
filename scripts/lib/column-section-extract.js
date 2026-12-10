/**
 * BRO-6880: section isolation for multi-show CRITIC COLUMNS from T1/T2 outlets
 * (Washington Post: "Stars are shining on Broadway ... " covers Other Desert
 * Cities, School Girls and The Imaginary Invalid in one piece).
 *
 * multi-show-section-extract.js handles the interestedbystander blog shape
 * ("(c) photographer Label: Title" headings). A column has no such markup: each
 * show's part opens with a paragraph that names the show near its start. So the
 * sections are found from titles: a paragraph that names exactly one known show
 * in its opening chars starts that show's section, later paragraphs inherit it,
 * and a paragraph naming two or more shows (a comparison or wrap-up) belongs to
 * nobody. Pure functions; callers pass the known show titles.
 *
 * A true roundup (the page quotes OTHER critics' verdicts) is never isolated:
 * action 'refuse' stores nothing, as for any multi-show post we cannot split.
 *
 * Only columnSectionAfterRoundupRejection (bottom) may apply this to stored text:
 * see the preconditions there.
 */

const { sectionTitleVariants, normSectionText: norm } = require('./multi-show-section-extract');

// Outlets whose multi-show critic columns we isolate. Add a host only for a
// critic's own column; the roundup guard below still applies to it.
const COLUMN_POST_HOSTS = [/(^|\.)washingtonpost\.com$/i];
// Hosts whose STORED multi-show columns the scorer cuts to this show's section at score time (scoreTimeColumnSection).
// Vulture runs several reviews in one "theater-reviews" piece (the Ava / Can I Be Frank? / Well, I'll Let You Go
// column scored 65 as Ava on the whole page, BRO-7877).
const SCORE_COLUMN_HOSTS = [...COLUMN_POST_HOSTS, /(^|\.)vulture\.com$/i];

const OPENER_CHARS = 160;      // a section opener names its show this early
const MIN_SECTION_WORDS = 60;  // each section of a real column is a review, not an aside
const MIN_TARGET_WORDS = 60;
const MIN_TITLE_MENTIONS = 2;  // a passing "like Hamilton" opener is not a section; a reviewed show is named again
const ROUNDUP_ATTRIBUTIONS = 2;
const MIN_SCORE_SECTION_WORDS = 300; // scoreTimeColumnSection: shorter kept text is a caption or credits, not a review
// scoreTimeColumnSection: a page split into only two sections is usually one review of a pairing (plays in rep, a
// double bill, a revival set against its source) whose shared verdict sits in both halves. Cutting it threw away the
// verdict (vulture twelfth-night-2013 kept 2,989 of 9,982 chars on a 91). Only a column of three or more separate
// reviews (the Ava / Can I Be Frank? / Well, I'll Let You Go piece) is cut at score time (BRO-7877).
const MIN_SCORE_COLUMN_SECTIONS = 3;
// A flat column of four or more footer-delimited reviews prints each as a capsule of 150-250 words (the Washington
// Post "roundup of four more productions"); a caption or credit block is shorter than this and is not a flat column.
const MIN_SCORE_CAPSULE_WORDS = 120;
const MIN_CAPSULE_SECTIONS = 4;

function isColumnPostUrl(url) {
  try {
    return COLUMN_POST_HOSTS.some((re) => re.test(new URL(url).hostname.replace(/^www\./, '')));
  } catch { return false; }
}

const OTHER_CRITIC_OUTLETS = '(?:The\\s+)?(?:New York Times|Times|Variety|Hollywood Reporter|Vulture|New Yorker|Guardian|Time Out|TheaterMania|Daily Beast|Deadline|Wall Street Journal|WSJ|New York Post|Post|Associated Press|AP|Observer|Playbill|Broadway News|Financial Times|Telegraph|Independent|Evening Standard|NY Stage Review|Theatrely)';
const NAME = "(?:[A-Z][\\w.'’-]+\\s+){1,3}";
const ATTRIBUTION_RES = [
  new RegExp(`\\b(?:according to|per)\\s+${OTHER_CRITIC_OUTLETS}\\b`, 'gi'),
  new RegExp(`\\b${OTHER_CRITIC_OUTLETS}\\s+(?:critic\\s+${NAME})?(?:called|calls|wrote|writes|said|says|raved|praised|panned|declared|described|found|dubbed)\\b`, 'g'),
  new RegExp(`\\b(?:wrote|writes|said|says|raved|declared|noted)\\s+${NAME}(?:of|in|for|at)\\s+${OTHER_CRITIC_OUTLETS}\\b`, 'g'),
  new RegExp(`\\b${NAME}(?:of|in|for|at)\\s+${OTHER_CRITIC_OUTLETS},?\\s+(?:called|wrote|writes|said|raved|praised|panned|declared|described)\\b`, 'g'),
];

/** How many places the text hands the verdict to another critic or outlet. */
function countOtherCriticAttributions(text) {
  const t = String(text || '');
  let n = 0;
  for (const re of ATTRIBUTION_RES) { re.lastIndex = 0; n += (t.match(re) || []).length; }
  return n;
}

const wordCount = (s) => (String(s).match(/\S+/g) || []).length;

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function mentionRe(variant) { return new RegExp(`(^| )${escapeRe(variant)}(?= |$)`, 'g'); }

/**
 * Mark every known title in a normalized string. Longest variants first, each
 * match blanked so "Hamilton" inside "Hamilton Hits" is not counted twice.
 * @returns {Array<{key:string,pos:number}>}
 */
function findMentions(normText, titleDefs) {
  const found = [];
  let work = normText;
  for (const def of titleDefs) {
    for (const v of def.variants) {
      const re = mentionRe(v);
      let m;
      while ((m = re.exec(work)) !== null) {
        const pos = m.index + m[1].length;
        found.push({ key: def.key, pos });
        work = work.slice(0, pos) + '#'.repeat(v.length) + work.slice(pos + v.length);
        re.lastIndex = pos + v.length;
      }
    }
  }
  return found;
}

/**
 * Column title variants: the shared ones plus the part after a "Name: " prefix ("Morgan Bassichis: Can I Be Frank?" is
 * printed "Can I Be Frank?") when it is two words or longer (BRO-7877).
 */
// Words that never make a "Name: tail" title tail distinctive on their own (knownTitleVariants).
const GENERIC_TAIL_WORDS = new Set(['musical', 'play', 'plays', 'parable', 'chapter', 'parts', 'part', 'both', 'comedy',
  'about', 'love', 'story', 'stories', 'show', 'live', 'concert', 'experience', 'tour', 'revival', 'tale', 'tales',
  'with', 'from', 'that', 'this', 'into', 'their', 'there', 'what', 'when', 'where', 'evening', 'night',
  'musicale', 'opera', 'rock', 'tribute', 'celebration', 'special', 'edition', 'version', 'remix', 'event', 'solo',
  'true', 'original', 'parody', 'unauthorized', 'songs', 'icon', 'sequel', 'only', 'inside']);

function knownTitleVariants(title, aliases = []) {
  const out = new Set(sectionTitleVariants(title, aliases));
  const m = String(title || '').match(/^[^:]{3,}:\s*(.+)$/);
  if (m) {
    const tail = norm(m[1]);
    // The tail must name something: "Pretty Woman: The Musical" and "Angels in America: Both Parts" have tails that
    // are ordinary prose, and a paragraph opening "The musical..." would then flip section ownership (BRO-7877 review).
    const distinctive = tail && tail.split(' ').some((w) => w.length >= 4 && !GENERIC_TAIL_WORDS.has(w));
    if (tail && tail.split(' ').length >= 2 && tail.length >= 8 && distinctive) out.add(tail);
  }
  return [...out];
}

/**
 * @param {string} text column text, paragraphs separated by newlines
 * @param {string} showTitle target show
 * @param {{aliases?:string[], knownTitles?:string[]}} [opts] knownTitles: every show title that may head a section
 * @returns {{ action: 'single-section'|'isolated'|'refuse', text: string|null, reason?: string, sectionCount?: number }}
 */
function isolateColumnSection(text, showTitle, { aliases = [], knownTitles = [], colonTails = false } = {}) {
  const unchanged = { action: 'single-section', text };
  if (!text || !showTitle) return unchanged;
  const segments = String(text).split(/\n+/).map((s) => s.trim()).filter(Boolean);
  if (segments.length < 4) {
    const flat = isolateFlatColumnSection(text, showTitle, { aliases, knownTitles });
    return flat || unchanged;
  }

  const targetKey = norm(showTitle);
  // colonTails (score time only): also match a "Name: tail" title by its tail. The collection path keeps the exact
  // variants it was verified with, so stored texts do not change (BRO-7877 review).
  const variantsOf = colonTails ? knownTitleVariants : sectionTitleVariants;
  const targetVariants = variantsOf(showTitle, aliases);
  const defs = [{ key: targetKey, variants: targetVariants, target: true }];
  const seen = new Set([targetKey]);
  const fullNorm = norm(text);
  for (const t of knownTitles) {
    const key = norm(t);
    if (!key || key.length < 6 || seen.has(key) || targetVariants.includes(key)) continue;
    seen.add(key);
    const variants = variantsOf(t).filter((v) => !targetVariants.includes(v));
    // Not named anywhere in this column. At score time any variant counts: the Vulture column prints "Can I Be
    // Frank?", never the catalogue's "Morgan Bassichis: Can I Be Frank?" (BRO-7877).
    if (colonTails ? !variants.some((v) => mentionRe(v).test(fullNorm)) : !mentionRe(key).test(fullNorm)) continue;
    if (variants.length) defs.push({ key, variants });
  }
  for (const d of defs) d.variants.sort((a, b) => b.length - a.length);
  defs.sort((a, b) => Math.max(...b.variants.map((v) => v.length)) - Math.max(...a.variants.map((v) => v.length)));
  if (defs.length < 2) return unchanged;

  // Per-paragraph owner. null before any opener; 'mixed' paragraphs name 2+ shows.
  let owner = null;
  const mentionCount = new Map();
  const rows = segments.map((seg) => {
    const mentions = findMentions(norm(seg), defs);
    const keys = new Set(mentions.map((m) => m.key));
    for (const m of mentions) mentionCount.set(m.key, (mentionCount.get(m.key) || 0) + 1);
    const row = { seg, mixed: keys.size >= 2, owner: null, opener: null };
    if (keys.size === 1) {
      const first = mentions.reduce((a, b) => (b.pos < a.pos ? b : a));
      if (first.pos <= OPENER_CHARS && first.key !== owner) { owner = first.key; row.opener = first.key; }
    }
    row.owner = owner;
    return row;
  });

  // Each owner's own words, excluding mixed paragraphs; and how often it is named.
  const words = new Map(); const openers = new Map();
  for (const r of rows) {
    if (r.opener) openers.set(r.opener, (openers.get(r.opener) || 0) + 1);
    if (r.owner && !r.mixed) words.set(r.owner, (words.get(r.owner) || 0) + wordCount(r.seg));
  }
  const sectionKeys = [...openers.keys()].filter((k) => (words.get(k) || 0) >= MIN_SECTION_WORDS && (mentionCount.get(k) || 0) >= MIN_TITLE_MENTIONS);
  // Not a column of >= 2 real review sections: leave the page to the verifier.
  if (sectionKeys.length < 2) return unchanged;

  // From here the page is a multi-show column: isolate or refuse, never pass it whole.
  if (countOtherCriticAttributions(text) >= ROUNDUP_ATTRIBUTIONS) {
    return { action: 'refuse', text: null, reason: 'roundup', sectionCount: sectionKeys.length };
  }
  if (!sectionKeys.includes(targetKey)) return { action: 'refuse', text: null, reason: 'show-not-found', sectionCount: sectionKeys.length };
  if ((openers.get(targetKey) || 0) !== 1) return { action: 'refuse', text: null, reason: 'ambiguous', sectionCount: sectionKeys.length };

  const mine = rows.filter((r) => r.owner === targetKey && !r.mixed).map((r) => r.seg);
  const out = mine.join('\n\n');
  if (wordCount(out) < MIN_TARGET_WORDS) return { action: 'refuse', text: null, reason: 'too-short', sectionCount: sectionKeys.length };
  if (countOtherCriticAttributions(out) >= 1) return { action: 'refuse', text: null, reason: 'roundup', sectionCount: sectionKeys.length };
  return { action: 'isolated', text: out, sectionCount: sectionKeys.length };
}

// ---------------------------------------------------------------------------------------------------------------
// Flattened columns (BRO-6872). Some fetch routes return the column as one line (the 10-23 column covering The
// Imaginary Invalid arrived as 9,120 characters with no newline), so the paragraph openers above cannot be seen.
// Each review in these columns ends with its listing footer ("About 1 hour 30 minutes. roundabouttheatre.org."), so
// the footers mark the sections. A section belongs to the show it names first; a show must own exactly one section.
// Titles count only capitalized and two words or longer after a leading article ("The Doctor" is everyday prose), the
// same rule the lane's column hold uses. Sentences that name another show are dropped from the section kept.

const FLAT_MIN_CHARS = 1500;
const FLAT_OWNER_CHARS = 400; // a section names its show this early
const FLAT_UNSPLITTABLE_OTHERS = 3; // other shows each reviewed (named twice+) that make an unsplittable page a column
// A roundup lead-in sentence ("Here's a roundup of four more productions now on Broadway." / "Here are reviews of three more
// shows that recently opened.") opens the section after the lead review; it names no show, but it pushes the real owner
// past the opening window.
const ROUNDUP_INTRO = /^[\s.]*Here(?:[^\w\s]{1,2}s| is| are)\s[^.!?:\u2014]{0,300}\b(?:roundup|reviews?)\b[^.!?:\u2014]{0,500}[.!?:\u2014]\s+/i;
// The lead review of a column opens with a standfirst blurb that names several of the week's shows, then the dateline
// ("NEW YORK \u2014 The seismic ..."). The standfirst is not the lead show's text and would make its opening window
// name three shows, so the section body starts at the dateline when one sits near the top.
const DATELINE = /\bNEW YORK\s+\u2014\s/;
// Both rules are conservative: the intro is stripped only when it names no known show (a "Here are reviews of X."
// sentence that names a competitor is evidence, not filler), and the dateline cut applies to the lead section only
// (a later capsule with a stray "NEW YORK \u2014" must not lose its opening).
function flatSectionBody(sec, defs = [], idx = 0) {
  let b = String(sec);
  const intro = ROUNDUP_INTRO.exec(b);
  if (intro && !(defs.length && flatMentions(intro[0], defs).length)) b = b.slice(intro[0].length);
  if (idx === 0) {
    const m = DATELINE.exec(b.slice(0, 700));
    if (m && m.index > 0) b = b.slice(m.index);
  }
  return b;
}
const SECTION_FOOTER = /About\s+\d+\s+(?:hours?|minutes?)(?:\s+\d+\s+minutes?)?(?:,\s*(?:including|with)\s+(?:an?\s+|one\s+|two\s+)?intermissions?)?\.\s+[\w.-]+\.(?:com|org|net|nyc|co\.uk)\/?\S*\.?/g;

/** Sentences: split after . ! ? (and a closing quote) before a capital or an opening quote. */
function splitSentences(text) {
  return String(text).split(/(?<=[.!?\u2026]["\u201d\u2019')\]]?)\s+(?=["\u201c\u2018(]?[A-Z0-9])/).map((s) => s.trim()).filter(Boolean);
}

const foldText = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
/** Title words for matching: no parenthetical, no leading article, letters and digits only. */
function flatTitleWords(title) {
  const words = foldText(String(title || '').replace(/\([^)]*\)/g, ' ')).replace(/[^A-Za-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  if (words.length && /^(the|a|an)$/i.test(words[0])) words.shift();
  return words.length >= 2 ? words : null;
}

/** BRO-9027: a one-word title ("Proof") is everyday prose unquoted, so the target's own one-word title counts only
 *  when it is printed as a quoted title (\u201cProof,\u201d). Returns the word, or null for any other title. */
function flatOneWordTitle(title) {
  const words = foldText(String(title || '').replace(/\([^)]*\)/g, ' ')).replace(/[^A-Za-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  return words.length === 1 && /^[A-Z0-9]/.test(words[0]) && !/^(the|a|an)$/i.test(words[0]) ? words[0] : null;
}
const QUOTE_OPEN = /[\u201c\u2018"']/;
const QUOTE_CLOSE = /^[,.]?[\u201d\u2019"']/; // a real closing quote, optionally after a comma or period ("Proof,"), never a bare one

/** First character offsets of each title in `text` (case-insensitive words, capitalized first letter), longest first. */
function flatMentions(text, defs) {
  const words = []; const re = /[A-Za-z0-9]+/g; let m;
  const folded = foldText(text);
  while ((m = re.exec(folded)) !== null) words.push({ w: m[0], lw: m[0].toLowerCase(), pos: m.index });
  const taken = new Array(words.length).fill(false);
  const found = [];
  const all = [];
  for (const d of defs) for (const v of d.variants) all.push({ key: d.key, v: v.map((x) => x.toLowerCase()), quoted: !!d.quotedOnly });
  all.sort((a, b) => b.v.length - a.v.length);
  for (const { key, v, quoted } of all) {
    for (let i = 0; i + v.length <= words.length; i++) {
      if (taken[i] || !/^[A-Z0-9]/.test(words[i].w)) continue;
      // a one-word title counts only as a quoted title: opening quote before it AND closing quote right after it
      // (so a quoted phrase like \u201cProof positive\u201d is not the show)
      if (quoted && !(words[i].pos > 0 && QUOTE_OPEN.test(folded[words[i].pos - 1]) && QUOTE_CLOSE.test(folded.slice(words[i].pos + words[i].w.length, words[i].pos + words[i].w.length + 2)))) continue;
      let ok = true;
      for (let j = 0; j < v.length; j++) if (taken[i + j] || words[i + j].lw !== v[j]) { ok = false; break; }
      if (!ok) continue;
      for (let j = 0; j < v.length; j++) taken[i + j] = true;
      found.push({ key, pos: words[i].pos });
    }
  }
  return found;
}

/**
 * @returns {null | { action: 'isolated'|'refuse', text: string|null, reason?: string, sectionCount: number }}
 *   null: not a flattened multi-review column (the caller treats the page as one review).
 */
function isolateFlatColumnSection(text, showTitle, { aliases = [], knownTitles = [] } = {}) {
  const str = String(text || '');
  if (str.length < FLAT_MIN_CHARS || /\n/.test(str.trim())) return null;
  const ends = []; let m; SECTION_FOOTER.lastIndex = 0;
  while ((m = SECTION_FOOTER.exec(str)) !== null) ends.push(m.index + m[0].length);
  const sections = []; let start = 0;
  for (const e of ends) { sections.push(str.slice(start, e).trim()); start = e; }
  const tail = str.slice(start).trim();
  if (tail) sections[sections.length - 1] += ` ${tail}`; // closing credits after the last footer stay with it

  const targetKey = norm(showTitle);
  let targetVariants = [showTitle, ...aliases].map(flatTitleWords).filter(Boolean);
  let quotedOnly = false;
  if (!targetVariants.length) {
    const one = [showTitle, ...aliases].map(flatOneWordTitle).filter(Boolean);
    if (one.length) { targetVariants = one.map((w) => [w]); quotedOnly = true; }
  }
  if (!targetVariants.length) return { action: 'refuse', text: null, reason: 'show-not-found', sectionCount: sections.length };
  const defs = [{ key: targetKey, variants: targetVariants, quotedOnly }];
  const seen = new Set([targetKey]);
  const targetSig = new Set(targetVariants.map((v) => v.join(' ').toLowerCase()));
  for (const t of knownTitles) {
    const key = norm(t); const w = flatTitleWords(t);
    if (!key || seen.has(key)) continue;
    if (!w) { // a one-word sibling ("Giant") competes only as a quoted title
      const one = flatOneWordTitle(t);
      if (one && !targetSig.has(one.toLowerCase())) { seen.add(key); defs.push({ key, variants: [[one]], quotedOnly: true }); }
      continue;
    }
    if (targetSig.has(w.join(' ').toLowerCase())) continue;
    seen.add(key);
    defs.push({ key, variants: [w] });
  }

  // Too few footers to split on. Returning null here would hand the caller the WHOLE column as one review, which is
  // the defect this module exists to stop, so when the page is plainly a column anyway (several OTHER shows each
  // reviewed, i.e. named more than once) refuse instead and store nothing. A single review that name-drops a couple
  // of other shows stays on the old path.
  if (ends.length < 2) {
    const counts = new Map();
    for (const x of flatMentions(str, defs)) if (x.key !== targetKey) counts.set(x.key, (counts.get(x.key) || 0) + 1);
    const reviewedElsewhere = [...counts.values()].filter((n) => n >= MIN_TITLE_MENTIONS).length;
    if (reviewedElsewhere >= FLAT_UNSPLITTABLE_OTHERS) {
      return { action: 'refuse', text: null, reason: 'unsplittable-column', sectionCount: sections.length };
    }
    return null;
  }

  // A section's owner must be named at least MIN_TITLE_MENTIONS times in it AND be the only show named in its
  // opening window: the newline path has both rules (openers must name exactly one show), and without them a passing
  // reference wins the section. Real case: the Washington Post 5-show column of 2026-10, where "Charlie and the
  // Chocolate Factory" (named once, as a Roald Dahl aside) took ownership of the section reviewing "Giant".
  const owners = sections.map((rawSec, secIdx) => {
    const sec = flatSectionBody(rawSec, defs, secIdx); // BRO-9027: the roundup lead-in and the lead review's standfirst are not the owner's text
    const found = flatMentions(sec, defs);
    const counts = new Map();
    for (const x of found) counts.set(x.key, (counts.get(x.key) || 0) + 1);
    const window = found.filter((x) => x.pos <= FLAT_OWNER_CHARS).sort((a, b) => a.pos - b.pos);
    const distinct = new Set(window.map((x) => x.key));
    if (distinct.size !== 1) return null;
    const key = window[0].key;
    if ((counts.get(key) || 0) >= MIN_TITLE_MENTIONS) return key;
    // BRO-6880: a short closing capsule names its show once (the real 10-23 column's Imaginary Invalid capsule).
    // One mention owns the section only when no other show is named in it AND the show is the first quoted title of
    // the section: the Charlie and the Chocolate Factory aside sits in a section whose first quoted title is
    // "Giant" (a one-word title the matcher does not count), so it still owns nothing.
    if (counts.size !== 1) return null;
    const firstQuoted = sec.match(/[“"]([^”"]{2,120}?)[,.]?[”"]/);
    const def = defs.find((d) => d.key === key);
    const qWords = firstQuoted && (flatTitleWords(firstQuoted[1]) || (def && def.quotedOnly ? (flatOneWordTitle(firstQuoted[1]) && [flatOneWordTitle(firstQuoted[1])]) : null));
    const sig = qWords && qWords.join(' ').toLowerCase();
    return sig && def && def.variants.some((v) => v.join(' ').toLowerCase() === sig) ? key : null;
  });
  const mine = owners.map((o, i) => (o === targetKey ? i : -1)).filter((i) => i >= 0);
  if (mine.length === 0) return { action: 'refuse', text: null, reason: 'show-not-found', sectionCount: sections.length };
  if (mine.length > 1) return { action: 'refuse', text: null, reason: 'ambiguous', sectionCount: sections.length };
  const kept = splitSentences(flatSectionBody(sections[mine[0]], defs, mine[0]))
    .filter((s) => !flatMentions(s, defs).some((x) => x.key !== targetKey))
    .filter((s) => /[A-Za-z]{2}/.test(s)); // a previous section's footer can leave a ". " shard at the head
  const out = kept.join(' ');
  if (wordCount(out) < MIN_TARGET_WORDS) return { action: 'refuse', text: null, reason: 'too-short', sectionCount: sections.length };
  if (countOtherCriticAttributions(out) >= 1) return { action: 'refuse', text: null, reason: 'roundup', sectionCount: sections.length };
  return { action: 'isolated', text: out, sectionCount: sections.length, flat: true };
}


/** BRO-9027 read-only diagnostic: how the flat path splits a page and who owns each section (keys and offsets only). */
function flatSectionReport(text, showTitle, { aliases = [], knownTitles = [] } = {}) {
  const str = String(text || '');
  const ends = []; let m; SECTION_FOOTER.lastIndex = 0;
  while ((m = SECTION_FOOTER.exec(str)) !== null) ends.push(m.index + m[0].length);
  const secs = []; let start = 0;
  for (const e of ends) { secs.push(str.slice(start, e).trim()); start = e; }
  const tail = str.slice(start).trim();
  if (tail) { if (secs.length) secs[secs.length - 1] += ` ${tail}`; else secs.push(tail); }
  const targetKey = norm(showTitle);
  const tv = [showTitle, ...aliases].map(flatTitleWords).filter(Boolean);
  const defs = [{ key: targetKey, variants: tv }];
  const seen = new Set([targetKey]);
  const tSig = new Set(tv.map((v) => v.join(' ').toLowerCase()));
  for (const t of knownTitles) {
    const key = norm(t); const w = flatTitleWords(t);
    if (!key || seen.has(key)) continue;
    if (w) { seen.add(key); defs.push({ key, variants: [w] }); continue; }
    const one = flatOneWordTitle(t); // same one-word quoted-only siblings the isolator uses
    if (one && !tSig.has(one.toLowerCase())) { seen.add(key); defs.push({ key, variants: [[one]], quotedOnly: true }); }
  }
  return { footers: ends.length, targetVariants: tv.map((v) => v.join(' ')), sections: secs.map((rawSec, secIdx) => {
    const sec = flatSectionBody(rawSec, defs, secIdx); // the same body the owner check reads
    const found = flatMentions(sec, defs); const counts = {};
    for (const x of found) counts[x.key] = (counts[x.key] || 0) + 1;
    // BRO-9027: where the target sits (all offsets), a 60-char snippet at its first mention, and the section's first
    // quoted title, so a window miss can be told from a title-spelling miss.
    const mine = found.filter((x) => x.key === targetKey).map((x) => x.pos);
    const at = mine.length ? mine[0] : -1;
    const q1 = sec.match(/[\u201c"\u2018']([^\u201d"\u2019']{2,60})[\u201d"\u2019']/);
    const oneWord = tv.length ? null : sec.search(new RegExp(`[\u201c"\u2018']${escapeRe(String(showTitle))}[,.]?[\u201d"\u2019']`));
    const introM = ROUNDUP_INTRO.exec(rawSec);
    const introKeys = introM ? flatMentions(introM[0], defs).map((x) => x.key) : null;
    return { headCodes: Array.from(String(rawSec).slice(0, 10), (c) => c.charCodeAt(0).toString(16)).join(' '), introLen: introM ? introM[0].length : 0, introKeys, words: wordCount(sec), head: sec.slice(0, 50).replace(/\s+/g, ' '), counts, targetAt: mine.slice(0, 8), firstQuoted: q1 ? q1[1] : null,
      quotedOneWordAt: oneWord, snippet: at >= 0 ? sec.slice(Math.max(0, at - 30), at + 30).replace(/\s+/g, ' ') : null,
      window: found.filter((x) => x.pos <= FLAT_OWNER_CHARS).sort((a, b) => a.pos - b.pos).map((x) => `${x.key}@${x.pos}`) };
  }) };
}

// ---------------------------------------------------------------------------------------------------------------
// When the isolation runs (BRO-6880 v2). Title-based sectioning is a heuristic: run over every stored Washington Post
// text it cut or refused ~70 of 393 single-show reviews (everyday-word titles open fake sections). So it never runs on
// the write path. It runs only when all of these hold, i.e. on a page that would otherwise be thrown away:
//   1. the page is on a column host;
//   2. the content verifier REJECTED it as a multi-show page (not as a quote roundup, which stays refused);
//   3. the page names two or more other New York shows opening within the same weeks (the lane's column detector,
//      measured on the stored Washington Post corpus);
//   4. the extractor finds a section owned by this show alone.
// The caller then re-verifies the section and stores it only if that verdict passes.

// Verdict text (issues + reasoning) that says the page covers several shows.
const MULTI_SHOW_VERDICT_RE = /\bmulti[- ]?show\b|\bround[- ]?up\b|\b(?:multiple|several|various|two|three|four|five|six)\s+(?:different\s+|other\s+|separate\s+)?(?:shows|productions|plays|musicals)\b|\bother shows\b/i;
// A page built from OTHER critics' verdicts is a true roundup: no section of it is this critic's review.
// Bare "aggregation" is NOT enough: the real Imaginary Invalid verdict called the column a "multi-show
// roundup/aggregation" that "aggregates brief reviews of several Broadway productions" (the critic's own reviews).
const QUOTE_ROUNDUP_VERDICT_RE = /\b(?:other|multiple|several|various|different)\s+critics\b|\bcritics['’]\s+(?:quotes|opinions|reviews|verdicts|assessments)\b|\bpull[- ]?quotes?\b|\breview aggregator\b|\bcompilation of\b[^.|]*\bquotes\b/i;

/** The verifier rejected this page because it covers several shows (and not because it quotes other critics). */
function isMultiShowRejection(cv) {
  if (!cv || cv.isValid !== false) return false;
  const said = [...(Array.isArray(cv.issues) ? cv.issues : []), cv.reasoning || ''].join(' | ');
  return MULTI_SHOW_VERDICT_RE.test(said) && !QUOTE_ROUNDUP_VERDICT_RE.test(said);
}

/**
 * This show's section of a critic column the verifier rejected as a multi-show page.
 * @param {{url:string, text:string, show:{id?:string,title:string,openingDate?:string}, allShows:object[],
 *          verdict:object, aliases?:string[]}} args
 * @returns {{ isolated: true, text: string, sectionCount?: number } | { isolated: false, reason: string }}
 *   isolated:false = keep the verifier's rejection; reason says which precondition did not hold.
 */
function columnSectionAfterRoundupRejection({ url, text, show, allShows = [], verdict, aliases = [] } = {}) {
  if (!text || !show || !show.title) return { isolated: false, reason: 'no-text' };
  if (!isColumnPostUrl(url)) return { isolated: false, reason: 'not-column-host' };
  if (!isMultiShowRejection(verdict)) return { isolated: false, reason: 'not-multi-show-rejection' };
  // Lazy: lane-guards pulls in review-guards and roundup-digest, which this module must not load at require time.
  const lane = require('./opening-night-lane/lane-guards');
  if (!lane.multiShowColumnReason({ url, fullText: text }, lane.nearbyShowTitles(show, allShows))) {
    return { isolated: false, reason: 'not-a-column' };
  }
  const knownTitles = [...new Set(allShows.map((s) => s && s.title).filter(Boolean))];
  const r = isolateColumnSection(text, show.title, { aliases, knownTitles });
  if (r.action !== 'isolated' || !r.text) return { isolated: false, reason: r.reason || 'no-sections' };
  return { isolated: true, text: r.text, sectionCount: r.sectionCount };
}

/**
 * Score-time section for a stored critic column (BRO-7877): the scorer reads only this show's section.
 * Known titles are the New York shows opening within the lane's column window, as the store-time path uses, so
 * everyday-word titles from other years ("People", "Summer") cannot open a section.
 * @param {{url:string, text:string, show:{id?:string,title:string,openingDate?:string}, allShows?:object[], aliases?:string[]}} args
 * @returns {{ isolated: true, text: string, sectionCount?: number } | { isolated: false, reason: string }}
 */
function scoreTimeColumnSection({ url, text, show, allShows = [], aliases = [] } = {}) {
  if (!text || !show || !show.title) return { isolated: false, reason: 'no-text' };
  let host = '';
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { return { isolated: false, reason: 'not-column-host' }; }
  if (!SCORE_COLUMN_HOSTS.some((re) => re.test(host))) return { isolated: false, reason: 'not-column-host' };
  const lane = require('./opening-night-lane/lane-guards');
  const knownTitles = lane.nearbyShowTitles(show, allShows, { raw: true });
  if (!knownTitles.length) return { isolated: false, reason: 'no-nearby-shows' };
  const r = isolateColumnSection(text, show.title, { aliases, knownTitles, colonTails: true });
  if (r.action !== 'isolated' || !r.text) return { isolated: false, reason: r.reason || r.action };
  if ((r.sectionCount || 0) < MIN_SCORE_COLUMN_SECTIONS) return { isolated: false, reason: 'fewer-than-three-sections' };
  // A real column section is a review. A kept caption or credit block (washpost cat-on-a-hot-tin-roof-2013 kept 95
  // words of credits; vulture waiting-for-godot-2013, one review of two plays in rep, kept a 138-word caption) is not:
  // score the whole page as before.
  const floor = r.flat && (r.sectionCount || 0) >= MIN_CAPSULE_SECTIONS ? MIN_SCORE_CAPSULE_WORDS : MIN_SCORE_SECTION_WORDS;
  if (wordCount(r.text) < floor) return { isolated: false, reason: 'section-too-short' };
  return { isolated: true, text: r.text, sectionCount: r.sectionCount };
}

module.exports = {
  COLUMN_POST_HOSTS, SCORE_COLUMN_HOSTS, MIN_SCORE_COLUMN_SECTIONS, scoreTimeColumnSection, knownTitleVariants, isColumnPostUrl, isolateColumnSection, countOtherCriticAttributions, isolateFlatColumnSection, splitSentences, flatSectionReport,
  isMultiShowRejection, columnSectionAfterRoundupRejection,
};
