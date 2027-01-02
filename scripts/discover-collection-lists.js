#!/usr/bin/env node
'use strict';
/**
 * Daily: find new critics' lists for "critic-lists" collections in
 * data/collections.json (e.g. best-of-2026) and add them (BRO-9163).
 *
 * Sources, per collection while today is inside autoDiscover.activeFrom..activeUntil:
 *   1. autoDiscover.roundupUrls (BroadwayWorld's running roundup of year-end lists)
 *   2. a web search for autoDiscover.searchQueries (new list articles)
 * Each page's text goes to an LLM that returns the year-end lists it names
 * (outlet, critic, url, show titles). New lists (outlet + critic not already
 * present) are matched to our shows by exact normalized title and appended,
 * tagged autoAdded:true so a bad one is easy to find and drop.
 * Existing lists are never rewritten, so a hand fix sticks.
 * data/audit/collection-discovery-state.json remembers each page read (url -> text hash), so an
 * unchanged page is not sent to the LLM again and a search hit is read once.
 * Exits 1 when it could not do its job (no API key, a roundup page unreadable,
 * every page failed), so the daily run goes red instead of quietly finding nothing.
 * A roundup that moved to a new URL on the same site is followed (BRO-9357).
 *
 * Usage: node scripts/discover-collection-lists.js [--dry-run] [--collection=best-of-2026] [--no-search]
 *        [--page-file=<path> --page-url=<url>]   (extract from a saved page, no fetch)
 */
require('./lib/llm-usage-install'); // LLM spend meter, before any client is built (BRO-5043)
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { normalizeTitle, stripBilling } = require('./lib/collection-tally');
const { collectionMarket } = require('./lib/collection-market');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { rematchEntries, findEntryArt, geminiVerify } = require('./lib/collection-entry-art');
const { parseTimeBudgetMin, createRunBudget } = require('./lib/run-budget');
// Stop starting new pages/LLM reads before the 25-min job timeout. One page
// worst case is a fetchPage() chain (~2.5 min) plus one LLM read (~1 min), so
// an item only starts with 4 min left. Default 15 min leaves room for npm ci,
// Playwright setup and the push.
const RUN_BUDGET_MIN = parseTimeBudgetMin(process.argv.slice(2)) || 15;
const MIN_REMAINING_MS_TO_START = 4 * 60 * 1000;
// One art lookup is two searches, up to six page reads, an LLM check and image checks.
const MIN_REMAINING_MS_FOR_ART = 6 * 60 * 1000;

const ROOT = path.resolve(__dirname, '..');
const COLLECTIONS_PATH = path.join(ROOT, 'data', 'collections.json');
// Pages already read (slug -> url -> text hash). Kept out of collections.json, which the
// deploy gate watches, so a page that merely changed its ads does not redeploy the site.
const STATE_PATH = path.join(ROOT, 'data', 'audit', 'collection-discovery-state.json');
const MAX_NEW_LISTS_PER_RUN = 12;
const MAX_PAGES_PER_RUN = 12;
// Linked critics' articles read on their own each run (articleLinksToFollow).
const MAX_FOLLOW_PER_RUN = 6;
// A linked article that never loads or never yields a list is given up after this many reads.
const MAX_FOLLOW_TRIES = 3;
const MAX_PAGE_CHARS = 60000;
// Entries with no show page get Playbill poster art (BRO-9357): a few per run, and a
// failed title is tried again only after a week, so search spend stays small.
const MAX_ART_PER_RUN = 8;
const ART_RETRY_DAYS = 7;

// ── pure helpers (tested in discover-collection-lists.test.mjs) ──────────────

/** Title forms a critic might use that our show titles drop or add. */
function titleVariants(title) {
  const n = normalizeTitle(title);
  const out = new Set([n]);
  out.add(n.replace(/^encores\s+/, ''));
  out.add(n.replace(/^[a-z]+s\s+(?=othello|hamlet|macbeth)/, '')); // "Bedlam's Othello" -> "othello"
  out.add(stripBilling(n)); // "The Lost Boys: A New Musical" -> "lost boys"
  out.add(n.replace(/\s+(on broadway|off broadway)$/, ''));
  return [...new Set([...out].map(v => normalizeTitle(v)))].filter(Boolean);
}

/**
 * Match a list entry to one show. Returns the show id only when exactly one
 * show of the collection's city (market, default New York) and year carries that title; two productions
 * of "Othello" stay unmatched rather than guessed.
 */
/**
 * asOf (YYYY-MM-DD, the list's publishedDate or the day we read it): a run that had not
 * begun performances by then cannot be on the list. BRO-9069: a TodayTix stub for a later
 * Degenerates run (previews Dec 22) made every critic's Dec Degenerates ambiguous.
 */
function matchShowId(title, shows, year, asOf, market) {
  const want = new Set(titleVariants(title));
  const to = `${year}-12-31`;
  const { categories, inFallback } = collectionMarket(market);
  const titled = shows.filter(s => {
    const d = s.openingDate || s.previewsStartDate || '';
    const closing = s.closingDate || '9999';
    // Played at some point in the list's year (opened by Dec 31, still running on Jan 1).
    if (!(d && d <= to && closing >= `${year}-01-01`)) return false;
    return titleVariants(s.title).some(v => want.has(v));
  });
  const hits = titled.filter(s => categories.includes(s.category));
  // London critics also pick shows elsewhere in the UK. Only when no London show has the title, and
  // only a run that opened in the list's year (a 2024 RSC run may still look open): BRO-10525.
  if (hits.length === 0 && inFallback) hits.push(...titled.filter(s => inFallback(s) && (s.openingDate || s.previewsStartDate) >= `${year}-01-01`));
  if (hits.length === 0) return typoMatch(title, shows, year, asOf, market);
  if (hits.length === 1) return hits[0].id;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf || '')) return null;
  const begun = hits.filter(s => (s.previewsStartDate || s.openingDate) <= asOf);
  if (begun.length === 1) return begun[0].id;
  // A return run still in previews on the list's date (Degenerates' December run began
  // previews Dec 15) is not the run critics reviewed: prefer the one run that had opened.
  // openingDate copied from previews (openingDateSource 'previews-fallback') is a placeholder, not an opening.
  const opened = begun.filter(s => s.openingDate && s.openingDateSource !== 'previews-fallback' && s.openingDate <= asOf);
  return opened.length === 1 ? opened[0].id : null;
}

