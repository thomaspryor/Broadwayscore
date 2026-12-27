'use strict';
/**
 * tb-unmatched-index.js (BRO-9655): Talkin' Broadway's past-reviews list entries that matched no tracked show,
 * kept as a rolling committed file so the weekly census can offer them to the catalogue-gap step as one more
 * New York source. Titles, review URLs and dates only; never review text. "Unmatched" means no tracked show
 * opened inside the collector's window with that title (an older tracked show also lands here; the census
 * buckets those as held or gap by its own matcher).
 *
 * All functions are PURE. The collector reads the list pages it already reads; no extra session or page.
 */

const FILE_REL = 'data/audit/tb-unmatched-index.json';
const WINDOW_DAYS = 400;
const MAX_ENTRIES = 1500;
const DAY = 86400000;

const KEPT_WHY = new Set(['no-tracked-show', 'date-outside-run']); // not tracked, or tracked but reviewed outside its run (an untracked revival); the census matcher decides
const keyOf = (url) => String(url || '').replace(/[#?].*$/, '').replace(/\/+$/, '').toLowerCase();
const day = (d) => (d instanceof Date ? d : new Date(d)).toISOString().slice(0, 10);

/**
 * Entries the collector read whose title matched no tracked show. `entries` carry date/section/rank; `skipped` is
 * planCollection's list ({url,title,why}); joined back by URL. Only DATED entries are kept: the Broadway list links
 * carry no date, and measured 2026-12-20 its first 80 unmatched titles were 2024-25 shows (860, Art, Beaches), so a
 * firstSeen date would file old shows as new. An undated link has no honest date to offer the census.
 */
function unmatchedFromPlan(entries, skipped) {
  const wanted = new Set((skipped || []).filter((s) => KEPT_WHY.has(s.why)).map((s) => keyOf(s.url)));
  const out = new Map();
  for (const e of entries || []) {
    const k = keyOf(e.url);
    if (!wanted.has(k) || out.has(k) || !e.title) continue;
    if (!e.date) continue;
    out.set(k, { url: e.url, title: String(e.title).trim(), date: e.date || null, section: e.section || null });
  }
  return [...out.values()];
}

/**
 * Merge fresh entries into the previous file doc and apply the rolling window. firstSeen is kept from the first
 * run (audit only; the date is the list date). Drops entries dated before now - windowDays, then the oldest
 * (by date, then firstSeen) beyond maxEntries. Sorted newest first so a rewrite with no change is byte-identical.
 */
function mergeWindow(prev, fresh, { now = new Date(), windowDays = WINDOW_DAYS, maxEntries = MAX_ENTRIES } = {}) {
  const today = day(now);
  const byKey = new Map();
  for (const e of (prev && prev.entries) || []) if (e.date) byKey.set(keyOf(e.url), e); // an undated row has no honest date
  for (const f of fresh || []) {
    const k = keyOf(f.url);
    const old = byKey.get(k);
    byKey.set(k, { url: f.url, title: f.title, date: f.date || (old && old.date) || null, section: f.section || (old && old.section) || null, firstSeen: (old && old.firstSeen) || today });
  }
  const cutoff = day(new Date(new Date(today).getTime() - windowDays * DAY));
  const eff = (e) => e.date;
  const kept = [...byKey.values()].filter((e) => eff(e) >= cutoff)
    .sort((a, b) => eff(b).localeCompare(eff(a)) || a.url.localeCompare(b.url))
    .slice(0, maxEntries);
  return { generatedFor: 'talkinbroadway past-reviews list entries matching no tracked show (BRO-9655); titles and URLs only', windowDays, maxEntries, entries: kept };
}

/** Census enumeration items from the file doc: bare titles dated by the list date. */
function toCensusItems(doc) {
  return ((doc && doc.entries) || []).map((e) => ({
    url: e.url, headline: e.title, publishDate: e.date || e.firstSeen,
  }));
}

/**
 * What the collector does with one run's read: the doc to write, or null (and why). A run where no list page
 * returned links writes nothing, so a failed crawl cannot prune.
 */
function planWrite(prev, entries, skipped, listPagesRead, { now = new Date() } = {}) {
  const fresh = unmatchedFromPlan(entries, skipped);
  const undated = (skipped || []).filter((s) => KEPT_WHY.has(s.why)).length - fresh.length;
  if (!listPagesRead) return { doc: null, fresh, undated, why: 'no list page returned links' };
  return { doc: mergeWindow(prev, fresh, { now }), fresh, undated, why: null };
}

/**
 * Census enumeration from the file. readFile(path) returns text. A missing, unparsable or empty file is an incomplete
 * read ("page 1: fetch failed"), never a complete zero, so the last good report stays. A file whose newest entry is
 * older than staleDays gets a plain note (the collector may have stalled); that does not mark the read incomplete.
 */
function enumerateFromFile(file, readFile, { now = new Date(), staleDays = 30 } = {}) {
  let doc;
  try { doc = JSON.parse(readFile(file)); } catch (e) { return { items: [], notes: [`page 1: fetch failed (${file}: ${e.code || e.message})`] }; }
  const items = toCensusItems(doc);
  if (!items.length) return { items, notes: [`page 1: fetch failed (${file} lists no entries)`] };
  const newest = items.map((i) => i.publishDate).sort().pop();
  const age = Math.floor((new Date(day(now)).getTime() - new Date(newest).getTime()) / DAY);
  return { items, notes: age > staleDays ? [`newest entry ${newest} is ${age} days old; the collector may have stalled`] : [] };
}

module.exports = { planWrite, enumerateFromFile, FILE_REL, WINDOW_DAYS, MAX_ENTRIES, unmatchedFromPlan, mergeWindow, toCensusItems };
