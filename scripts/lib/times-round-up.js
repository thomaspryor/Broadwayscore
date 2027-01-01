// BRO-10226: Sunday Times theatre round-ups print several shows on one page.
// Each item opens with "<Show> <Venue>, London XX ★★★" and ends with its
// writer's initials, so the page byline and another item's sentences are not
// this show's. A following show with no star row of its own starts a new item,
// so an item stops at the FIRST initials.
'use strict';

const { headingRows, rowIsForShow } = require('./multi-verdict-sections');

const HOST_RE = /^(?:www\.)?thetimes\.(?:co\.uk|com)$/i;
// An item ends with initials, or now and then the writer's full name.
const SIGN_OFF_RE = /[.!?…’”"')][ \t]+([A-Z]{2,3})[ \t]*$/;
// Below this an "item" is headings, not a review.
const MIN_BODY_CHARS = 200;
// Sunday Times theatre writers, by the initials they sign with.
const CRITICS = ['Patricia Nicol', 'Maxie Szalwinska', 'David Jays', 'Jane Edwardes', 'Thomas W Hodgkinson', 'Christopher Hart', 'David Dougill'];
const initialsOf = (name) => String(name || '').split(/\s+/).map((w) => w.charAt(0).toUpperCase()).join('');

/** True when the text's last line is signed with initials or a known writer's name (a cut round-up item). */
function endsSignedOff(text) {
  return !!signOff(String(text || '').trim().split('\n').pop() || '');
}

/** The one critic these initials name, among the page byline and known writers. */
function criticForInitials(initials, pageCritic) {
  // "Thomas W. Hodgkinson" and "Thomas W Hodgkinson" are one writer; the known spelling wins.
  const byKey = new Map([pageCritic, ...CRITICS].filter((n) => n && initialsOf(n) === initials).map((n) => [n.replace(/\./g, '').toLowerCase(), n]));
  return byKey.size === 1 ? [...byKey.values()][0] : null;
}

/** The writer a line signs off with: { initials, name } (name when written in full), or null. */
function signOff(line) {
  const m = line.match(SIGN_OFF_RE);
  if (m) return { initials: m[1], name: null };
  const name = CRITICS.find((n) => line.trimEnd().endsWith(` ${n}`));
  return name ? { initials: initialsOf(name), name } : null;
}

/** True when the nearest non-blank line before or after `at` is another heading row (stacked headings). */
function stacked(lines, rowLines, at) {
  return [-1, 1].some((step) => {
    let i = at + step;
    while (i >= 0 && i < lines.length && !lines[i].trim()) i += step;
    return rowLines.has(i);
  });
}

/**
 * This show's item of a round-up page, or null (the caller then keeps the page
 * as is): not a round-up, no heading row for this show, headings printed in one
 * block ahead of the reviews, or no signed item under the heading.
 * @returns {null|{text:string, initials:string, name:string|null}}
 */
function timesRoundUpItem(url, text, showTitle) {
  let host = '';
  try { host = new URL(url).hostname; } catch { return null; }
  if (!HOST_RE.test(host) || !text || !showTitle) return null;
  const lines = String(text).split('\n');
  const rows = headingRows(lines);
  if (new Set(rows.map((r) => r.name)).size < 2) return null;
  const own = rows.filter((r) => rowIsForShow(r.name, showTitle));
  if (own.length !== 1) return null; // absent or ambiguous: never guess
  const start = own[0].line;
  const rowLines = new Set(rows.map((r) => r.line));
  if (stacked(lines, rowLines, start)) return null;
  for (let i = start + 1; i < lines.length && !rowLines.has(i); i++) {
    const signed = signOff(lines[i]);
    if (!signed) continue;
    if (lines.slice(start + 1, i + 1).join(' ').trim().length < MIN_BODY_CHARS) return null;
    return { text: lines.slice(start, i + 1).join('\n').trim(), ...signed };
  }
  return null;
}

module.exports = { timesRoundUpItem, criticForInitials, endsSignedOff, signOff };
