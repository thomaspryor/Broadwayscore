'use strict';
/**
 * cross-outlet-byline.js (BRO-10359): decide what the review's own page says about a doubtful critic credit.
 *
 * audit-cross-outlet-attributions.js finds reviews credited to another outlet's critic (roundups mix names up). It only
 * reported them, so the "cross-outlet attribution drift" row waited for a session each time (8 mornings of 40). Replayed
 * on the 140 cases settled by hand in Aug 2026: where the page could be read, its printed name was the right answer in
 * all 8 corrections, and it contradicted 5 "verified" credits that had been checked by web search only.
 *
 * Pure decisions; IO in scripts/settle-cross-outlet-bylines.js.
 */
const { sameCritic } = require('./printed-byline-conflict');

const STAMP = 'crossOutletPageRead';
const RETRY_MS = 20 * 3_600_000;

/** Set or locked by hand: never rewritten here. */
const handSet = (d) => !!(d && (d.criticNameManual || d._locked === true));

/** A credit verified by hand or web search whose page nobody has read yet: worth one free read. */
function verifiedUnread(d) {
  return !!(d && d.crossOutletVerified === true && d.url && !d[STAMP] && !d.duplicateOf && !handSet(d) && d.criticName && d.criticName !== 'Unknown');
}

/**
 * Does the page carry this review? 'text': it holds the stored text. 'title': nothing is stored to compare and the page
 * names the show, which a news item or an interview does too, so it can confirm a credit and never change one.
 */
