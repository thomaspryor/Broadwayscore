/**
 * Synopsis fact checks that go beyond "is this text shaped like a synopsis".
 *
 * Why this exists (BRO-4853, 2026-10-07): the Other Desert Cities revival went
 * live saying the play "originally won the Tony Award for Best Play revival".
 * That sentence is Show Score's producer-written blurb, copied verbatim by
 * scrape-show-score-audience.js, and it is false: the 2011 production was a
 * new play, lost Best Play, and won one Tony (Featured Actress). The only gate
 * on that write path was "synopsis is empty", so nothing compared the claim to
 * our own awards data. A site-wide sweep the same day also found a Fela!
 * record holding the 1776 revival's text, a Great Society record holding the
 * Great Comet's Wikipedia lede, and five records holding a cookie banner.
 *
 * Two checks live here (pure functions, no I/O, per CLAUDE.md §15):
 *   1. checkAwardClaims: a "won Best X" / "Tony Award-winning Best X" claim
 *      must match a win in awards.json for the show or its lineage.
 *   2. findSharedSentences: one long sentence appearing on shows with
 *      unrelated titles means a synopsis landed on the wrong show.
 * Page-chrome text (cookie banners) is rejected in synopsis-validation.js.
 */

const { SCRAPED_PAGE_CHROME_RE, detectRefusalPattern } = require('./synopsis-validation');
const { foldDiacritics } = require('./title-match');
const { isRejectedSynopsis, tidySynopsisText } = require('./synopsis-source');

// Longest alternatives first so "Play Revival" is not read as plain "Play".
const CATEGORY_SRC =
  '(Revival of a (?:Play|Musical)|(?:Play|Musical) Revival|New Play|New Musical|Play|Musical)';

// "won the Tony Award for Best Play revival", "winner of ... Best Musical".
const WON_CLAIM_RE = new RegExp(
  '\\b(?:won|wins|winner of|awarded|win for)\\b([^.]{0,80}?)\\bBest ' + CATEGORY_SRC + '\\b',
  'ig'
);
// "This Tony Award-winning Best Musical ...".
const WINNING_CLAIM_RE = new RegExp(
  '\\bTony(?: Award)?[®™]?[\\s\\u2013-]+winning Best ' + CATEGORY_SRC + '\\b',
  'ig'
);

const BEST_CATEGORY_RE = new RegExp('\\bBest ' + CATEGORY_SRC + '\\b', 'ig');
const OTHER_BODY_OR_NOMINATION_RE =
  /nominat|\b(?:Olivier|Grammy|Drama Desk|Obie|Pulitzer|Lortel|Emmy|Oscar|Academy Award)/i;

/**
 * Sentence split that does not break on initials or common abbreviations
 * ("Jeffrey L. Page", "St. James Theatre", "Mr. Wilde").
 * @param {string} text
 * @returns {string[]}
 */
function splitSentences(text) {
  return String(text || '').split(/(?<=[.!?])(?<!\b[A-Z]\.)(?<!\b(?:St|Mr|Mrs|Ms|Dr|Jr|Sr|vs)\.)\s+/);
}

/**
 * Cut `text` to at most `max` characters at the last sentence end, so the
 * result still passes isValidSynopsis (a hard cut ends mid-word and is
 * rejected as truncated). Falls back to a word boundary plus an ellipsis.
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
function truncateAtSentence(text, max) {
  const t = String(text || '').trim();
  if (t.length <= max) return t;
  const window = t.slice(0, max);
  const ends = [...window.matchAll(/[.!?]["”')\]]?(?=\s|$)/g)].filter(
    (e) => !/\b(?:[A-Z]|St|Mr|Mrs|Ms|Dr|Jr|Sr)$/.test(window.slice(0, e.index))
  );
  const last = ends.length ? ends[ends.length - 1] : null;
  if (last && last.index + last[0].length >= max * 0.4) return window.slice(0, last.index + last[0].length);
  return window.replace(/\s+\S*$/, '').replace(/[,;:\s]+$/, '') + '...';
}

function normalizeCategory(raw) {
  const c = String(raw || '')
    .toLowerCase()
    .replace(/^best\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (c === 'play revival') return 'revival of a play';
  if (c === 'musical revival') return 'revival of a musical';
  if (c === 'new play') return 'play';
  if (c === 'new musical') return 'musical';
  return c;
}

/**
 * Tony category-win claims made in a synopsis. Only sentences that mention
 * Tony are read, and "won ... nominated ... Best X" is skipped (a nomination
 * is not a win claim).
 * @param {string} text
 * @returns {{ category: string, sentence: string }[]}
 */
