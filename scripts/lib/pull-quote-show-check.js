'use strict';
/**
 * pull-quote-show-check: is a displayed pull quote about the show it is displayed on?
 *
 * The word rules in pull-quote-other-show.js only see a quote that names another show's
 * performer or a column with a rating footer. A quote can be about another show and name
 * nobody ("Unfortunately, the play isn't any good", the Straight White Men half of a WSJ
 * column, shown on Head Over Heels), or come from an aggregator that attached the wrong
 * excerpt (NYC Theatre's Sunset Boulevard line on The Outsiders). A model reads those
 * reliably when it sees the show's facts and the lines around the quote, so
 * scripts/settle-pull-quote-shows.js asks it once per new quote.
 *
 * Two cheap models read every new quote; a stronger one reads what either of them doubts, and
 * a quote is refused only when it agrees. Measured on all 70,923 live quotes (Dec 31 2026): 883
 * doubted, 433 refused, 430 of those right when read by hand. One model alone, a split or no
 * answer leaves the quote as it is. Only the quote is refused, never the review.
 *
 * "garbled" (BRO-10449): scans of old London papers can hold two columns read straight across, and a quote picked from one
 * is about the right show and by the right critic, yet no sentence. It is refused like the others.
 *
 * Where the answer lives: a refused quote's hash goes on the review record
 * (pullQuoteOtherShow), which selectBestExcerpt reads, so every rebuild picks the next
 * candidate and the per-show row cache notices the change by itself.
 *
 * Pure (CLAUDE.md §15): no I/O.
 */
const crypto = require('crypto');
const { foldDiacritics } = require('./title-match');
const { decodeHtmlEntities } = require('./text-cleaning');
const { holdsQuote } = require('./borrowed-quotes');
const { quoteIsFromOtherCritics } = require('./other-critics-block');

const VERDICTS = Object.freeze(['this', 'other', 'furniture', 'garbled', 'unsure']);
const CONTEXT_BEFORE = 700;
const CONTEXT_AFTER = 250;

