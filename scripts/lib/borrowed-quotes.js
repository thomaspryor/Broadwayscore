'use strict';
/**
 * borrowed-quotes: does a displayed pull quote belong to another critic of the same show?
 *
 * The show check (pull-quote-show-check.js) asks whether a quote is about the show. A colleague's line is about the right
 * show, so it always passed, and one sentence stood under two critics on 93 shows (BRO-10449). The evidence is on disk:
 * the texts of the show's other reviews. Causes seen: a quote picked before the review's text was replaced by the right one,
 * a roundup site that gave two critics the same excerpt, a scanned print page that holds the neighbouring column.
 *
 * One article stored under two credits is not decided here: that is a review counted twice (BRO-10367).
 *
 * Pure (CLAUDE.md §15): no I/O.
 */
const { otherCriticsBlockStart, stripOtherCriticsBlock, words } = require('./other-critics-block');

const MIN_BODY = 300;
const KEY = 70; // characters of a quote that must match; the picker may have trimmed or repaired its end
const NEAR = 160;

const bodies = new WeakMap();
/** The review's own words, flattened; '' when no real text is stored. */
function ownBody(d) {
  if (!d || typeof d !== 'object') return '';
  const hit = bodies.get(d);
  if (hit && hit.text === d.fullText) return hit.body;
  const text = typeof d.fullText === 'string' && d.fullText.length >= MIN_BODY ? d.fullText : '';
  const body = text ? ` ${words(stripOtherCriticsBlock(text, d.outletId))} ` : '';
  bodies.set(d, { text: d.fullText, body });
  return body;
}

/**
 * The words looked for: the longest stretch of the quote without an ellipsis, as an excerpt may skip a sentence. A long
 * title at its start is passed over: every review of For Black Boys Who Have Considered Suicide... opens a line with it.
 */
function quoteKey(q, title) {
  const long = String(q || '').split(/\.{3,}|…|\[[^\]]*\]/).map(words).reduce((a, b) => (b.length > a.length ? b : a), '');
  const name = words(title);
  const rest = name.length >= 30 && long.startsWith(name) ? long.slice(name.length).trim() : long;
  return rest.slice(0, KEY).trim();
}
const holds = (d, key) => ownBody(d).includes(` ${key}`);

/** Does the critic's own part of the stored text hold the quote? */
const holdsQuote = (d, quote) => { const key = quoteKey(quote); return key.length > 0 && holds(d, key); };

const NOBODY = /^(?:|unknown|staff|uncredited|anonymous|n a)$/;
const names = new Map();
function critic(d) {
  const raw = (d && d.criticName) || '';
  if (!names.has(raw)) { const n = words(raw); names.set(raw, NOBODY.test(n) ? '' : n); }
  return names.get(raw);
}
const surname = (d) => critic(d).split(' ').pop();
const samePerson = (a, b) => !!critic(a) && !!critic(b) && (critic(a) === critic(b) || (surname(a) === surname(b) && critic(a)[0] === critic(b)[0]));

function shingles(body) {
  const w = body.trim().split(' ');
  const s = new Set();
  for (let i = 0; i + 6 < w.length; i += 1) s.add(w.slice(i, i + 7).join(' '));
  return s;
}
/** One article stored twice: most of the shorter text stands in the longer one. */
function sameArticle(a, b) {
  const [x, y] = [shingles(ownBody(a)), shingles(ownBody(b))];
  const small = x.size <= y.size ? x : y;
  const big = small === x ? y : x;
  if (!small.size) return false;
  let hit = 0;
  for (const s of small) if (big.has(s)) hit++;
  return hit / small.size > 0.5;
}

/** Does `inText` credit the line to `who`, close by? "..." Ben Brantley, New York Times */
function creditsLineTo(inText, key, name) {
  if (name.length < 4) return false;
  const body = ownBody(inText);
  const at = body.indexOf(` ${key}`);
  return at >= 0 && body.slice(Math.max(0, at - NEAR), at + key.length + NEAR).includes(` ${name} `);
}
/** The words around the quote when it stands unaltered in the critic's own part of the text, else ''. */
function verbatimNear(d, quote) {
  const text = typeof d.fullText === 'string' ? d.fullText : '';
  const raw = String(quote).trim();
  const at = raw.length >= 30 ? text.indexOf(raw) : -1;
  if (at < 0) return '';
  const strip = otherCriticsBlockStart(text, d.outletId);
  return strip >= 0 && at >= strip ? '' : ` ${words(text.slice(Math.max(0, at - NEAR - 40), at + raw.length + NEAR + 40))} `;
}
const fullName = (d) => (critic(d).includes(' ') ? critic(d) : '');

