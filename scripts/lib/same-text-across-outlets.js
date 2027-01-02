'use strict';
/**
 * One article counted twice because two outlets of one show carry it (BRO-10367, BRO-9183).
 *
 * The older passes in detect-syndicated-duplicates.js miss three shapes:
 *   - a copy buried in page clutter (an aggregator page 5-10x longer than the review), so Jaccard is tiny and the
 *     containment rule, which treats the SHORTER text as the copy, looks at the wrong side;
 *   - a cut-down or re-trimmed copy (half the sentences shared);
 *   - a copy with no byline, which a same-critic grouping never pairs up.
 *
 * Measure: the share of the shorter text's six-word runs found in the longer text. One article reads 0.48 and up, two
 * separate reviews of a show by one critic read 0.21 and below (measured for audit-syndicated-critic-pairs.js).
 * WHO may be hidden is not decided here: classifyCrossOutletPair() keeps its rule that two different named critics
 * with one text are a wrong-text case, which is reported elsewhere and never hidden.
 *
 * Pure: callers pass live records in and write the flags themselves.
 */
const { classifyCrossOutletPair, isPlaceholderCritic } = require('./cross-outlet-pair-policy');
const { getSyndicationPrimaries, SYNDICATION_PORTAL_OUTLETS } = require('./syndication-pairs');

const MIN_RUNS = 60;
const SAME_CRITIC_MIN = 0.5; // also the heal's floor (syndicated-duplicate-heal MIN_SIMILARITY)
const OTHER_MIN = 0.8; // no shared byline: near-identical only, same as NEAR_IDENTICAL