/**
 * A typo in a critic's list ("Jue Turner Come and Gone", The Contending 2026) left a
 * show as its own row. When no title matches exactly, accept a title within two
 * letters of exactly one show of the year (one letter for shorter titles, see maxEdits).
 */
function typoMatch(title, shows, year, asOf, market) {
  const want = normalizeTitle(title);
  // Two letters off only for long titles (20+ characters); one letter for 15-19; never shorter,
  // so "Dog Day Afternoon" never becomes "Doll Day Afternoon".
  const maxEdits = want.length >= 20 ? 2 : want.length >= 15 ? 1 : 0;
  if (!maxEdits) return null;
  const inMarket = new Set(collectionMarket(market).categories);
  const ids = new Set();
  for (const s of shows) {
    if (!inMarket.has(s.category)) continue;
    const d = s.openingDate || s.previewsStartDate || '';
    if (!(d && d <= `${year}-12-31` && (s.closingDate || '9999') >= `${year}-01-01`)) continue;
    if (/^\d{4}-\d{2}-\d{2}$/.test(asOf || '') && (s.previewsStartDate || s.openingDate) > asOf) continue;
    if (titleVariants(s.title).some(v => Math.abs(v.length - want.length) <= maxEdits && editDistance(v, want) <= maxEdits)) ids.add(s.id);
  }
  return ids.size === 1 ? [...ids][0] : null;
}

/**
 * One list per critic per year. Keyed on the critic alone: outlets go by several
 * names ("Vulture" / "New York Magazine", "NYT" / "The New York Times").
 */
const MIN_ENTRIES_ON_PAGE = 0.8;
const MIN_MATCHED_SHOWS = 0.5;

function lastName(critic) {
  const parts = normalizeTitle(critic).split(' ');
  return parts[parts.length - 1];
}

function isForumUrl(u) {
  try { return /^forum\./i.test(new URL(u).hostname); } catch { return false; }
}

/** Each critic's full name in a byline ("Patrick Ryan, Moises Mendez II and Morgan Evans"). */
function bylineNames(critic) {
  return String(critic || '').split(/\s*(?:,|&|\band\b)\s*/i)
    .map(n => normalizeTitle(n).split(' ').filter(w => !/^(jr|sr|ii|iii|iv)$/.test(w)).join(' '))
    .filter(n => n.includes(' '));
}

/**
 * Is this list already in the collection under a fuller or shorter byline? A roundup
 * can credit "Patrick Ryan" for USA TODAY's three-writer list (BRO-9357): same outlet
 * plus a shared full name is the same list. Two critics at one outlet (Vulture's
 * Holdren and McHenry, or two Smiths) share no full name, so both stay.
 */
function sameListByByline(lists, outlet, critic) {
  const want = new Set(bylineNames(critic));
  return lists.some(l => shortOutlet(l.outlet) === shortOutlet(outlet) && bylineNames(l.critic).some(n => want.has(n)));
}

/** Edit distance between two short strings. */
function editDistance(a, b) {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length];
}

/**
 * The same critic's name spelled a letter differently, for use only when both
 * bylines are on the SAME article: roundups write "Jonathan Mandel" for Jonathan
 * Mandell and "Sarah Holdren" for Sara Holdren. Dec 2026 (BRO-9471): the Mandel
 * spelling put New York Theater's one list on the page twice. One part must match
 * exactly and the other differ by one letter; parts under four letters must match
 * exactly. Different articles never merge on this (Jane and Janet Smith stay two lists).
 */
function nearlySame(a, b) {
  if (a === b) return true;
  const pa = String(a || '').split(' '), pb = String(b || '').split(' ');
  if (pa.length < 2 || pb.length < 2) return false;
  const close = (x, y) => x === y || (Math.min(x.length, y.length) >= 4 && editDistance(x, y) <= 1);
  const [fa, la] = [pa[0], pa[pa.length - 1]], [fb, lb] = [pb[0], pb[pb.length - 1]];
  return (fa === fb && close(la, lb)) || (la === lb && close(fa, fb));
}

function listIdentity(outlet, critic) {
  // Outlet and critic: a critic who also writes elsewhere, or two critics who
  // share a name, are different lists (ship-check, BRO-9163).
  return `${shortOutlet(outlet)}|${normalizeTitle(critic)}`;
}

/** An outlet or byline with spacing, punctuation and a leading "the" taken out ("The A.V. Club" = "AV Club"). */
function squash(s) {
  return normalizeTitle(s).replace(/^the /, '').replace(/\s+/g, '');
}

/**
 * Does the article rank something other than shows? TheaterMania's year-end series also has
 * "10 best Off-Broadway performances" (actors) and "10 best theater moments", and both were
 * tallied as votes for the shows named in them (BRO-10337). Whole words in the last path
 * segment with letters in it (USA Today ends in a number) only; a slug that also names shows ("best theater and performances") is kept.
 */
function ranksOtherThanShows(url) {
  let seg = '';
  try { seg = new URL(url).pathname.split('/').filter(p => /[a-z]/i.test(p)).pop() || ''; } catch { return false; }
  const words = new Set(seg.toLowerCase().split(/[^a-z0-9]+/));
  const has = list => list.some(w => words.has(w));
  return has(['performances', 'performers', 'performance', 'actors', 'actresses', 'moments', 'debuts', 'songs', 'albums', 'recordings', 'costumes'])
    && !has(['shows', 'show', 'plays', 'musicals', 'productions'])
    && !/(theater|theatre|play|musical)-and-|-and-(theater|theatre|play|musical)(-|$)/i.test(seg);
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}

/** Newsletter and blog platforms where anyone can publish under their own name. */
const SELF_PUBLISHED_HOST = /(^|\.)(substack\.com|medium\.com|wordpress\.com|blogspot\.[a-z.]+|tumblr\.com|ghost\.io|beehiiv\.com|wixsite\.com|weebly\.com)$/;

/**
 * A list on a platform anyone can post to counts only when we carry the writer's reviews
 * (BRO-10525: a personal round-up of books, TV and five shows was added as a London critic's list).
 * A shared byline passes if one writer is known. `knownCritics` is a Set from knownCriticNames().
 */
function unknownSelfPublisher(list, knownCritics) {
  if (!knownCritics || !list || list.staff === true || !SELF_PUBLISHED_HOST.test(hostOf(list.url))) return false;
  return !bylineNames(list.critic).some(n => knownCritics.has(untitled(n)));
}