/** A page that quotes many reviewers ("Review Roundup: ...") holds everyone's lines and is the source of none. */
function isRoundupPage(d, others) {
  if (d.isRoundupArticle || /round-?up|broadwayworld\.com\/reviews\//i.test(d.url || '')) return true;
  const body = ownBody(d);
  const named = new Set(others.filter((o) => o !== d && !samePerson(o, d)).map(fullName).filter(Boolean));
  let n = 0;
  for (const name of named) if (body.includes(` ${name} `) && ++n >= 3) return true;
  return false;
}

/**
 * Who does the quote on `mine` belong to?
 * @param {string} quote
 * @param {object} mine the review record it is shown on
 * @param {object[]} others the other review records of the show that are on the site
 * @param {(d:object)=>boolean} [shownOn] is the same quote shown on that record too?
 * @param {string} [title] of the show
 * @returns {{verdict:'own'|'borrowed'|'unclear', rule:string, from?:object}} 'unclear' = shown on two critics and nothing on disk decides
 */
function quoteOwner(quote, mine, others, shownOn = () => false, title = '') {
  const key = quoteKey(quote, title);
  if (key.length < 25) return { verdict: 'own', rule: 'too-short' };
  // Nearly every quote stands word for word in its review, at the critic's own link, and no other name is near it.
  const near = mine.url ? verbatimNear(mine, quote) : '';
  if (near && !others.some((d) => d !== mine && (shownOn(d) || (fullName(d) && near.includes(` ${fullName(d)} `))))) return { verdict: 'own', rule: 'in-own-text' };
  const inMine = holds(mine, key);
  let unclear = null;
  for (const d of others) {
    if (d === mine || samePerson(mine, d) || (d.url && d.url === mine.url)) continue;
    const both = shownOn(d);
    // On a review stored without its byline a name near the line is most likely that byline.
    const credited = inMine && !!critic(mine) && creditsLineTo(mine, key, fullName(d));
    if (inMine && mine.url && !credited && !both) continue; // nothing below can apply: spares reading every other text
    if (!holds(d, key)) {
      if (both && !inMine) unclear = unclear || { verdict: 'unclear', rule: 'in-neither', from: d };
      continue;
    }
    if (!critic(d) || creditsLineTo(d, key, surname(mine)) || isRoundupPage(d, [...others, mine])) continue;
    if (credited) return { verdict: 'borrowed', rule: 'credited-to-them', from: d };
    if (ownBody(mine) && sameArticle(mine, d)) continue;
    if (!inMine) return { verdict: 'borrowed', rule: ownBody(mine) ? 'only-in-theirs' : 'theirs-no-own-text', from: d };
    // A scanned print page often holds the next column too; the page published at the critic's own link does not.
    if (d.url && !mine.url) return { verdict: 'borrowed', rule: 'print-scan', from: d };
    // Two pages at two links that both hold a stock line ("X is a triumph") each wrote it; two scans without a link do not say.
    if (both && !d.url && !mine.url) unclear = unclear || { verdict: 'unclear', rule: 'in-both', from: d };
  }
  return unclear || { verdict: 'own', rule: inMine ? 'in-own-text' : 'no-other-claim' };
}

const outletOf = (d) => d.outletId || '';
/** The record a live row was built from, by outlet, name and link. A row without a byline, or spelled otherwise, is matched by its link. */
function recordOf(row, files) {
  const outlet = files.filter((f) => !f.data.duplicateOf && (outletOf(f.data) === row.outletId || f.name.startsWith(`${row.outletId}--`)));
  const linked = (list) => list.find((f) => row.url && f.data.url === row.url);
  const named = outlet.filter((f) => critic(f.data) === critic(row));
  return linked(named) || named.find((f) => critic(row) || named.length === 1) || linked(outlet) || null;
}

/**
 * The rows of one show whose quote is another critic's, or stands under two critics with nothing to tell whose it is.
 * @param {(row:object)=>object|null} [recordFor] finds a row's record; a row carried over from an earlier run has it in that run's folder
 * @returns {Map<object, {verdict:string, rule:string, from:object, file:object}>} file = the row's own record: two critics of one outlet are easily mixed up
 */
function borrowedRows(rows, files, title, recordFor = (r) => recordOf(r, files)) {
  const out = new Map();
  const live = new Map();
  const fileOf = new Map();
  for (const r of rows) { const f = recordFor(r); if (f) { live.set(r, f.data); fileOf.set(r, f); } }
  if (live.size < 2) return out;
  const shown = new Map();
  for (const [r, d] of live) if (r.pullQuote) { const k = quoteKey(r.pullQuote, title); shown.set(k, (shown.get(k) || new Set()).add(d)); }
  const records = [...new Set(live.values())];
  for (const [r, d] of live) {
    if (!r.pullQuote) continue;
    const same = shown.get(quoteKey(r.pullQuote, title));
    const v = quoteOwner(r.pullQuote, d, records, (x) => same.has(x), title);
    if (v.verdict !== 'own') out.set(r, { ...v, file: fileOf.get(r) });
  }
  return out;
}

module.exports = { holdsQuote, quoteOwner, borrowedRows, recordOf, sameArticle, isRoundupPage, quoteKey };
