// BRO-10226: Sunday Times theatre round-ups print several shows on one page.
// Each item opens with "<Show> <Venue>, London XX ★★★" and ends with its
// writer's initials, so the page byline and another item's sentences are not
// this show's. A following show with no star row of its own starts a new item,
// so an item stops at the FIRST initials.
'use strict';

const { headingRows, rowIsForShow } = require('./multi-verdict-sections');

const HOST_RE = /^(?:www\.)?thetimes\.(?:co\.uk|com)$/i;
const INITIALS_RE = /[.!?…’”"')][ \t]+([A-Z]{2,3})[ \t]*$/;
// Sunday Times theatre writers, by the initials they sign with.
const CRITICS = ['Patricia Nicol', 'Maxie Szalwinska', 'David Jays', 'Jane Edwardes', 'Thomas W Hodgkinson', 'Christopher Hart'];
const initialsOf = (name) => String(name || '').split(/\s+/).map((w) => w.charAt(0).toUpperCase()).join('');

/** The one critic these initials name, among the page byline and known writers. */
function criticForInitials(initials, pageCritic) {
  const hits = [...new Set([pageCritic, ...CRITICS].filter((n) => n && initialsOf(n) === initials))];
  return hits.length === 1 ? hits[0] : null;
}

/**
 * This show's item of a round-up page, or null when the page is not one or the
 * show has no heading row of its own (the caller then keeps the page as is).
 * @returns {null|{text:string, initials:string|null, criticName:string|null}}
 *   criticName null: no initials, keep the page byline. 'Unknown': initials
 *   that name nobody we know (never the page byline, it is another item's).
 */
function timesRoundUpItem(url, text, showTitle, pageCritic) {
  let host = '';
  try { host = new URL(url).hostname; } catch { return null; }
  if (!HOST_RE.test(host) || !text || !showTitle) return null;
  const lines = String(text).split('\n');
  const rows = headingRows(lines);
  if (new Set(rows.map((r) => r.name)).size < 2) return null;
  const own = rows.filter((r) => rowIsForShow(r.name, showTitle));
  if (own.length !== 1) return null; // absent or ambiguous: never guess
  const start = own[0].line;
  const next = rows.find((r) => r.line > start);
  let end = next ? next.line : lines.length;
  let initials = null;
  for (let i = start + 1; i < end; i++) {
    const m = lines[i].match(INITIALS_RE);
    if (m) { initials = m[1]; end = i + 1; break; }
  }
  return {
    text: lines.slice(start, end).join('\n').trim(),
    initials,
    criticName: initials ? criticForInitials(initials, pageCritic) || 'Unknown' : null,
  };
}

module.exports = { timesRoundUpItem, criticForInitials };