/** "dr emily garside" -> "emily garside": a byline's honorific is not part of the name. */
function untitled(name) {
  return name.replace(/^(dr|prof|professor|sir|dame|rev) (?=.* )/, '');
}

/** Normalized names of every critic with a review in reviews.json. */
function knownCriticNames(reviews) {
  return new Set((reviews || []).flatMap(r => bylineNames(r && r.criticName)).map(untitled));
}

/** The same article, ignoring http/https, "www." and a trailing slash. */
function sameArticle(a, b) {
  const key = u => cleanUrl(u).replace(/^https?:\/\/(www\.)?/i, '').replace(/\/+$/, '');
  return key(a) === key(b);
}

const DUPLICATE_OVERLAP = 0.8;
const DUPLICATE_MIN_SHARED = 4;

/**
 * Two copies of one list from one outlet: the same article, or two staff lists, naming
 * nearly the same shows (BRO-10337: The A.V. Club under a critic and under "AV Club", New York
 * Theatre Guide under two spellings and two URLs). Two critics who share an article
 * (Vulture's Holdren and McHenry, 4 of 10 in common) stay two lists, and so does a short list
 * whose picks all sit inside a colleague's longer one: the overlap is of the larger list. Shows are joined the way
 * collection-tally.js does it: a title with a showId anywhere counts as that show everywhere.
 */
function isCopyOf(a, b) {
  if (shortOutlet(a.outlet) !== shortOutlet(b.outlet)) return false;
  if (!sameArticle(a.url, b.url) && !(a.staff && b.staff)) return false;
  const idByTitle = new Map();
  for (const e of [...a.entries, ...b.entries]) if (e.showId) idByTitle.set(normalizeTitle(e.title), e.showId);
  const keys = l => new Set(l.entries.map(e => e.showId || idByTitle.get(normalizeTitle(e.title)) || normalizeTitle(e.title)));
  const ka = keys(a), kb = keys(b);
  const both = [...ka].filter(k => kb.has(k)).length;
  return both >= DUPLICATE_MIN_SHARED && both / Math.max(ka.size, kb.size) >= DUPLICATE_OVERLAP;
}

/** Reject what an extractor might invent or garble. Returns a reason or null. */
function invalidReason(list, pageText) {
  if (!list || typeof list !== 'object') return 'not an object';
  if (typeof list.outlet !== 'string' || !list.outlet.trim() || typeof list.critic !== 'string' || !list.critic.trim()) return 'missing outlet or critic';
  // A staff list (owner 2026-12-22): one outlet's team picks, each credited to a named
  // staff member (Playbill, New York Theatre Guide). It counts half (collection-tally.js).
  const staff = list.staff === true;
  // The byline must be exactly "<Outlet> staff", and the outlet must be named on the page it
  // was read from, so a readers' poll or a hallucinated list can't pass as one (ship-check).
  if (staff && normalizeTitle(list.critic) !== normalizeTitle(`${list.outlet} staff`)) return 'staff list without a staff byline';
  if (staff && pageText != null && !normalizeTitle(pageText).includes(normalizeTitle(list.outlet).replace(/^the /, ''))) return 'staff list outlet not named on the page';
  if (!staff && squash(list.critic) === squash(list.outlet)) return 'byline is only the outlet name';
  if (!staff && normalizeTitle(list.critic).split(' ').length < 2) return 'critic is not a full name';
  if (!staff && /\b(staff|editors?|readers?|critics)\b/i.test(list.critic)) return 'unsigned list';
  // The extractor must not invent attribution: the critic's name has to be on the page it read.
  // A shared byline ("Drew Gillis and Saloni Gajjar") is checked name by name (BRO-9471).
  if (pageText != null && !staff) {
    const page = normalizeTitle(pageText);
    const names = bylineNames(list.critic);
    if (!(names.length ? names : [normalizeTitle(list.critic)]).every(n => page.includes(n))) return 'critic not named on the page';
  }
  if (!/^https?:\/\//.test(list.url || '')) return 'missing url';
  if (ranksOtherThanShows(list.url)) return 'article ranks performances or moments, not shows';
  if (!Array.isArray(list.entries) || list.entries.length < 3) return 'fewer than 3 shows';
  if (list.entries.length > 30) return 'more than 30 shows';
  if (list.entries.some(e => typeof e !== 'string' || !e.trim() || e.length > 120)) return 'bad show title';
  // The shows must be on the page too, or the extractor made the list up (staff lists too).
  if (pageText != null) {
    const page = normalizeTitle(pageText);
    const found = list.entries.filter(e => page.includes(normalizeTitle(e))).length;
    if (found / list.entries.length < MIN_ENTRIES_ON_PAGE) return 'shows not on the page';
  }
  return null;
}

function shortOutlet(outlet) {
  const known = {
    'the new york times': 'NYT', 'new york times': 'NYT', 'the wall street journal': 'WSJ', 'wall street journal': 'WSJ',
    vulture: 'VULT', 'entertainment weekly': 'EW', 'slant': 'SLNT', 'slant magazine': 'SLNT', 'time out': 'TO', 'time out new york': 'TO', 'time out london': 'TO',
    'new york post': 'POST', 'the new yorker': 'NYER', 'variety': 'VAR', 'the hollywood reporter': 'THR', 'the washington post': 'WAPO',
    'washington post': 'WAPO', 'the guardian': 'GUAR', 'new york magazine': 'VULT', 'new york mag': 'VULT', 'theatermania': 'TMAN', 'theatremania': 'TMAN', 'theater mania': 'TMAN', 'broadwayworld': 'BWW',
    'new york theater': 'NYTH', 'new york theatre': 'NYTH', 'the daily beast': 'BEAST', 'associated press': 'AP', 'the new york sun': 'SUN', 'deadline': 'DEAD',
    'newsday': 'NDAY', 'the stage': 'STAGE', 'observer': 'OBS', 'new york stage review': 'NYSR', 'culture sauce': 'SAUCE',
  };
  const k = String(outlet).toLowerCase().trim();
  if (known[k]) return known[k];
  const words = k.replace(/^the\s+/, '').split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words.map(w => w[0]).join('') : words[0].slice(0, 4)).toUpperCase().slice(0, 5);
}

function slugify(s) {
  return normalizeTitle(s).replace(/\s+/g, '-');
}

/**
 * Merge extracted lists into a collection. Pure: returns { collection, added, skipped }.
 */