const words = (s) => foldDiacritics(decodeHtmlEntities(String(s || ''))).toLowerCase().replace(/['’‘`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Stable id of a quote's words: punctuation, case, quote marks and entities do not change it. */
function quoteHash(quote) {
  return crypto.createHash('sha1').update(words(quote)).digest('hex').slice(0, 12);
}

/** The lines around the quote in the record's body, or null when the quote is not in it. */
function quoteContext(quote, fullText) {
  if (typeof fullText !== 'string' || !fullText) return null;
  const flat = fullText.replace(/\s+/g, ' ');
  const norm = (t) => t.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
  const hay = norm(flat);
  const q = norm(String(quote || '').replace(/\s+/g, ' ').replace(/^[\s"“”'‘’]+|[\s"“”'‘’.!?…]+$/g, ''));
  let at = q.length >= 20 ? hay.indexOf(q) : -1;
  if (at < 0 && q.length > 60) at = hay.indexOf(q.slice(0, 45));
  if (at < 0) return null;
  return {
    before: flat.slice(Math.max(0, at - CONTEXT_BEFORE), at).trim(),
    after: flat.slice(at + q.length, at + q.length + CONTEXT_AFTER).trim(),
  };
}

const nameOf = (m) => (m && typeof m === 'object' ? m.name : m);

/** What the model is told about the show. */
function showFacts(show, id) {
  const s = show || {};
  const cast = (s.cast || []).map(nameOf).filter(Boolean).slice(0, 10).join(', ');
  const team = (s.creativeTeam || []).map((m) => (m && typeof m === 'object' ? `${m.name}${m.role ? ` (${m.role})` : ''}` : m)).filter(Boolean).slice(0, 6).join(', ');
  return [
    `${s.title || id} (${[s.type, s.venue, String(s.openingDate || '').slice(0, 4)].filter(Boolean).join(', ')})`,
    cast && `cast: ${cast}`,
    team && `team: ${team}`,
    s.synopsis && `about: ${String(s.synopsis).replace(/\s+/g, ' ').slice(0, 260)}`,
  ].filter(Boolean).join(' | ');
}

/**
 * @param {Array<{show:object, showId:string, quote:string, article?:string}>} items
 */
function buildPrompt(items) {
  const blocks = items.map((it, i) => {
    const ctx = quoteContext(it.quote, it.article);
    return `#${i + 1}\nSHOW: ${showFacts(it.show, it.showId)}\nQUOTE: ${String(it.quote).replace(/\s+/g, ' ')}\n`
      + (ctx ? `TEXT JUST BEFORE THE QUOTE: ${ctx.before || '(start of article)'}\nTEXT JUST AFTER: ${ctx.after || '(end of article)'}` : 'CONTEXT: none available');
  });
  return `Each item is a critic's sentence displayed on a theater show's web page. Decide whether the sentence is about THAT show.

Answers:
- "this": it is about this show, or could be. Comparing this show with another, naming an actor's earlier role, a generic line of praise, a line about the playwright, theme, songs or characters, or a line covering this show together with another all count as "this". Another production, cast or year of the same title is "this" too. Character names, plot points or performers missing from the facts given are NOT evidence against it: the facts are incomplete, and casts change.
- "other": the sentence is clearly judging or describing a DIFFERENT show, film or event. There must be positive evidence: it names another work as its subject, or names people, characters or a plot that belong to another work you can name, or the text just before it shows that the critic has moved on to another show there.
- "furniture": it is not the critic's review at all but website text (legal notice, cookie or newsletter prompt, ticket sales line, navigation, author biography) or page code.
- "garbled": a reader could not make sense of it, because lines from two newspaper columns were run together ("Damian Lewis is an expert at The play sprang out of Mamet's playing characters who put up close observation"), a sentence breaks off and a different one carries on, or many words are stuck together. This counts even when the words are about this show. An odd style, slang, a quote that starts or ends mid-sentence, "..." where words were left out, one typo or one missing space is NOT garbled.
- "unsure": you cannot tell.

When in doubt answer "this" or "unsure", never "other". For "other", name the show the sentence is really about.

${blocks.join('\n\n')}

Reply with only a JSON array, one object per item in order: [{"n":1,"answer":"this"},{"n":2,"answer":"other","about":"Name of the other show"}]`;
}

/** @returns {Array<{answer:string, about?:string}|null>|null} one slot per item; null when the reply cannot be read */
function parseReply(text, count) {
  const m = String(text || '').match(/\[[\s\S]*\]/);
  if (!m) return null;
  let arr;
  try { arr = JSON.parse(m[0]); } catch { return null; }
  if (!Array.isArray(arr)) return null;
  const out = new Array(count).fill(null);
  for (const r of arr) {
    const i = r && Number(r.n) - 1;
    if (!Number.isInteger(i) || i < 0 || i >= count || !VERDICTS.includes(r.answer)) continue;
    out[i] = { answer: r.answer, ...(typeof r.about === 'string' && r.about.trim() ? { about: r.about.trim().slice(0, 100) } : {}) };
  }
  return out;
}

const baseTitle = (t) => words(t).replace(/^(?:the|a|an) /, '');

/** The model named this very show as the "other" one: its answer contradicts itself. */
function namesSameShow(about, title) {
  const a = baseTitle(about);
  const t = baseTitle(title);
  return !!a && !!t && (a === t || ` ${a} `.includes(` ${t} `) || ` ${t} `.includes(` ${a} `));
}

const isBad = (v, title) => !!v && (v.answer === 'furniture' || v.answer === 'garbled' || (v.answer === 'other' && !!v.about && !namesSameShow(v.about, title)));

/**
 * @param {Array<object|null>} screens the cheap models' answers (null = no answer)
 * @param {object|null|undefined} judge the stronger model's answer; undefined = not asked yet
 * @param {boolean} [strict] a quote from a review that already had one refused: one model calling it garbled is enough. A text
 *   with mixed columns yields more mixed lines, and the judge let 1 in 4 of those through (BRO-10449). "Another show" still
 *   needs the judge: on 411 live replacements a single such vote was wrong 18 times.
 * @returns {'ok'|'judge'|'refuse'|'unanswered'} 'unanswered' is asked again on the next run
 */
function settle(screens, judge, title, strict = false) {
  if (strict && screens.some((v) => v && v.answer === 'garbled')) return 'refuse';
  if (screens.some((v) => isBad(v, title))) {
    if (judge === undefined) return 'judge';
    if (!judge) return 'unanswered';
    return isBad(judge, title) ? 'refuse' : 'ok';
  }
  return screens.every(Boolean) ? 'ok' : 'unanswered'; // 'ok' is never asked again, so every screen must have read it
}

/** One line of the ledger of quotes already asked about: a hash of show + words, never the words. */
const showHash = (showId, hash, length) => crypto.createHash('sha1').update(`${showId || ''}|${hash}`).digest('hex').slice(0, length);
function ledgerKey(showId, quote) {
  return showHash(showId, quoteHash(quote), 10);
}

/** "abc" = asked, fine; "abc x" = refused. A key on both kinds of line (a merge of two runs) counts as refused. */
function parseLedger(text) {
  const out = new Map();
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^([0-9a-f]{10})( x)?$/);
    if (m) out.set(m[1], out.get(m[1]) === 'refused' || m[2] ? 'refused' : 'ok');
  }
  return out;
}

/**
 * The refusal as stored on a review (pullQuoteOtherShow). It names the show it was made for: when the review is later
 * moved to the show it is really about, the same words are right there and the old refusal must not follow them.
 */
function refusalKey(quote, showId) {
  return showHash(showId, quoteHash(quote), 12);
}

/** The stored refusals the ledger knows for this show. The rest came along from another show and block a right quote. */
function currentRefusals(list, showId, ledger) {
  return list.filter((h) => ledger.get(String(h).slice(0, 10)) === 'refused' || ledger.get(showHash(showId, h, 10)) === 'refused');
}

const WHILE_ABSENT = ':absent';

/**
 * Has this quote been refused for this record? Read by selectBestExcerpt for every candidate. pullQuoteOtherShow: it is
 * about another show (entries of Dec 31 2026 are a bare quoteHash). pullQuoteOtherCritic: another critic of the same show
 * wrote it (borrowed-quotes.js, BRO-10449); marked WHILE_ABSENT when the line was not in this review's stored text, it
 * lapses once a repaired or newly fetched text holds it, and the comparison judges it afresh. A line from the strip of other reviews a page prints under its own needs no entry.
 */
function isRefusedQuote(quote, data) {
  if (!quote || !data) return false;
  const lists = [data.pullQuoteOtherShow, data.pullQuoteOtherCritic].filter((l) => Array.isArray(l) && l.length);
  if (lists.length) {
    const keys = [refusalKey(quote, data.showId), quoteHash(quote)];
    if (lists.some((l) => keys.some((k) => l.includes(k)))) return true;
    if (lists.some((l) => l.includes(keys[0] + WHILE_ABSENT)) && !holdsQuote(data, quote)) return true;
  }
  return quoteIsFromOtherCritics(quote, data.fullText, data.outletId);
}

module.exports = { quoteHash, quoteContext, showFacts, buildPrompt, parseReply, namesSameShow, isBad, settle, ledgerKey, parseLedger, refusalKey, currentRefusals, isRefusedQuote, WHILE_ABSENT, VERDICTS };
