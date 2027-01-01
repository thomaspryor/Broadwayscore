'use strict';
/**
 * Which older NYT reviews still need one look at their own page for the
 * "Critic's Pick" label, and what we learned (BRO-10461).
 *
 * The daily passes read reviews from the last 3 days and the newest spotlight
 * page, so an older review we add later was never checked. Each article is read
 * once; the verdict is kept in data/audit/nyt-pick-page-checks.json so it is
 * never paid for twice. A page we could not read is a failure, never a "no".
 * All functions here are pure.
 */
const { canonicalPickUrl, isFlagged } = require('./nyt-pick-refresh-needed');

// Only dated article links: the old treview.html?... pages share one path.
const DATED_RE = /^https?:\/\/(?:www\.|theater2?\.)?nytimes\.com(\/\d{4}\/\d{2}\/\d{2}\/\S+?)(?:%20)?$/i;
const MAX_FAILS = 3;
// The 3-day pass (nyt-pick-refresh-needed.js) owns fresh reviews: NYT can add the label a day late.
const MIN_AGE_MS = 4 * 24 * 60 * 60 * 1000;

const isNyt = (r) => Boolean(r) && /^nytimes(?:$|-)/.test(String(r.outletId || ''));

/** '/2009/04/16/theater/reviews/16norm.html' for any scheme, host or query of the same article; null if not a dated link. */
function articlePath(url) {
  const m = DATED_RE.exec(canonicalPickUrl(url));
  return m ? m[1].toLowerCase() : null;
}

const publishedMs = (key) => Date.parse(key.slice(1, 11).replace(/\//g, '-'));

/**
 * Articles not on the pick list and not settled in the ledger, newest first.
 * `stored` keeps every form of the link we hold, because the rebuild matches
 * the list against the stored link exactly. `restore` is every stored link of an
 * article already known to be a pick that the list lacks: a lost push or a
 * second form of the link must not drop a pick the ledger calls settled.
 * @returns {{todo: {key: string, fetchUrl: string, stored: string[]}[], restore: string[], uncheckable: string[]}}
 */
function articlesToCheck({ shows, pickUrls, ledger = {}, excluded = [], now = new Date() }) {
  const onFile = new Set((pickUrls || []).map(canonicalPickUrl));
  const picked = new Set([...onFile].map(articlePath).filter(Boolean));
  const notPicks = new Set(excluded.map(articlePath).filter(Boolean));
  const byKey = new Map();
  const restore = new Set();
  const uncheckable = new Set();
  for (const { reviews } of shows) {
    for (const r of reviews) {
      if (!isNyt(r) || isFlagged(r) || !r.url) continue;
      const stored = canonicalPickUrl(r.url);
      const key = articlePath(stored);
      if (!key) { uncheckable.add(stored); continue; }
      if (notPicks.has(key)) continue;
      const seen = ledger[key];
      if (picked.has(key) || (seen && seen.verdict === 'pick')) {
        if (!onFile.has(stored)) restore.add(stored);
        continue;
      }
      if (seen && (seen.verdict || (seen.fails || 0) >= MAX_FAILS)) continue;
      if (now.getTime() - publishedMs(key) < MIN_AGE_MS) continue;
      if (!byKey.has(key)) byKey.set(key, { key, fetchUrl: `https://www.nytimes.com${DATED_RE.exec(stored)[1]}`, stored: [] });
      const entry = byKey.get(key);
      if (!entry.stored.includes(stored)) entry.stored.push(stored);
    }
  }
  const todo = [...byKey.values()].sort((a, b) => (a.key < b.key ? 1 : -1));
  return { todo, restore: [...restore].sort(), uncheckable: [...uncheckable].sort() };
}

/** Ledger with one page's outcome folded in: 'pick', 'no', 'unclear' (the label is on the page but not above the headline), or null for a page we could not read. */
function recordOutcome(ledger, key, verdict, now = new Date()) {
  const prev = ledger[key] || {};
  const at = now.toISOString().slice(0, 10);
  return { ...ledger, [key]: verdict ? { verdict, at } : { fails: (prev.fails || 0) + 1, at } };
}

module.exports = { articlePath, articlesToCheck, recordOutcome, MAX_FAILS };