function extractTonyCategoryClaims(text) {
  if (!text || typeof text !== 'string') return [];
  const out = [];
  for (const sentence of splitSentences(text)) {
    if (!/\bTony/i.test(sentence)) continue;
    let m;
    WON_CLAIM_RE.lastIndex = 0;
    while ((m = WON_CLAIM_RE.exec(sentence))) {
      // The win must be a Tony one: "won the Grammy for Best Musical Theater
      // Album ... 12 Tony nominations" has Tony in the sentence but not here.
      if (!/\bTony/i.test(m[1]) || /nominat/i.test(m[1])) continue;
      // Every "Best X" after the verb, until the sentence turns to nominations
      // or another award body ("won Tony Awards for Best Play and Best
      // Revival of a Musical" is two claims).
      const tail = sentence.slice(m.index).split(OTHER_BODY_OR_NOMINATION_RE)[0];
      const seen = new Set();
      let c;
      BEST_CATEGORY_RE.lastIndex = 0;
      while ((c = BEST_CATEGORY_RE.exec(tail))) {
        const category = normalizeCategory(c[1]);
        if (seen.has(category)) continue;
        seen.add(category);
        out.push({ category, sentence: sentence.trim() });
      }
    }
    WINNING_CLAIM_RE.lastIndex = 0;
    while ((m = WINNING_CLAIM_RE.exec(sentence))) {
      out.push({ category: normalizeCategory(m[1]), sentence: sentence.trim() });
    }
  }
  return out;
}

/**
 * The show plus everything whose awards it may legitimately cite: earlier
 * productions (originalProductionId chain) and a tour's Broadway parent.
 * @param {{ id: string, originalProductionId?: string, tourOf?: string }} show
 * @param {Record<string, any>} showsById
 * @returns {string[]}
 */
function lineageIds(show, showsById) {
  const ids = [];
  let cur = show;
  for (let i = 0; cur && i < 6; i++) {
    if (ids.includes(cur.id)) break;
    ids.push(cur.id);
    const next = cur.originalProductionId || cur.tourOf;
    cur = next ? showsById[next] : null;
    if (!cur && next && !ids.includes(next)) ids.push(next);
  }
  return ids;
}

/**
 * Compare a synopsis's Tony category-win claims to awards.json.
 *  - unsupported: some show in the lineage has Tony data and none of its wins
 *    match the claimed category. This is the Other Desert Cities shape.
 *  - unverifiable: no show in the lineage has Tony data, so we cannot judge.
 * @param {{ id: string, synopsis?: string }} show
 * @param {{ awardsByShow: Record<string, any>, showsById: Record<string, any> }} ctx
 * @returns {{ unsupported: object[], unverifiable: object[] }}
 */
function checkAwardClaims(show, ctx) {
  const result = { unsupported: [], unverifiable: [] };
  const claims = extractTonyCategoryClaims(show && show.synopsis);
  if (claims.length === 0) return result;
  const lineage = lineageIds(show, ctx.showsById || {});
  const tonyEntries = lineage
    .map((id) => ctx.awardsByShow && ctx.awardsByShow[id] && ctx.awardsByShow[id].tony)
    .filter(Boolean);
  const wins = new Set(tonyEntries.flatMap((t) => (t.wins || []).map(normalizeCategory)));
  // Pre-1994 the single "Best Revival" award covered plays and musicals.
  if (wins.has('revival')) {
    wins.add('revival of a play');
    wins.add('revival of a musical');
  }
  for (const claim of claims) {
    if (tonyEntries.length === 0) {
      result.unverifiable.push(claim);
    } else if (!wins.has(claim.category)) {
      result.unsupported.push({ ...claim, actualWins: [...wins] });
    }
  }
  return result;
}