function pageIsReview(d, pageText, showTitle) {
  const { sharedWordShare } = require('./page-critic-mismatch');
  if (String(d.fullText || '').length >= 500) return sharedWordShare(pageText, d.fullText) >= 0.6 ? 'text' : null;
  const title = flat(String(showTitle || '').split(/[:(]/)[0]);
  return title.trim().length > 1 && flat(pageText).includes(title) ? 'title' : null;
}
const flat = (s) => ` ${String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;

/**
 * Who a page says wrote it. Returns { names, only }: `names` can confirm a credit, `only` is the one name that may
 * replace it. An outlet whose rule says "this page names nobody" keeps its posting editor in the page data
 * (TheaterMania's David Gordon), so that data is not read; a name from the outlet's own rule beats it for the same reason.
 * Two authors in the page data and no printed byline name nobody in particular.
 */
function namesOnPage(read, dataAuthors, team = []) {
  if (read.source === 'outlet-rule-none') return { names: [], only: null };
  const ours = new Set(team.map(flat));
  const data = [...new Set(dataAuthors || [])].filter((n) => !ours.has(flat(n)));
  if (read.criticName && ['outlet-rule', 'printed-credit'].includes(read.source)) return { names: [read.criticName], only: read.criticName };
  const seen = read.bylineConflict && read.bylineConflict.visible; // printed on the page, and not who its data names
  const names = [read.criticName, seen, ...data].filter(Boolean);
  return { names, only: seen || data.length > 1 ? null : read.criticName || (data.length === 1 ? data[0] : null) };
}

/** Tried within the last 20 h: the next run must be another day's page, not the same failure again. A page that was read but
 *  whose name a second file held is no failure of the page: takeName may settle it in the next run (Home, 2024, Vulture). */
function tooSoon(d, nowMs) {
  if (d && d[STAMP] && /: named-file-exists$/.test(d[STAMP].why || '')) return false;
  const at = d && d[STAMP] ? Date.parse(d[STAMP].at) : NaN;
  return Number.isFinite(at) && sameSubject(d) && nowMs - at < RETRY_MS;
}

/** "Nicole S" or "Nicole" for Nicole Serratore: a blog's profile name proves no one and is no better name. */
function shortForm(short, full) {
  const [s, f] = [short, full].map((n) => flat(n).trim().split(' ').filter(Boolean));
  if (!s.length || f.length < 2 || s.join('').length >= f.join('').length) return false;
  if (s.length === 1) return s[0].length > 1 && (s[0] === f[0] || s[0] === f.at(-1));
  return s[0] === f[0] && s.at(-1).length === 1 && f.at(-1).startsWith(s.at(-1));
}

/** A house name never replaces a person, and a page printing it does not prove it is the writer: The Reviews Hub signs some pages "The Reviews Hub - London" and names the writer below. */
const GROUP_NAME = /^the\s/i;

/** A label ("Posted By:"), an initial or a site's own name is no critic. The same tests applyPageByline makes, for every way a name is written here. */
function isPersonName(name) {
  const { isPlausiblePersonName, isJunkCriticName } = require('./byline-recovery');
  return !isJunkCriticName(name) && isPlausiblePersonName(name) && require('./content-quality').isValidAuthorName(name)
    && !require('./review-file-writer').isOutletRegistryName(name);
}

/** The article itself prints the credited name: a news story that carries the review further down has other authors
 *  (Patrick Marmion's Slave Play review in the Daily Mail, under a showbiz report). Such a page confirms nobody else. */
const printsCredit = (d, pageText) => isPersonName(d.criticName) && flat(d.criticName).trim().includes(' ') && flat(pageText).includes(flat(d.criticName));

/**
 * @param {object} d the review record
 * @param {{names: string[], only: string|null}|null} page what namesOnPage read, null when the page gave nothing
 * @param {boolean} suspect false for a credit that already counts as verified
 * @returns {'confirm'|'correct'|'retry'|'unverifiable'|'keep'}
 *   unverifiable: two separate days gave no name. The credit stays as its source gave it (a page behind a paywall is no
 *   evidence against it) and stops being listed; the record says why.
 */
function decide(d, page, suspect) {
  if (page && !GROUP_NAME.test(d.criticName || '') && page.names.some((n) => sameCritic(n, d.criticName))) return 'confirm';
  if (page && page.only && isPersonName(page.only) && !shortForm(page.only, d.criticName) && !GROUP_NAME.test(page.only)) return 'correct';
  if (!suspect) return 'keep';
  const before = d[STAMP];
  return sameSubject(d) && ['unread', 'unverifiable'].includes(before.result) ? 'unverifiable' : 'retry';
}

/** The stamp speaks about this link and this name; a new link or a new name starts again. */
const sameSubject = (d) => !!(d && d[STAMP] && d[STAMP].url === d.url && d[STAMP].critic === d.criticName);
const RESULTS = { retry: 'unread', unverifiable: 'unverifiable', keep: 'unread', refused: 'refused' };
const stamp = (d, result, now, critic = d.criticName) => ({ ...d, [STAMP]: { at: now, result, url: d.url, critic } });

/**
 * Read on two separate days without finding a name: nothing more can be learned from this page for now. Read by the
 * audit. It lapses after 30 days, so an outage that lasted two days does not settle a credit for good: one more read then.
 */
const UNVERIFIABLE_MS = 30 * 86400000;
const isUnverifiable = (d, nowMs = Date.now()) => sameSubject(d) && d[STAMP].result === 'unverifiable' && nowMs - Date.parse(d[STAMP].at) < UNVERIFIABLE_MS;

/**
 * This link and this name were already settled by the page: confirmed, or found to name nobody twice. The lists below
 * are about the published rows, so a settled credit stays on them; without this each run would read its page again.
 */
const settled = (d, nowMs = Date.now()) => sameSubject(d) && (['confirmed', 'corrected'].includes(d[STAMP].result) || isUnverifiable(d, nowMs));

/**
 * BRO-9183: one link at one outlet filed under two critics. Only one of the two is shown and nothing says it is the right
 * one: on 2027-01-01 Vulture's Home (2024) went live under New York Theatre Guide's critic when the copy carrying that
 * name was released. Takes findSameUrlLiveGroups' groups; names that differ in spelling only are not a question.
 * @returns {string[]} `<showId>/<file>`
 */
function sameLinkTwoCritics(groups) {
  const out = [];
  for (const g of groups || []) {
    const named = g.members.filter((m) => m.criticName && !/^(unknown|staff)$/i.test(m.criticName));
    for (const m of named) {
      if (named.some((o) => o.outletId === m.outletId && !sameCritic(o.criticName, m.criticName))) out.push(`${g.showId}/${m.file}`);
    }
  }
  return out;
}

const LONE_MAX = 2; // reviews for this outlet in the year
const LONE_HOME_MIN = 4; // reviews for another outlet in the same year
/**
 * BRO-9183: a critic who wrote one or two reviews for this outlet in a year of four or more for another is often a mixed-up
 * credit (seven Variety reviews of 2005-2009 stood under Charles Isherwood, who was at The New York Times by then), and
 * just as often a real guest piece. So it earns a free read of the page and nothing more.
 * @returns {Set<string>} keys `<showId>|<outletId>|<critic>`, see creditKey
 */
function loneCredits(reviews) {
  const year = (r) => (String(r.publishDate || '').match(/\b(?:19|20)\d\d\b/) || [])[0];
  const counts = new Map();
  for (const r of reviews || []) {
    const y = year(r);
    if (!y || !r.criticName || /^(unknown|staff)$/i.test(r.criticName)) continue;
    const k = `${flat(r.criticName)}|${y}`;
    if (!counts.has(k)) counts.set(k, new Map());
    const byOutlet = counts.get(k);
    if (!byOutlet.has(r.outletId)) byOutlet.set(r.outletId, []);
    byOutlet.get(r.outletId).push(r);
  }
  const out = new Set();
  for (const byOutlet of counts.values()) {
    const most = Math.max(...[...byOutlet.values()].map((l) => l.length));
    if (most < LONE_HOME_MIN) continue;
    for (const list of byOutlet.values()) if (list.length <= LONE_MAX) for (const r of list) out.add(creditKey(r.showId, r.outletId, r.criticName));
  }
  return out;
}
const creditKey = (showId, outletId, criticName) => `${showId}|${outletId}|${flat(criticName)}`;

/** Worth a lone credit's free read: the file behind that published row, never read, or not readable a month ago. */
const readLately = (d, nowMs) => sameSubject(d) && (d[STAMP].result !== 'unread' || nowMs - Date.parse(d[STAMP].at) < UNVERIFIABLE_MS);
const loneUnread = (d, showId, keys, nowMs = Date.now()) => !!(d && d.url && d.criticName && !readLately(d, nowMs) && !d.duplicateOf && !handSet(d) && keys.has(creditKey(showId, d.outletId, d.criticName)));

/**
 * BRO-9183: a shown review whose own copy, same outlet and same link, is credited to someone else. One of the two names is
 * wrong and nothing read the page to say which: 419 shown reviews on 2027-01-01, among them a Times review of Merrily We Roll
 * Along (2023) under Calum Marsh whose copy says Jesse Green. Each earns a free read. So does a shown review whose words
 * another outlet's hidden file carries under someone else's name (New York Theater's All My Sons stood under Raven Snook,
 * and Jonathan Mandell's own file at DC Theatre Scene held the same text).
 * @param {Array<[string, object]>} files every record of one show  @returns {string[]} the shown files still to read
 */
function copyDisputes(files, nowMs = Date.now()) {
  const person = (r) => r && r.criticName && !/^(unknown|staff)\b/i.test(r.criticName) && flat(r.criticName) !== flat(r.outlet || r.outletId || '');
  const by = new Map(files);
  const out = new Set();
  for (const [, c] of files) {
    const kept = c && (c.duplicateOf || c.duplicateTextOf);
    const d = kept && by.get(kept);
    if (!d || d.duplicateOf || d.duplicateTextOf || !person(d) || !person(c)) continue;
    if (c.duplicateOf ? !sameArticle(d.url, c.url) || d.outletId !== c.outletId : d.outletId === c.outletId) continue;
    if (sameCritic(d.criticName, c.criticName) || handSet(d) || readLately(d, nowMs)) continue;
    out.add(kept);
  }
  return [...out];
}

/** The record after a decision that keeps its file name. */
function apply(d, decision, now = new Date().toISOString(), detail = null) {
  if (decision === 'confirm') {
    return { ...stamp(d, 'confirmed', now), crossOutletVerified: true, crossOutletVerifiedNote: `BRO-10359: the review's own page names ${d.criticName}` };
  }
  const out = stamp(d, RESULTS[decision], now);
  if (detail) out[STAMP].why = detail;
  return out;
}