function mergeExtracted(collection, extracted, shows, today, { knownCritics = null } = {}) {
  const have = new Set(collection.lists.map(l => listIdentity(l.outlet, l.critic)));
  // A list's own article URL is a second identity (the roundup or page URL is not: many lists share it).
  const shared = new Set([...((collection.autoDiscover || {}).roundupUrls || [])].map(cleanUrl));
  // URL -> critics' last names: one article can hold two critics' lists (Vulture), but the
  // same article under a variant of the same name ("J. Green") is the same list.
  const haveUrls = new Map();
  const noteUrl = (url, critic) => {
    const k = cleanUrl(url);
    if (!haveUrls.has(k)) haveUrls.set(k, new Set());
    for (const n of bylineNames(critic)) haveUrls.get(k).add(n);
  };
  for (const l of collection.lists) if (l.source === 'original' || !shared.has(cleanUrl(l.url))) noteUrl(l.url, l.critic);
  const ids = new Set(collection.lists.map(l => l.id));
  // Lists taken off the page by hand stay off (matched by outlet and byline): the same article again, or
  // any other site reporting it (a roundup with no article link). A new article on the outlet's own site is new.
  const removed = (collection.autoDiscover || {}).removedLists || [];
  const wasRemoved = raw => removed.some(x => listIdentity(x.outlet, x.critic) === listIdentity(raw.outlet, raw.critic)
    && (sameArticle(x.url, raw.url) || hostOf(x.url) !== hostOf(raw.url)));
  const added = [];
  const skipped = [];
  for (const raw of extracted) {
    const why = invalidReason(raw, raw && raw.pageText);
    if (why) { skipped.push({ outlet: raw && raw.outlet, critic: raw && raw.critic, source: raw && raw.source, why }); continue; }
    if (wasRemoved(raw)) { skipped.push({ outlet: raw.outlet, critic: raw.critic, source: raw.source, why: 'removed by hand' }); continue; }
    // A forum post is anyone's words: a list read from one needs the critic's own article link.
    if (isForumUrl(raw.url)) { skipped.push({ outlet: raw.outlet, critic: raw.critic, source: raw.source, why: 'no article link (forum post only)' }); continue; }
    if (unknownSelfPublisher(raw, knownCritics)) { skipped.push({ outlet: raw.outlet, critic: raw.critic, source: raw.source, why: 'self-published, and we carry no reviews by this writer' }); continue; }
    if (raw.staff === true) {
      // A staff list's identity is its article: every one is bylined "<Outlet> staff", so
      // two from one outlet (Broadway and Off-Broadway roundups) are two lists.
      if (collection.lists.concat(added).some(l => l.staff && cleanUrl(l.url) === cleanUrl(raw.url))) continue;
    } else if (have.has(listIdentity(raw.outlet, raw.critic))) continue; // already on the page
    if (raw.staff !== true && sameListByByline(collection.lists.concat(added), raw.outlet, raw.critic)) continue; // same list, other byline
    if (raw.staff !== true && !shared.has(cleanUrl(raw.url)) && raw.url !== raw.source && [...(haveUrls.get(cleanUrl(raw.url)) || [])].some(n => bylineNames(raw.critic).some(m => nearlySame(n, m) || lastName(n) === lastName(m)))) continue;
    const ident = listIdentity(raw.outlet, raw.critic);
    if (added.length >= MAX_NEW_LISTS_PER_RUN) { skipped.push({ outlet: raw.outlet, critic: raw.critic, source: raw.source, why: 'per-run cap', retry: true }); continue; }
    let id = `${slugify(shortOutlet(raw.outlet))}-${slugify(raw.critic)}`;
    while (ids.has(id)) id += '-2';
    const seen = new Set();
    const entries = [];
    for (const t of raw.entries) {
      const k = normalizeTitle(t);
      if (seen.has(k)) continue;
      seen.add(k);
      const asOf = /^\d{4}-\d{2}-\d{2}$/.test(raw.publishedDate || '') ? raw.publishedDate : today;
      entries.push({ title: t.trim(), showId: matchShowId(t, shows, collection.year, asOf, collection.market) });
    }
    // Mostly-unknown shows means a wrong year, another city's list, or a bad read: keep it off the page.
    if (entries.filter(e => e.showId).length / entries.length < MIN_MATCHED_SHOWS) {
      skipped.push({ outlet: raw.outlet, critic: raw.critic, source: raw.source, why: 'most shows not found on the site' });
      continue;
    }
    const copy = collection.lists.concat(added).find(l => isCopyOf(l, { ...raw, entries }));
    if (copy) { skipped.push({ outlet: raw.outlet, critic: raw.critic, source: raw.source, why: `same list as ${copy.id}` }); continue; }
    const sameOutlet = collection.lists.concat(added).find(l => shortOutlet(l.outlet) === shortOutlet(raw.outlet));
    const list = {
      id,
      outlet: sameOutlet ? sameOutlet.outlet : raw.outlet.trim(),
      outletShort: shortOutlet(raw.outlet),
      critic: raw.critic.trim(),
      url: raw.url,
      publishedDate: /^\d{4}-\d{2}-\d{2}$/.test(raw.publishedDate || '') ? raw.publishedDate : null,
      ranked: raw.ranked === true && raw.staff !== true,
      ...(raw.staff === true ? { staff: true } : {}),
      rankingNote: raw.staff === true ? 'Staff list: each pick is one staff member\'s choice. Counts half.' : raw.ranked === true ? 'Read automatically as numbered; check before trusting.' : 'Read automatically as unnumbered.',
      source: raw.source || 'auto-discovery',
      addedAt: today,
      autoAdded: true,
      entries,
    };
    have.add(ident);
    if (!shared.has(cleanUrl(raw.url))) noteUrl(raw.url, raw.critic);
    ids.add(id);
    added.push(list);
  }
  return { collection: { ...collection, lists: [...collection.lists, ...added] }, added, skipped };
}

/**
 * Critics' own articles to read next. A roundup or forum post can link a list
 * it misreports (Dec 2026, BRO-9471: the BWW forum credited The A.V. Club's list
 * to the member who posted it, so it was rejected and the article never read).
 * Only lists the page itself could not vouch for (invalidReason) are followed,
 * so lists a roundup reports correctly cost nothing extra. Skips forum links,
 * our own site and social networks, pages already read this run, lists already
 * on the page, and links tried MAX_FOLLOW_TRIES times (followState: url -> { tries }). Pure.
 */