// Fold accents BEFORE stripping non-alphanumerics ("Les Misérables" must not shred).
const titleKey = (t) => foldDiacritics(String(t || '')).toLowerCase().replace(/[^a-z0-9]/g, '');

// Related productions legitimately share copy: reruns, tours, "Both Parts" vs
// "One Part". Related = linked by originalProductionId/tourOf, or one
// normalized title contains the other.
function related(a, b) {
  if (a.originalProductionId === b.id || b.originalProductionId === a.id) return true;
  if (a.tourOf === b.id || b.tourOf === a.id) return true;
  const ta = titleKey(a.title);
  const tb = titleKey(b.title);
  if (ta === tb) return true;
  // Containment ("Both Parts" vs the base title) only counts for titles long
  // enough that a short name like "Six" cannot swallow unrelated ones.
  const [short, long] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
  return short.length >= 8 && long.includes(short);
}

/**
 * Sentences of at least `minLen` characters that appear in the synopses of two
 * or more shows that are not related. Page chrome is ignored (the validator
 * handles it). A hit means one of the shows carries another show's text.
 * @param {{ id: string, title: string, synopsis?: string }[]} shows
 * @param {{ minLen?: number }} [opts]
 * @returns {{ sentence: string, ids: string[] }[]}
 */
function findSharedSentences(shows, opts = {}) {
  const minLen = opts.minLen || 80;
  const bySentence = new Map();
  for (const s of shows) {
    if (!s.synopsis) continue;
    const seen = new Set();
    for (const raw of splitSentences(s.synopsis)) {
      const key = raw.trim().toLowerCase().replace(/\s+/g, ' ');
      if (key.length < minLen || seen.has(key) || SCRAPED_PAGE_CHROME_RE.test(key)) continue;
      seen.add(key);
      if (!bySentence.has(key)) bySentence.set(key, { sentence: raw.trim(), shows: [] });
      bySentence.get(key).shows.push(s);
    }
  }
  const out = [];
  for (const { sentence, shows: group } of bySentence.values()) {
    if (group.length < 2) continue;
    const unrelated = group.some((a, i) => group.slice(i + 1).some((b) => !related(a, b)));
    if (unrelated) out.push({ sentence, ids: group.map((g) => g.id) });
  }
  return out;
}