/** A second file of a review already filed under its real critic: points there, and its credit needs no more checking. */
function copy(d, twin, pageName, now = new Date().toISOString()) {
  return { ...stamp(d, 'copy', now), duplicateOf: twin, duplicateReason: 'cross-outlet-byline: same article, credited to its real critic there',
    crossOutletVerified: true, crossOutletVerifiedNote: `BRO-10359: a copy of ${twin}; the page names ${pageName}` };
}

/**
 * The kept file without its own pointer back at the copy. A pair that points both ways can drop out of the published reviews
 * whole: Vulture's Spamalot (2023) did on 2027-01-01, when the copy was marked and the kept file still said its text was the
 * copy's. Null when there is nothing to clear, or the file was set or locked by hand.
 */
function freeKeeper(kept, copyName) {
  if (!kept || handSet(kept) || kept.duplicateTextOf !== copyName) return null;
  const { duplicateTextOf, ...rest } = kept;
  return { ...rest, duplicateClearReason: `cross-outlet-byline: ${duplicateTextOf} is the copy, this file is the one kept` };
}

/** The writes, in order, that make `file` a copy of `twin` without leaving the two pointing at each other. None when the kept
 *  file is hand-set and points back: both then stay as they are. @returns {Array<[string, object]>} */
function retire(d, file, twin, kept, pageName) {
  const freed = freeKeeper(kept, file);
  if (!freed && kept && kept.duplicateTextOf === file) return [];
  return [...(freed ? [[twin, freed]] : []), [file, copy(d, twin, pageName)]];
}