function articleLinksToFollow(lists, pageText, { readUrls = [], listUrls = [], followState = {} } = {}) {
  const skip = new Set([...readUrls, ...listUrls].map(cleanUrl));
  const out = [];
  for (const l of lists || []) {
    const u = l && typeof l.url === 'string' && /^https?:\/\//.test(l.url) ? cleanUrl(l.url) : null;
    if (!u || isForumUrl(u) || skip.has(u) || out.includes(u)) continue;
    if (blockedHost(u)) continue; // same host rules as search hits
    if (ranksOtherThanShows(u)) continue; // would be refused after a paid read
    if (((followState[u] || {}).tries || 0) >= MAX_FOLLOW_TRIES) continue;
    if (invalidReason(l, pageText) === null) continue;
    out.push(u);
  }
  return out;
}

/**
 * Pages whose text to remember as read. A page with a list skipped only for
 * the per-run cap is read again next run so that list is not lost.
 */
function pagesToRemember(readOk, extracted, skipped) {
  const retry = new Set();
  for (const s of skipped) {
    if (!s.retry) continue;
    const e = extracted.find(x => x.source === s.source && x.critic === s.critic && x.outlet === s.outlet);
    if (e) retry.add(e.fromPage);
  }
  return [...readOk].filter(([url]) => !retry.has(url));
}

function isActive(collection, today) {
  const a = collection.autoDiscover;
  if (!a || collection.kind !== 'critic-lists') return false;
  return (!a.activeFrom || today >= a.activeFrom) && (!a.activeUntil || today <= a.activeUntil);
}

function htmlToText(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, ' $2 [$1] ')
    .replace(/<(br|p|li|h[1-6]|div)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&#8217;|&rsquo;/g, '’').replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

function buildPrompt(collection, pageUrl, text) {
  const { listScope, skipScope } = collectionMarket(collection);
  return `You read a web page and report the critics' year-end "best theater of ${collection.year}" lists it contains or summarizes.

Page URL: ${pageUrl}

Rules:
- Only lists of the best ${listScope} of ${collection.year} chosen by a named critic at a named publication. Skip worst-of lists, readers' polls, awards, unsigned lists with no names at all, ${skipScope}, and lists from earlier years.
- The list must rank or name shows. Skip articles about the best performances, performers, moments, songs, albums or designs, even though they name shows.
- One entry per critic. If a publication has two critics with separate lists, report two lists.
- When one pick names two separate shows ("Dad Don't Read This/Indian Princesses"), report each show as its own title, in that order. A single show whose title contains a slash ("Kramer/Fauci") stays one title.
- A staff list is one publication's team list where each pick is credited to a named staff member (e.g. "The best 15 shows of 2026, according to the Playbill team"). Report it once, with "staff": true, "critic": "<Publication> staff" and "ranked": false. Every other list has "staff": false.
- "entries": the show titles exactly as named, in the page's order. Leave out honorable mentions and "worst" picks.
- "url": the link to the critic's original article if the page gives one, else the page URL.
- "ranked": true only if the article prints a number or place for each pick. A list that says it is chronological, alphabetical or "in no particular order" is not ranked, even if the picks appear in a sequence. For a countdown (10 down to 1), set ranked true and give entries in order from No. 1.
- "publishedDate": YYYY-MM-DD if stated, else null.
- Report only what the page says. Do not add shows from memory.

Answer with JSON only: {"lists":[{"outlet":"","critic":"","url":"","publishedDate":null,"ranked":false,"staff":false,"entries":[""]}]}. If there are none, {"lists":[]}.

PAGE TEXT:
${text.slice(0, MAX_PAGE_CHARS)}`;
}

/** The lists in a model answer, or null when the answer is not the JSON asked for. */
function parseLlmJson(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    return Array.isArray(j.lists) ? j.lists : null;
  } catch { return null; }
}

// ── I/O ──────────────────────────────────────────────────────────────────────

async function askLlm(prompt) {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY not set');
  const { EXTRACTION_SONNET } = require('./lib/models');
  const { buildMessagesBody } = require('./lib/anthropic-request');
  const { finalResponseText } = require('./lib/anthropic-response-text');
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(buildMessagesBody({ model: EXTRACTION_SONNET, maxTokens: 8000, prompt })),
    signal: AbortSignal.timeout(180000),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`Claude HTTP ${res.status}: ${body.slice(0, 200)}`);
  return finalResponseText(JSON.parse(body).content);
}

/** Is this page about a run of the show in the collection's city in that year? Used before trusting a non-Playbill page's art. */
async function isCityRunPage(text, title, year, market) {
  const answer = await askLlm(`Below is the text of a web page. Is this page about a production of "${title}" performed in ${collectionMarket(market).runScope} during ${year}? A page about a run in another city, or a page listing many shows, is NO. Answer with one word: YES or NO.\n\n---\n${text}`);
  return /^\s*yes\b/i.test(String(answer || ''));
}