// Wikipedia ledes: "<Subject> is a 2023 stage musical ...", "<Subject> is a
// tragedy written by ...". Only a work-noun right after "is a/an/the" counts, so
// character openers ("Lydia Deetz is a ...") never match.
// People count too: "Richard Greenberg (1958-2025) was an American playwright"
// is a biography that landed in the synopsis field, not a synopsis.
const WIKI_LEDE_RE =
  /^\*?([^.!?]{2,90}?)\*?\s+(?:is|was)\s+(?:an?|the)\s+(?:[\w'’,-]+\s+){0,5}?(?:musical|play|stage play|tragedy|comedy|drama|film|novel|opera|operetta|ballet|revue|monologue|television|series|book|playwright|actor|actress|director|screenwriter|composer|lyricist|filmmaker|author|comedian|singer)\b/i;

// Lede subjects that name the right work under a different spelling.
const LEDE_MISMATCH_ALLOW = new Set([
  'king-richard-iii-1979', // "The Tragedy of Richard the Third": the right play, other spelling
  'long-days-journey-into-night-2016', // opens on stage directions, still the right play
]);

// "is a playwright", "is a film actor", "is the musical director": a job straight after the article, with
// nothing between that names a work ("is a musical by composer X", "is an actor-musician musical").
const JOB_RE =
  /^\*?\s+is\s+(?:an?|the)\s+(?:(?!(?:by|with|about|from|of|for|in|on|and|based|written|that|who)\s)[\w'’,-]+\s+){0,5}?(?:playwright|actor|actress|director|screenwriter|composer|lyricist|filmmaker|author|comedian|singer(?:-songwriter)?)(?![\w-])(?!\s+(?:musical|play|show|revue|drama|comedy)\b)/i;

/**
 * "In 1986 New York, Tony is a playwright who isn't writing" introduces a
 * character; "Richard Greenberg (1958-2025) was an American playwright" is a
 * biography. A character is in the present tense, has a setting in front or
 * goes by one name, and is not given a nationality ("Madonna is an American
 * singer"). A pronoun subject stays a biography.
 * @param {string} subject - the lede subject (WIKI_LEDE_RE group 1)
 * @param {string} synopsis
 * @returns {boolean}
 */
function introducesCharacter(subject, synopsis) {
  const rest = synopsis.slice(synopsis.indexOf(subject) + subject.length);
  if (!JOB_RE.test(rest) || /^\*?\s+is\s+(?:an?|the)\s+(?:[\w-]+\s+)?\p{Lu}/u.test(rest)) return false;
  const name = subject.split(',').pop().trim();
  if (/^(?:he|she|they)$/i.test(name)) return false;
  const hasSetting = /^(?:set\s+)?in\s+(?!addition\b)[^,]*,/i.test(subject.trim());
  return hasSetting || /^\p{Lu}[\p{L}'’-]*$/u.test(name);
}

const ACCESSIBILITY_RE = /\bwheelchair\b|\bhearing assist\b|\belevator access\b|\baccessible seating\b|\bada seating\b|\brestrooms\b|\bclosed captioning\b|\bassistive listening\b/i;

/**
 * What makes a text unusable as a synopsis whatever show it is on. validate-data.js
 * errors on each; the pending-plan check refuses a plan that would write one.
 * @param {string} text
 * @returns {string[]} problems, each completing "synopsis ..."
 */
function synopsisTextProblems(text) {
  const problems = [];
  if (ACCESSIBILITY_RE.test(text)) problems.push('contains accessibility text');
  if (text.length < 30) problems.push(`is very short (${text.length} chars)`);
  if (/,\s*$/.test(text)) problems.push('ends mid-sentence (trailing comma)');
  if (/\{\{|\}\}|\[\[|\]\]|\|\s*\w+\s*=/.test(text)) problems.push('contains wiki markup');
  if (/may refer to:/i.test(text.substring(0, 200))) problems.push('is a disambiguation page');
  // LLM refusals: 16 shipped to prod before 2026-07-14. Never inline a second regex here
  // (its false-positive history lives in synopsis-validation.js).
  if (detectRefusalPattern(text)) problems.push('is an LLM refusal, not a synopsis — delete it or write a real one');
  if (/^.{0,30}is a \d{4} American .* film/i.test(text)) problems.push('describes a film, not a stage show');
  if (/^Act [12I]/i.test(text) && /["\u201C\u201D][^"\u201C\u201D]+["\u201C\u201D]\s*[-–—]\s*/.test(text)) problems.push('is a song list, not a plot summary');
  // Cookie banner saved as the synopsis (BRO-4853).
  if (SCRAPED_PAGE_CHROME_RE.test(text)) problems.push('is scraped page chrome (cookie banner / JS notice)');
  return problems;
}

/**
 * A synopsis written as a Wikipedia lede about a DIFFERENT work than the show
 * ("Linda Vista" carrying Buena Vista Social Club's lede) is the wrong-article
 * signature of the legacy Wikipedia fetcher (BRO-4853). Returns the lede subject
 * when it shares no title with the show, else null.
 * @param {{ title?: string, synopsis?: string }} show
 * @returns {string | null}
 */
function ledeTitleMismatch(show) {
  if (show && LEDE_MISMATCH_ALLOW.has(show.id)) return null;
  const m = show && show.synopsis && show.synopsis.match(WIKI_LEDE_RE);
  if (!m) return null;
  // "It is a two-act play..." (The Woolgatherer): a pronoun subject names no other work.
  if (/^(?:it|this|that)$/i.test(m[1].trim())) return null;
  if (introducesCharacter(m[1], show.synopsis)) return null;
  const key = (t) => foldDiacritics(String(t || '')).toLowerCase().replace(/&/g, 'and').replace(/^(the|a|an)\s+/, '').replace(/[^a-z0-9]/g, '');
  const subject = key(m[1].replace(/\([^)]*\)/g, ''));
  const title = key(show.title);
  if (!subject || !title) return null;
  if (subject.includes(title) || title.includes(subject)) return null;
  if (subject.slice(0, 6) === title.slice(0, 6)) return null;
  // A setting can precede the work's name, e.g. "Set in England, Redcliffe
  // is a musical". Compare the final clause without hiding unrelated titles.
  const finalClause = key(m[1].split(',').pop());
  if (finalClause.length >= 6 && title.startsWith(finalClause)) return null;
  return m[1].trim();
}

/**
 * awards.json `shows` map, or {} when the file is absent (a stub-data cloud
 * session). With no awards data every claim is "unverifiable" and passes.
 * @returns {Record<string, any>}
 */
let awardsCache = null;
function loadAwardsByShow() {
  // Memoised: the gate runs once per show and awards.json is ~1.4 MB.
  if (awardsCache) return awardsCache;
  try {
    const p = require('path').join(__dirname, '../../data/awards.json');
    awardsCache = JSON.parse(require('fs').readFileSync(p, 'utf8')).shows || {};
  } catch {
    return {};
  }
  return awardsCache;
}

/**
 * Gate for any script that copies third-party blurb text (Show Score,
 * TodayTix, discovery feeds) into shows.json. Producer copy is marketing, not
 * a source of record: it must pass the shared shape checks AND not contradict
 * our awards data. A rejected candidate is left unwritten so a validated
 * source (Wikipedia enrichment, a human) can fill the field instead.
 * @param {object} show - the shows.json record being enriched
 * @param {string} candidate - the scraped text
 * @param {{ awardsByShow?: Record<string, any>, showsById: Record<string, any> }} ctx
 * @returns {{ ok: boolean, reason: string | null }}
 */
function gateScrapedSynopsis(show, candidate, ctx) {
  const { classifyBadSynopsis } = require('./synopsis-validation');
  // Judge the text setSynopsis will save, not the raw scrape: "by the&hellip;" only shows as cut once decoded.
  candidate = tidySynopsisText(candidate);
  const shape = classifyBadSynopsis({ title: show && show.title, synopsis: candidate, status: show && show.status });
  if (shape.bad) return { ok: false, reason: shape.reason };
  if (isRejectedSynopsis(show, candidate)) return { ok: false, reason: 'already found to be another show\'s text (BRO-10303)' };
  const probe = { ...show, synopsis: candidate };
  const lede = ledeTitleMismatch(probe);
  if (lede) return { ok: false, reason: `text is about "${lede.slice(0, 50)}", not this show` };
  // Same title, other author (Home Front 1985 got Warren Leight's play, BRO-5080).
  // ctx.checkAuthor:false for a page whose own identity already confirmed the production.
  if (!ctx || ctx.checkAuthor !== false) {
    const { synopsisAuthorMismatch } = require('./synopsis-validation');
    const author = synopsisAuthorMismatch(probe);
    if (author) return { ok: false, reason: `names ${author}, not in this row's credits` };
  }
  const awardsByShow = (ctx && ctx.awardsByShow) || loadAwardsByShow();
  const claims = checkAwardClaims(probe, { awardsByShow, showsById: (ctx && ctx.showsById) || {} });
  if (claims.unsupported.length > 0) {
    return { ok: false, reason: `unsupported award claim: ${claims.unsupported[0].sentence.slice(0, 80)}` };
  }
  return { ok: true, reason: null };
}

module.exports = {
  gateScrapedSynopsis,
  loadAwardsByShow,
  splitSentences,
  truncateAtSentence,
  ledeTitleMismatch,
  synopsisTextProblems,
  extractTonyCategoryClaims,
  lineageIds,
  checkAwardClaims,
  findSharedSentences,
  normalizeCategory,
};