/** Kept files of one show that still point back at a copy this settler marked. @returns {Array<[string, object]>} */
function bothWays(files) {
  const by = new Map(files);
  return files.filter(([, c]) => c && c.duplicateOf && /^cross-outlet-byline:/.test(c.duplicateReason || '')).map(([name, c]) => {
    const kept = by.get(c.duplicateOf);
    return [c.duplicateOf, kept && !kept.duplicateOf ? freeKeeper(kept, name) : null];
  }).filter(([, rec]) => rec);
}

/** The record credited to the person its page names (applyPageByline then sets the name and moves the file). */
function corrected(d, pageName, now = new Date().toISOString()) {
  return {
    ...stamp(d, 'corrected', now, pageName),
    crossOutletOriginalCritic: d.crossOutletOriginalCritic || d.criticName,
    crossOutletVerified: true,
    crossOutletVerifiedNote: `BRO-10359: the review's own page names ${pageName}, not ${d.criticName}`,
  };
}

/**
 * The shown file carries the wrong name and the file under the right one is held only because this one is shown (Vulture's
 * Home, 2024, before its release). The name then goes onto the shown file and the held one becomes its copy: a rename is
 * refused while that file exists, and the two would block each other for good.
 * @param {Array<[string, object]>} siblings  @param {(rec: object) => boolean} held isHeldCopy
 * @returns {{shown: object, twin: string, twinRecord: object}|null}
 */
function takeName(d, file, pageName, siblings, held, now = new Date().toISOString()) {
  // Held for the shared link by the settler, or already marked a copy of this very file (Home, 2024, after its release).
  const twins = (siblings || []).filter(([, s]) => s && (held(s) || s.duplicateOf === file));
  const twin = copyOf(d, pageName, twins.map(([n, s]) => [n, { ...s, duplicateOf: undefined, wrongProduction: undefined, wrongShow: undefined }]));
  if (!twin) return null;
  const shown = { ...corrected(d, pageName, now), criticName: pageName };
  return { shown: freeKeeper(shown, twin) || shown, twin,
    twinRecord: { ...twins.find(([n]) => n === twin)[1], duplicateOf: file, duplicateReason: 'cross-outlet-byline: same article, shown under this name there' } };
}

/**
 * The page's name is taken by a file of this outlet that is hidden as another production's review (Cabaret 2014: the slot of
 * TheaterMania's Zachary Stewart holds his 2024 review). That file says nothing about this one, and a rename is refused
 * while it exists, so the name goes onto the record where it lies. The same when no other file has the name and this file is
 * already called by it (The Lost Boys: pete-hempstead.json credited to "Editorial Staff"). Null when a shown or undecided
 * file holds the name.
 */
function nameInPlace(d, pageName, siblings, now = new Date().toISOString()) {
  const same = (siblings || []).filter(([, s]) => s && s !== d && s.outletId === d.outletId && sameCritic(s.criticName, pageName));
  if (!same.every(([, s]) => (s.wrongProduction === true || s.wrongShow === true) && !sameArticle(d.url, s.url))) return null;
  return { ...corrected(d, pageName, now), criticName: pageName };
}

/** One article by either key: http and https, www and not, are one (Time and the Conways, Deadline). */
function sameArticle(a, b) {
  if (!a || !b) return false;
  const { canonicalReviewUrl } = require('./review-url-clusters');
  const { canonicalArticleKey } = require('./review-normalization');
  const key = (u) => { try { return canonicalArticleKey(u) || null; } catch { return null; } };
  return canonicalReviewUrl(a) === canonicalReviewUrl(b) || (!!key(a) && key(a) === key(b));
}

/** The same outlet's file for the same article already credited to the person the page names: this one is its copy.
 *  `shown(rec, file)`: does the site include it? Pointing at a file that is itself hidden would take the review off the site. */
function copyOf(d, pageName, siblings, shown = () => true) {
  const hit = (siblings || []).find(([name, s]) => s && s !== d && s.outletId === d.outletId && sameArticle(d.url, s.url)
    && !s.duplicateOf && !s.wrongProduction && !s.wrongShow && sameCritic(s.criticName, pageName) && shown(s, name));
  return hit ? hit[0] : null;
}

module.exports = { STAMP, RETRY_MS, handSet, verifiedUnread, pageIsReview, printsCredit, isPersonName, namesOnPage, tooSoon, decide, isUnverifiable, settled, sameLinkTwoCritics, loneCredits, loneUnread, copyDisputes, creditKey, shortForm, apply, copy, corrected, copyOf, takeName, nameInPlace, freeKeeper, retire, bothWays };