function textHash(text) {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

async function readPage(url) {
  const { fetchPage } = require('./lib/scraper');
  const r = await fetchPage(url, {});
  return htmlToText(typeof r === 'string' ? r : (r && (r.content || r.html)) || '');
}

/**
 * Where a page now lives when every provider answered with a different page of
 * the same site (BroadwayWorld republishes its running roundup under a new
 * dated URL and redirects the old one). Reads the scraper's url-mismatch audit:
 * the newest entry for this URL whose actual page is the same article on the same
 * host under a new date stamp, or another page of the same thread. Pure apart from its input list. Returns the URL or null.
 */
function movedTo(url, mismatchEntries) {
  let want;
  try { want = new URL(cleanUrl(url)); } catch { return null; }
  for (const e of [...(mismatchEntries || [])].reverse()) {
    if (!e || cleanUrl(e.requestedUrl || '') !== want.toString() || !e.actualUrl) continue;
    let got;
    try { got = new URL(e.actualUrl, want); } catch { continue; }
    if (got.hostname.replace(/^www\./, '') !== want.hostname.replace(/^www\./, '')) continue;
    if (got.pathname.replace(/\/$/, '') === want.pathname.replace(/\/$/, '')) continue;
    if (got.pathname.length <= 1) continue; // a homepage is not a move
    // Only the same article under a new date stamp (BroadwayWorld's -20261207 -> -20261212)
    // or a page of the same thread (/thread/x/2 -> /thread/x). Any other page is a provider
    // answering with the wrong article, never something to read in its place.
    const stem = p => p.replace(/\/$/, '').replace(/-?\d{6,8}$/, '');
    const a = want.pathname.replace(/\/$/, '');
    const b = got.pathname.replace(/\/$/, '');
    // or a Substack post search engines list without its /p/ (x.substack.com/slug -> /p/slug, BRO-10337).
    const sameThread = /^\/thread\/./.test(a) && /^\/thread\/./.test(b) && (a.startsWith(`${b}/`) || b.startsWith(`${a}/`));
    if (stem(a) !== stem(b) && b !== `/p${a}` && !sameThread) continue;
    return cleanUrl(got.toString());
  }
  return null;
}

/** Read a page, following it once if it moved. Returns { url, text }, plus askedUrl when it moved. */
async function readFollowingMove(url, read = readPage) {
  try {
    return { url, text: await read(url) };
  } catch (e) {
    const scraper = require('./lib/scraper');
    if (!scraper.wasUrlMismatch(url)) throw e;
    // The scraper owns this audit file (and its test override); read its path, never re-derive it.
    const auditPath = scraper.URL_MISMATCH_AUDIT_PATH;
    let entries = [];
    try { entries = JSON.parse(fs.readFileSync(auditPath, 'utf8')); } catch { /* no audit, cannot follow */ }
    const next = movedTo(url, entries);
    if (!next) throw e;
    console.warn(`[moved] ${url} is now ${next}; reading that (a roundup: update autoDiscover.roundupUrls)`);
    return { url: next, askedUrl: url, text: await read(next) };
  }
}

/**
 * Exit verdict for a run. A roundup page is the backbone (one page lists every
 * critic's list), so a roundup that could not be read is a failed run even when
 * search pages loaded: Dec 2026, the BroadwayWorld roundup failed every day for a
 * week while the run stayed green. Returns an error message or null.
 */
function runFailure({ attempted, failures, roundupFailures, searchOnly = false }) {
  if (roundupFailures && roundupFailures.length) return `roundup page(s) could not be read: ${roundupFailures.join(' | ')}`;
  if (searchOnly) {
    // No roundup to lean on (London), so a dead search is the whole source. One or two bad hits are not a broken run.
    const dead = failures.find(f => /^every search query failed/.test(f));
    if (dead) return dead;
    if (attempted < 3) return null;
  }
  if (attempted > 0 && failures.length >= attempted) return `every page failed (${failures.length}): ${failures.slice(0, 3).join(' | ')}`;
  return null;
}

async function searchCandidates(collection, knownUrls, failures = []) {
  const { serpQuery } = require('./lib/url-discovery');
  const out = [];
  let ok = 0;
  const dateRange = { dateMin: new Date(Date.now() - 10 * 86400000), dateMax: new Date() };
  for (const q of collection.autoDiscover.searchQueries || []) {
    try {
      const results = await serpQuery(q, { nbResults: 10, dateRange, preferSpeed: false, log: () => {} });
      for (const r of results || []) {
        const u = cleanUrl(r.url || r.link);
        if (u && !knownUrls.has(u) && isListCandidate(u, `${r.title || ''} ${r.snippet || ''}`, collection.year)) out.push(u);
      }
      ok++;
    } catch (e) { console.warn(`[search] "${q}" failed: ${e.message}`); }
  }
  const tried = (collection.autoDiscover.searchQueries || []).length;
  if (tried && !ok) failures.push(`every search query failed (${tried})`);
  return [...new Set(out)];
}

/** Drop query strings and fragments (Google adds ?srsltid=...) so a known URL matches. */
function cleanUrl(u) {
  try { const x = new URL(u); x.search = ''; x.hash = ''; return x.toString(); } catch { return u; }
}

/**
 * A search hit worth reading: its title or snippet names the year and reads
 * like a best-of list (never read from the URL: project rule), and its host
 * is not our own site, a forum or a social network.
 */
/** Our own site, a forum or a social network: never a critic's article. */
function blockedHost(url) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return true; }
  return /(^|\.)(broadwayscorecard\.com|westendscorecard\.com|reddit\.com|facebook\.com|twitter\.com|x\.com|threads\.net|wikipedia\.org|youtube\.com|tiktok\.com|instagram\.com)$|^forum\./.test(host);
}

function isListCandidate(url, text, year) {
  if (blockedHost(url)) return false;
  const hay = String(text || '').toLowerCase();
  if (!hay.includes(String(year))) return false;
  return /\bbest\b|top[ -]?10|top ten/.test(hay);
}

/** Do two or more of our shows of that city and year carry this title? Then matchShowId left it unmatched on purpose. */
function ambiguousTitle(title, shows, year, market) {
  const want = new Set(titleVariants(title));
  const inMarket = new Set(collectionMarket(market).categories);
  return shows.filter(s => inMarket.has(s.category)
    && (s.openingDate || s.previewsStartDate) // undated shows are ignored, as in matchShowId
    && (s.openingDate || s.previewsStartDate) <= `${year}-12-31`
    && (s.closingDate || '9999') >= `${year}-01-01`
    && titleVariants(s.title).some(v => want.has(v))).length > 1;
}

/**
 * Unmatched entries that still need art, one per title, skipping titles tried
 * within retryDays. tried maps normalized title -> YYYY-MM-DD of the last miss.
 */
function artDue(lists, tried, today, retryDays) {
  const seen = new Set();
  const out = [];
  const cutoff = new Date(Date.parse(`${today}T00:00:00Z`) - retryDays * 86400000).toISOString().slice(0, 10);
  for (const l of lists || []) {
    for (const e of l.entries || []) {
      const k = normalizeTitle(e.title);
      if (e.showId || e.image || !k || seen.has(k)) continue;
      seen.add(k);
      if (tried[k] && tried[k] > cutoff) continue;
      out.push(e);
    }
  }
  return out;
}

function loadShows() {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
  return Array.isArray(raw) ? raw : raw.shows;
}

/** Critics we carry reviews by, or null (rule off, said out loud) when reviews.json cannot be read. */
function loadKnownCritics() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'reviews.json'), 'utf8'));
    const names = knownCriticNames(Array.isArray(raw) ? raw : raw.reviews);
    if (names.size) return names;
  } catch { /* reported below */ }
  console.warn('::warning::data/reviews.json could not be read: self-published lists are not checked against critics we know this run');
  return null;
}