function normalizeWords(text) {
  return String(text || '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function sixWordRuns(text) {
  const words = normalizeWords(text).split(' ');
  const runs = new Set();
  for (let i = 0; i + 6 <= words.length; i++) runs.add(words.slice(i, i + 6).join(' '));
  return runs;
}

/** Share (0-1) of the shorter run set found in the longer one; null when the shorter is too short to judge. */
function runOverlap(a, b, minRuns = MIN_RUNS) {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  if (small.size < minRuns) return null;
  let shared = 0;
  for (const run of small) if (large.has(run)) shared++;
  return shared / small.size;
}

// Cheap reject before building run sets: SAMPLES runs spread over the shorter text. Checked against a full comparison of
// every published pair on 2027-01-01: no copy was lost.
const SAMPLES = 32;
function mayOverlap(a, b) {
  const [s, l] = a.words.length <= b.words.length ? [a, b] : [b, a];
  const n = s.words.length - 6;
  if (n < MIN_RUNS) return false;
  const big = ` ${l.norm} `;
  for (let i = 0; i < SAMPLES; i++) {
    const at = Math.floor((n * i) / (SAMPLES - 1));
    if (big.includes(` ${s.words.slice(at, at + 6).join(' ')} `)) return true;
  }
  return false;
}

/** A person decided this file must stay visible. The automatic clears may be overruled by new evidence. */
function keptByHand(data) {
  const why = String((data && data.crossOutletClearReason) || '').trim();
  return why !== '' && !/^(audit-duplicate-of-url-mismatch|cascade-cleared)/.test(why);
}

// "Maxie Szalwinska and": a column covering several shows, whose stars and byline belong to whichever show came first.
const columnByline = (x) => /\s(and|&)$/i.test(String(x.data.criticName || '').trim());

/** Which of two records of one article is the copy. `v` is the classifyCrossOutletPair verdict. */
function chooseCopy(a, b, v, { show, getTier }) {
  // The wire service is the original. Hiding it would also make the AP content scan hide the other copy for want of a
  // live ap-- file, and the review would count nowhere.
  if (a.outletId === 'ap') return b;
  if (b.outletId === 'ap') return a;
  if (v.copy) return v.copy === 'a' ? a : b;
  const critic = [a, b].map((x) => x.data.criticName).find((n) => !isPlaceholderCritic(n));
  const defers = (x, y) => !!critic && getSyndicationPrimaries(critic, x.outletId, { show }).includes(y.outletId);
  const portal = (x) => SYNDICATION_PORTAL_OUTLETS.includes(x.outletId);
  const rules = [
    (x, y) => columnByline(x) && !columnByline(y),
    (x, y) => defers(x, y) && !defers(y, x),
    (x, y) => portal(x) && !portal(y),
    (x, y) => isPlaceholderCritic(x.data.criticName) && !isPlaceholderCritic(y.data.criticName),
    (x, y) => getTier(x.outletId) > getTier(y.outletId),
    (x, y) => !x.data.url && !!y.data.url,
    (x, y) => x.norm.length < y.norm.length,
  ];
  for (const isCopy of rules) {
    if (isCopy(a, b)) return a;
    if (isCopy(b, a)) return b;
  }
  return a.file < b.file ? b : a;
}

/**
 * @param {{file:string, outletId:string, data:object}[]} files one show's files that count towards its score today
 * @param {{show?:object, getTier:(outletId:string)=>number}} ctx
 * @returns {{copy:string, keep:string, overlap:number, reason:string}[]} `keep` always names a file that is not itself a copy
 */
function findSameTextCopies(files, ctx) {
  const pool = (files || []).filter((f) => typeof f.data.fullText === 'string').map((f) => {
    const norm = normalizeWords(f.data.fullText);
    return { ...f, norm, words: norm.split(' ') };
  });
  const runsOf = (f) => (f.runs = f.runs || sixWordRuns(f.data.fullText));
  const side = (f) => ({ outletId: f.outletId, outlet: f.data.outlet, criticName: f.data.criticName, text: f.data.fullText });
  const pairs = [];
  for (let i = 0; i < pool.length; i++) {
    for (let j = i + 1; j < pool.length; j++) {
      const a = pool[i], b = pool[j];
      if (a.outletId === b.outletId || !mayOverlap(a, b)) continue;
      const overlap = runOverlap(runsOf(a), runsOf(b));
      if (overlap === null || overlap < SAME_CRITIC_MIN) continue;
      const v = classifyCrossOutletPair(side(a), side(b), { similarity: overlap * 100 });
      if (v.action !== 'flag' || (v.reason !== 'same-critic' && overlap < OTHER_MIN)) continue;
      // Sister outlets may print one article, but two full names on it mean one file holds the wrong text. Hiding by tier
      // can then hide the real author (waitress-2016: the review was McCall's, filed a second time as Miller's).
      const namesClash = v.reason === 'verified-family' && ![a, b].some((x) => columnByline(x) || isPlaceholderCritic(x.data.criticName) ||
        SYNDICATION_PORTAL_OUTLETS.includes(x.outletId)); // a portal never has its own critic
      if (namesClash) continue;
      const copy = chooseCopy(a, b, v, ctx);
      if (keptByHand(copy.data)) continue;
      pairs.push({ copy: copy.file, keep: (copy === a ? b : a).file, overlap, reason: v.reason });
    }
  }
  pairs.sort((x, y) => y.overlap - x.overlap || (x.copy < y.copy ? -1 : 1));
  const keepOf = new Map();
  const root = (f) => { while (keepOf.has(f)) f = keepOf.get(f).keep; return f; };
  // Skipping a pair that would close a loop is what guarantees one copy of every article stays visible.
  for (const p of pairs) if (!keepOf.has(p.copy) && root(p.keep) !== p.copy) keepOf.set(p.copy, p);
  // A page holding two reviews overlaps both, which says nothing about the two reviews themselves: a file is only hidden
  // when it was compared with the one that stays.
  const direct = new Map(pairs.flatMap((p) => [[`${p.copy}|${p.keep}`, p], [`${p.keep}|${p.copy}`, p]]));
  return [...keepOf.keys()].flatMap((copy) => {
    const keep = root(copy);
    const p = direct.get(`${copy}|${keep}`);
    return p ? [{ copy, keep, overlap: p.overlap, reason: p.reason }] : [];
  });
}

/**
 * Which files the published rows came from: one file per row. The address decides first; a byline match only counts when
 * a single remaining file fits, so an unpublished sibling under the same name is never taken for the published one.
 * @param {{file:string, outletId:string, data:object}[]} files
 * @param {{outletId:string, criticName?:string|null, url?:string|null}[]} rows the show's published rows
 * @returns {Map<string, object>} file name to its row
 */
function matchPublishedFiles(files, rows) {
  const byline = (name) => String(name || 'unknown').toLowerCase().trim();
  const address = (u) => String(u || '').toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/[?#].*$/, '').replace(/\/$/, '');
  const out = new Map();
  const open = new Set(rows);
  const claim = (fits) => {
    for (const row of [...open]) {
      const hits = files.filter((f) => !out.has(f.file) && f.outletId === row.outletId && fits(f, row));
      if (hits.length === 1) { out.set(hits[0].file, row); open.delete(row); }
    }
  };
  const sameName = (f, r) => byline(f.data.criticName) === byline(r.criticName);
  const sameAddress = (f, r) => !!r.url && address(f.data.url) === address(r.url);
  claim((f, r) => sameAddress(f, r) && sameName(f, r));
  claim(sameAddress);
  claim(sameName);
  return out;
}

/**
 * BRO-9183: the published rows of one show with the critic names its files carry now. A job that has just named a critic
 * runs before the next rebuild, so the list still says "Unknown" or the old wrong name. A counted file the
 * list does not hold gets no row: the rebuild leaves such files out on purpose (The Times beside The Sunday Times), and
 * one that is merely new waits for the full rebuild's own pass.
 * @param {Array<{file:string,outletId:string,data:object}>} files counted files of the show
 */
function rowsAsFiledNow(files, rows) {
  const named = (n) => !isPlaceholderCritic(n);
  const rowOf = matchPublishedFiles(files, rows || []);
  const fileOf = new Map([...rowOf].map(([file, row]) => [row, files.find((f) => f.file === file)]));
  return (rows || []).map((r) => (fileOf.has(r) && named(fileOf.get(r).data.criticName) ? { ...r, criticName: fileOf.get(r).data.criticName } : r));
}

// Naming jobs update the source file before the published rows are rebuilt.
const criticOf = (f) => !isPlaceholderCritic(f.data.criticName)
  ? f.data.criticName : (f.row && f.row.criticName) || f.data.criticName;

// A page's sidebar and footer can be five times longer than its review, so two different reviews on one site read as one
// article (the-price-2017: 2,649 identical closing words after two separate reviews of about 600). Comparing what is left
// after the shared ending settles it. A real copy may also differ at the top (menus, captions), so both sides need more
// words of their own than a page header has; anything shorter keeps the full comparison.
const OWN_TEXT_MIN = 300;
function twinOverlap(textA, textB) {
  const whole = runOverlap(sixWordRuns(textA), sixWordRuns(textB));
  if (whole === null || whole < OTHER_MIN) return whole;
  const a = normalizeWords(textA).split(' '), b = normalizeWords(textB).split(' ');
  let tail = 0;
  while (tail < a.length && tail < b.length && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  if (Math.min(a.length, b.length) - tail < OWN_TEXT_MIN) return whole;
  const own = (words) => sixWordRuns(words.slice(0, words.length - tail).join(' '));
  const left = runOverlap(own(a), own(b));
  return left !== null && left < SAME_CRITIC_MIN ? left : whole;
}

/** BRO-10455: compare published rows, including inherited ones, without choosing a name by score or file order. */
function findSameOutletTwins(files) {
  const pairs = [];
  const runs = new Map();
  const runsOf = (f) => {
    if (!runs.has(f)) runs.set(f, sixWordRuns(f.data.fullText));
    return runs.get(f);
  };
  for (let i = 0; i < files.length; i++) {
    for (let j = i + 1; j < files.length; j++) {
      const a = files[i], b = files[j];
      if (!a.outletId || a.outletId !== b.outletId || a.file === b.file) continue;
      if (a.row && b.row && a.row.showId !== b.row.showId) continue;
      if (normalizeWords(criticOf(a)) === normalizeWords(criticOf(b))) continue;
      let overlap = runOverlap(runsOf(a), runsOf(b));
      if (overlap !== null && overlap >= OTHER_MIN) overlap = twinOverlap(a.data.fullText, b.data.fullText);
      const quote = (f) => normalizeWords(f.row ? f.row.pullQuote : f.data.pullQuote);
      const q = quote(a);
      const sameQuote = q.length >= 40 && q.split(' ').length >= 6 && q === quote(b);
      if ((overlap === null || overlap < OTHER_MIN) && !sameQuote) continue;
      pairs.push({ a: a.file, b: b.file, overlap, signal: overlap >= OTHER_MIN ? 'text' : 'published-quote' });
    }
  }
  return pairs;
}

// Only explicit byline lines and closing signatures count. Mentions in review prose, photo credits and URL slugs do not.
function printedTwinBylines(text, candidates) {
  const body = String(text || '').trim();
  const person = String.raw`[\p{L}][\p{L}'’.-]*(?:[^\S\r\n]+[\p{L}][\p{L}'’.-]*){1,3}`;
  const by = new RegExp(String.raw`(?:^|\n)\s*(?:review(?:ed)?\s+)?by[^\S\r\n]+(${person})[^\S\r\n]*(?=\n|$|[,|])`, 'giu');
  const names = [...body.slice(0, 1500).matchAll(by)].map((m) => m[1]);
  const sign = new RegExp(String.raw`(?:^|\n|[.!?]\s+[–—-]\s*)(?:review(?:er)?\s*:\s*)?(${person})\.?\s*$`, 'iu').exec(body.slice(-300));
  if (sign && candidates.some((name) => !isPlaceholderCritic(name) && normalizeWords(name) === normalizeWords(sign[1]))) names.push(sign[1]);
  return names;
}

/**
 * A newsletter signs each item where it ends ("...prop you up.—Dan Stahl (Signature Center"), so the signature sits in the
 * middle of the page. It counts only when the words just before it are also in the other copy: that item is this review.
 */
function signedPassageBylines(text, otherText, candidates) {
  const other = ` ${normalizeWords(otherText)} `;
  const body = String(text || '');
  return candidates.filter((name) => name && !isPlaceholderCritic(name)).filter((name) => {
    const at = new RegExp(String.raw`[.!?]["”’)]*\s*[–—]\s*${name.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(String.raw`\s+`)}(?![\p{L}'’-])`, 'giu');
    return [...body.matchAll(at)].some((m) => {
      const before = normalizeWords(body.slice(Math.max(0, m.index - 200), m.index + 1)).split(' ').slice(-8);
      return before.length === 8 && other.includes(` ${before.join(' ')} `);
    });
  });
}

/** Evidence hierarchy: printed byline, fetched page author, then a blank credit. Conflicts never hide either row. */
function settleSameOutletTwin(a, b, { pageAuthors = [], allowBlank = true,
  overlap = twinOverlap(a.data.fullText, b.data.fullText) } = {}) {
  // A copied pull quote can identify a pair to check, but a byline on one distinct
  // article says nothing about the other. Missing/short text remains quote-only.
  if (overlap !== null && overlap < OTHER_MIN) return { copy: null, keep: null, reason: 'distinct-texts' };
  const decision = (names, reason) => {
    const keys = [...new Set(names.filter(Boolean).map(normalizeWords))];
    if (!keys.length) return null;
    const matches = [a, b].filter((f) => !isPlaceholderCritic(criticOf(f)) && keys.every((k) => k === normalizeWords(criticOf(f))));
    if (keys.length !== 1 || matches.length !== 1) return { copy: null, keep: null, reason: 'conflicting-byline' };
    const keep = matches[0];
    return { copy: (keep === a ? b : a).file, keep: keep.file, reason };
  };
  const names = [criticOf(a), criticOf(b)];
  const printed = decision([[a, b], [b, a]].flatMap(([f, other]) => [...printedTwinBylines(f.data.fullText, names),
    ...signedPassageBylines(f.data.fullText, other.data.fullText, names)]), 'printed-byline');
  if (printed) return printed;
  const page = decision(pageAuthors, 'page-author');
  if (page) return page;
  if (allowBlank && isPlaceholderCritic(criticOf(a)) !== isPlaceholderCritic(criticOf(b))) {
    const copy = isPlaceholderCritic(criticOf(a)) ? a : b;
    return { copy: copy.file, keep: (copy === a ? b : a).file, reason: 'blank-byline' };
  }
  return { copy: null, keep: null, reason: 'no-byline-evidence' };
}

module.exports = { rowsAsFiledNow, findSameTextCopies, matchPublishedFiles, sixWordRuns, runOverlap, SAME_CRITIC_MIN, OTHER_MIN, MIN_RUNS,
  findSameOutletTwins, settleSameOutletTwin, criticOf };
