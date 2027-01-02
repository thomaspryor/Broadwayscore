'use strict';
/**
 * run-line-headings.js (BRO-10468): the billing line that opens each show's section in a multi-show column.
 * Three layouts, flattened onto one line by text extraction:
 *   Adrian Dimanlig:   "FLY, YOU FOOLS!Recent Cutbacks at SoHo PlayhouseThrough January 2 ..." (title in capitals)
 *   La Voce di New York: "Fly, You Fools! Through January 2, 2027 at SoHo Playhouse ( 15 Vandam Street ..."
 *   the same, run line last:  "Kramer/Fauci By JK Clarke", then a line of asterisk stars
 * All were left whole, filed under one show, and the other shows' pages said they had no reviews.
 */
const MONTH = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?';
const THROUGH_DATE = `(?:Extended through|Through|Thru|Closes)\\s+${MONTH}\\s+\\d{1,2}(?:,\\s*\\d{4})?`;
const RUN = `(?:${THROUGH_DATE}|Open[- ]run|Open[- ]ended|Closed)(?![a-z])`;
// Capitals title, then the company or house in mixed case. Only a billing sits between the two: no sentence end
// except in "St. Jean's", and no lowercase verb phrase longer than a billing line.
const CAPS_RE = new RegExp(`(?:^|(?<=[\\s.!?)]))([A-Z0-9][A-Z0-9’'‘&,:!?.\\-()É ]{2,90}?)\\s?(?=[A-Z][a-z]|\\d+[A-Z]\\d+ )((?:St\\.|Mt\\.|[^.!?\\n]){3,140}?)\\s?${RUN}`, 'g');
// "Through November 15 on Broadway at MTC’s Samuel J. Friedman Theatre (261 West": an initial's full stop is part of the house.
// The address bracket may be missing ("... at the Palace Theatre", then the stars on the next line): a line end before a star line closes it too.
const DATED_HOUSE_RE = new RegExp(`${THROUGH_DATE}\\s+(?:(?:on|off)[- ]Broadway\\s+)?at\\s+(?:the\\s+)?[A-Z](?:[^.(\\n]|(?<=\\b[A-Z])\\.|(?<=\\bSt)\\.){2,130}(?:\\(|(?=\\n\\s*[*/]))`, 'g');
// La Voce with its run line last: "Kramer/Fauci  By JK Clarke  ***/***** (three stars out of five)".
const STAR_LINE_RE = /\*{1,5}\s*½?\s*\/\s*\*{5}\s*\([^)\n]{0,40}\bstars?\b[^)\n]{0,20}\)/g;
const BYLINE_TAIL_RE = /\s*\bBy\s+(?:[A-Z][\w.’'-]*\s*){2,4}$/;
const TITLE_BACK_CHARS = 110;

/**
 * Every billing line, in text order: [{ at, end, title, tail }]. `title` is the printed title for the capitals
 * layout; for the other it is everything printed just before the run line (the title is its last words: `tail`).
 */
function findRunLineHeadings(text) {
  const t = String(text || '');
  const caps = [];
  let m;
  CAPS_RE.lastIndex = 0;
  while ((m = CAPS_RE.exec(t))) {
    if ((m[1].match(/[A-Z]/g) || []).length < 4) continue;
    caps.push({ at: m.index, end: m.index + m[0].length, title: m[1].trim(), tail: false });
  }
  const dated = [];
  DATED_HOUSE_RE.lastIndex = 0;
  while ((m = DATED_HOUSE_RE.exec(t))) {
    const from = Math.max(0, dated.length ? dated[dated.length - 1].end : 0, m.index - TITLE_BACK_CHARS);
    const before = t.slice(from, m.index).replace(/\s*\.?\s*$/, '');
    const line = before.slice(before.lastIndexOf('\n') + 1);
    const lead = line.length - line.trimStart().length;
    dated.push({ at: from + before.length - line.length + lead, end: m.index + m[0].length, title: line.trim(), tail: true });
  }
  const starred = [];
  STAR_LINE_RE.lastIndex = 0;
  while ((m = STAR_LINE_RE.exec(t))) {
    const from = Math.max(0, starred.length ? starred[starred.length - 1].end : 0, m.index - TITLE_BACK_CHARS);
    const before = t.slice(from, m.index).trimEnd();
    const named = before.replace(BYLINE_TAIL_RE, '').replace(/\s*\.?\s*$/, '');
    const line = named.slice(named.lastIndexOf('\n') + 1);
    const lead = line.length - line.trimStart().length;
    starred.push({ at: from + named.length - line.length + lead, end: m.index + m[0].length, title: line.trim(), tail: true, bylined: BYLINE_TAIL_RE.test(before) });
  }
  // The stars open the section only when a byline, and never the run line, stands between them and the title.
  if (starred.length >= 2 && starred.every((h) => h.bylined)) return starred;
  // One layout per article.
  const out = dated.length >= 2 ? dated : caps;
  return out.length >= 2 ? out : [];
}

/**
 * Where each heading's section text runs. Billing lines printed back to back share the section below them
 * ("FLY, YOU FOOLS!... KEVIN!!!!!... Playing in repertoire are ..."): each gets the whole shared text.
 */
function runLineSpans(text, heads) {
  const t = String(text || '');
  return heads.map((h, i) => {
    let first = i;
    while (first > 0 && !/[a-z]{2}/i.test(t.slice(heads[first - 1].end, heads[first].at))) first--;
    let last = i;
    while (last + 1 < heads.length && !/[a-z]{2}/i.test(t.slice(heads[last].end, heads[last + 1].at))) last++;
    return { start: heads[first].at, end: last + 1 < heads.length ? heads[last + 1].at : t.length };
  });
}

module.exports = { findRunLineHeadings, runLineSpans };