async function main() {
  const argv = process.argv.slice(2);
  if (hasHelpFlag(argv)) {
    console.log('Usage: node scripts/discover-collection-lists.js [--dry-run] [--no-search] [--no-art] [--collection=<slug>]\nFinds new year-end lists for active collections and adds them to data/collections.json.');
    return;
  }
  const arg = n => (argv.find(a => a.startsWith(`--${n}=`)) || '').split('=').slice(1).join('=') || null;
  const dryRun = argv.includes('--dry-run');
  const only = arg('collection');
  const today = new Date().toISOString().slice(0, 10);
  const data = JSON.parse(fs.readFileSync(COLLECTIONS_PATH, 'utf8'));
  const state = fs.existsSync(STATE_PATH) ? JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) : {};
  let shows = null; // loaded only when there is something to merge
  let knownCritics; // same
  let totalAdded = 0;
  let changed = false;
  let entriesChanged = false;

  const active = Object.entries(data.collections).filter(([slug, collection]) => {
    if (only) return slug === only;
    if (isActive(collection, today)) return true;
    console.log(`[${slug}] not active today, skipped`);
    return false;
  });
  if (active.length && !process.env.ANTHROPIC_API_KEY && !arg('page-file')) throw new Error('ANTHROPIC_API_KEY not set; cannot read lists');
  const maxArt = Math.floor(MAX_ART_PER_RUN / Math.max(1, active.length));

  // Collections run side by side, each with its own time budget and failure count (BRO-10525): New York
  // alone uses most of the 15 minutes, so in a row London would pay for its searches and read nothing,
  // and a London run where every page failed would hide behind New York's good ones.
  const runOne = async ([slug, collection]) => {
    const budget = createRunBudget(RUN_BUDGET_MIN);
    let artTries = 0;
    let attempted = 0;
    const failures = [];
    const roundupFailures = [];
    const auto = collection.autoDiscover || {};
    const checked = { ...(state[slug] || {}) };

    const pages = [];
    if (arg('page-file')) {
      pages.push({ url: arg('page-url') || 'file', text: htmlToText(fs.readFileSync(arg('page-file'), 'utf8')) });
    } else {
      const roundups = (auto.roundupUrls || []).map(cleanUrl);
      const known = new Set([...roundups, ...collection.lists.map(l => l.url), ...Object.keys(checked)].map(cleanUrl));
      const urls = [...roundups];
      if (!argv.includes('--no-search')) urls.push(...await searchCandidates(collection, known, failures));
      const roundupSet = new Set(roundups);
      // Roundups always get read; the page cap applies to search hits after them.
      for (const url of urls.slice(0, Math.max(MAX_PAGES_PER_RUN, roundups.length))) {
        if (!budget.canStartItem(MIN_REMAINING_MS_TO_START)) {
          console.warn(`[${slug}] run budget used up; remaining pages wait for the next run`);
          for (const u of urls.slice(urls.indexOf(url))) if (roundupSet.has(u)) roundupFailures.push(`${u}: run budget used up before fetching`);
          break;
        }
        attempted++;
        try {
          pages.push({ ...(await readFollowingMove(url)), ...(roundupSet.has(url) ? { roundup: true } : {}) });
        } catch (e) {
          failures.push(`fetch ${url}: ${e.message}`);
          if (roundupSet.has(url)) roundupFailures.push(`${url}: ${e.message}`);
          console.warn(`[${slug}] fetch ${url} failed: ${e.message}`);
        }
      }
    }

    const extracted = [];
    const readOk = new Map();
    let followedCount = 0;
    const followKey = `${slug}:follow`;
    const followState = (state[followKey] = { ...(state[followKey] || {}) });
    for (const p of pages) {
      if (!budget.canStartItem(MIN_REMAINING_MS_TO_START)) {
        console.warn(`[${slug}] run budget used up before reading ${p.url}; it is read next run`);
        for (const q of pages.slice(pages.indexOf(p))) if (q.roundup) roundupFailures.push(`${q.url}: run budget used up before reading`);
        break;
      }
      if (p.text.length < 300) {
        failures.push(`${p.url}: page text too short`);
        if (p.roundup) roundupFailures.push(`${p.url}: page text too short`);
        console.warn(`[${slug}] ${p.url}: page text too short, skipped`);
        continue;
      }
      const h = textHash(p.text);
      if (checked[p.url] === h) { console.log(`[${slug}] ${p.url}: unchanged since last read`); continue; }
      try {
        const prompt = buildPrompt(collection, p.url, p.text);
        // One retry: a long roundup's answer was cut short once and failed the run (Dec 16, BRO-9471).
        const lists = parseLlmJson(await askLlm(prompt)) || parseLlmJson(await askLlm(prompt));
        if (!lists) throw new Error('answer was not the JSON asked for (twice)');
        console.log(`[${slug}] ${p.url}: ${lists.length} lists found${lists.length ? `: ${lists.map(l => `${l && l.outlet} / ${l && l.critic}`).join('; ')}` : ''}`);
        for (const l of lists) extracted.push({ ...l, source: cleanUrl(p.url) === cleanUrl(l.url || '') ? 'original' : p.url, fromPage: p.url, pageText: p.text });
        let pending = false;
        if (!arg('page-file') && !p.followedFrom) {
          const follow = articleLinksToFollow(lists, p.text, {
            readUrls: pages.map(q => q.url),
            listUrls: collection.lists.map(l => l.url),
            followState,
          });
          for (const u of follow) {
            if (followedCount >= MAX_FOLLOW_PER_RUN || !budget.canStartItem(MIN_REMAINING_MS_TO_START)) { pending = true; break; }
            followedCount++;
            attempted++;
            followState[u] = { tries: ((followState[u] || {}).tries || 0) + 1, last: today };
            changed = true;
            try {
              pages.push({ ...(await readFollowingMove(u)), followedFrom: p.url });
              console.log(`[${slug}] following linked article ${u} (from ${p.url})`);
            } catch (e) {
              pending = true; // read the parent again next run so this link is retried
              failures.push(`fetch ${u}: ${e.message}`);
              console.warn(`[${slug}] fetch linked ${u} failed: ${e.message}`);
            }
          }
        }
        // Reading the same text again finds nothing new (a long page is cut at the
        // same place every time), so remember it unless a list from it must retry
        // or a linked article from it is still to be read.
        // A followed article is not remembered: it is read again only when its parent
        // page changes, at most MAX_FOLLOW_TRIES times, so a list rejected by a rule
        // that is later fixed is not locked out by an unchanged-text hash (BRO-9471).
        if (p.url !== 'file' && !pending && !p.followedFrom) readOk.set(p.url, h);
      } catch (e) {
        failures.push(`extract ${p.url}: ${e.message}`);
        if (p.roundup) roundupFailures.push(`extract ${p.url}: ${e.message}`);
        console.warn(`[${slug}] extract ${p.url} failed: ${e.message}`);
      }
    }

    shows = shows || loadShows();
    if (knownCritics === undefined) knownCritics = loadKnownCritics();
    // A roundup read at its new address counts as a roundup (shared URL) for this run too.
    const readAs = pages.filter(p => p.roundup).map(p => p.url);
    const forMerge = { ...collection, autoDiscover: { ...auto, roundupUrls: [...new Set([...(auto.roundupUrls || []), ...readAs])] } };
    const { collection: mergedRaw, added, skipped } = mergeExtracted(forMerge, extracted, shows, today, { knownCritics });
    const merged = { ...mergedRaw, autoDiscover: collection.autoDiscover };
    for (const s of skipped) console.log(`[${slug}] skipped ${s.outlet} / ${s.critic}: ${s.why}`);
    for (const [url, h] of pagesToRemember(readOk, extracted, skipped)) {
      checked[url] = h;
      // Remember the old address too, or every run pays to fetch it again while search still lists it.
      const asked = pages.find(p => p.url === url && p.askedUrl);
      if (asked) checked[asked.askedUrl] = h;
      changed = true;
    }
    for (const l of added) {
      const matched = l.entries.filter(e => e.showId).length;
      console.log(`[${slug}] NEW ${l.outlet} / ${l.critic}: ${l.entries.length} shows (${matched} matched to our pages)`);
    }
    // Every run, not only when a list is added: a show added to the site later
    // links its entries, and rows still unmatched get poster art.
    const linked = rematchEntries(merged.lists, (t, all, y, asOf) => matchShowId(t, all, y, asOf, merged.market), shows, merged.year);
    if (linked) { console.log(`[${slug}] linked ${linked} entr${linked === 1 ? 'y' : 'ies'} to show pages`); entriesChanged = true; }
    // --no-search skips art too: art lookups are paid searches. Only with an image
    // check configured; without one every lookup would be a wasted miss.
    if (!argv.includes('--no-art') && !argv.includes('--no-search') && !arg('page-file') && process.env.GEMINI_API_KEY) {
      const artKey = `${slug}:art`;
      const tried = { ...(state[artKey] || {}) };
      const due = artDue(merged.lists, tried, today, ART_RETRY_DAYS)
        // Two of our shows share this title (two Othellos): the critic's one is unknown, so no art.
        .filter(e => !ambiguousTitle(e.title, shows, merged.year, merged.market))
        .slice(0, Math.max(0, maxArt - artTries));
      for (const e of due) {
        if (!budget.canStartItem(MIN_REMAINING_MS_FOR_ART)) break;
        artTries++;
        try {
          const { serpQuery } = require('./lib/url-discovery');
          const { fetchPage } = require('./lib/scraper');
          // A dry run does the real lookup but saves into a scratch folder and changes nothing.
          const root = dryRun ? fs.mkdtempSync(path.join(require('os').tmpdir(), 'collection-art-')) : ROOT;
          const got = await findEntryArt({ title: e.title, year: merged.year, slug, root, serpQuery, fetchPage, market: merged.market, verify: geminiVerify, checkPage: (text, title, year) => isCityRunPage(text, title, year, merged.market) });
          if (dryRun) { console.log(`[${slug}] [dry-run] art for ${e.title}: ${got.image ? `found at ${got.imageSource}` : got.reason || got.error}`); continue; }
          if (got.image) {
            for (const l of merged.lists) for (const x of l.entries || []) if (!x.showId && !x.image && normalizeTitle(x.title) === normalizeTitle(e.title)) { x.image = got.image; x.imageSource = got.imageSource; }
            delete tried[normalizeTitle(e.title)];
            entriesChanged = true;
            console.log(`[${slug}] art for ${e.title}: ${got.image}`);
            // Save the entry with its image now, so a run cut short never commits a picture nothing points to.
            state[artKey] = tried;
            data.collections[slug] = merged;
            data._meta.lastUpdated = today;
            fs.writeFileSync(COLLECTIONS_PATH, `${JSON.stringify(data, null, 2)}\n`);
          } else if (got.error) {
            console.warn(`[${slug}] art for ${e.title} not tried: ${got.error}`); // a service was down: retry next run
          } else {
            tried[normalizeTitle(e.title)] = today;
            console.log(`[${slug}] no art for ${e.title}: ${got.reason}`);
          }
        } catch (err) {
          console.warn(`[${slug}] art for ${e.title} failed: ${err.message}`); // not remembered: retry next run
        }
        changed = true;
      }
      state[artKey] = tried;
    }
    data.collections[slug] = merged;
    state[slug] = checked;
    totalAdded += added.length;
    return runFailure({ attempted, failures, roundupFailures, searchOnly: !(auto.roundupUrls || []).length && !arg('page-file') });
  };
  const verdicts = (await Promise.allSettled(active.map(runOne)))
    .map((r, i) => [active[i][0], r.status === 'rejected' ? String((r.reason && r.reason.stack) || r.reason) : r.value])
    .filter(([, why]) => why);

  if ((totalAdded || entriesChanged) && !dryRun) {
    data._meta.lastUpdated = today;
    fs.writeFileSync(COLLECTIONS_PATH, `${JSON.stringify(data, null, 2)}\n`);
  }
  if (changed && !dryRun) fs.writeFileSync(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`);
  console.log(`${dryRun ? '[dry-run] ' : ''}${totalAdded} new list(s)`);
  // A roundup failed, or every page failed: a source or the LLM is broken. Go red so cron health sees it.
  if (verdicts.length) throw new Error(verdicts.map(([slug, why]) => `[${slug}] ${why}`).join('\n'));
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
}

module.exports = { unknownSelfPublisher, knownCriticNames, ranksOtherThanShows, isCopyOf, nearlySame, articleLinksToFollow, ambiguousTitle, artDue, isForumUrl, sameListByByline, bylineNames, movedTo, readFollowingMove, runFailure, pagesToRemember, cleanUrl, isListCandidate, matchShowId, titleVariants, mergeExtracted, invalidReason, shortOutlet, isActive, htmlToText, parseLlmJson, buildPrompt, listIdentity };
