'use strict';
const { toDateMs } = require('./date-utils');
// venue-write-guard-ok: venue text is copied into a candidate hint only; nothing here writes shows.json
/**
 * BRO-9644: turn the weekly outlet-census catalogue gaps into a short list of New York shows to add.
 *
 * The census (scripts/outlet-census.js) files a review it cannot match to any show in shows.json as 'catalog-gap'.
 * Until now nothing acted on that list: the 14 small New York shows added by hand under BRO-9589 sat in it (or in
 * no census bucket at all) for weeks. This module is the decision step: PURE, no file or network access.
 *
 * Rule (docs/specs/off-off-broadway-plan.md, Option A): add a show once 2 or more reviews exist (the census sees
 * critic-list mentions elsewhere, so only the review route is decided here). So a candidate is a title that 2+
 * distinct outlets reviewed within 60 days of each other, that shows.json does not already hold for that run, and
 * that does not read as a concert, reading, gala, awards night or other non-production. A title with one outlet is
 * 'watching' and is re-decided from the whole census the next week (no state: the second review promotes it).
 *
 * What it can NOT do: see a review the census put in another bucket (not-review, out-of-window, held-unmatched) or
 * an outlet the census does not read. The measured recall on the 14 BRO-9589 shows is in
 * tests/unit/catalog-gap-promote.test.mjs and on the BRO-9644 card. Validation against Playbill/TDF/venue pages
 * (scripts/validate-show-venue.js, CLAUDE.md rule 3) stays with the session that adds the row.
 */
const { foldDiacritics } = require('./title-match');

const DAY = 86400000;
// A review the census could not place: no show matched ('catalogGaps'), or only shows whose run does not contain the
// review date ('outOfWindow': a production of a known title that we do not hold, e.g. a 2026 Uncle Vanya next to the 2024 one).
const GAP_BUCKETS = ['catalogGaps'];
const DEFAULTS = { minOutlets: 2, windowDays: 60, maxNew: 8, sinceDate: null, buckets: GAP_BUCKETS };

const norm = (s) => foldDiacritics(String(s || '')).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// Words that carry no title identity. 'review' and venue-ish words are in here so "Review: X at The Flea" ~ "X".
const STOP = new Set(('the a an and of in on at to for with by from as is are be this that review reviews off broadway ' +
  'theatre theater new york nyc city play musical production opens open show shows his her its it their our your you who ' +
  'what when where why how not no or but into out up one two world premiere').split(' '));
// A headline about something other than a staged production: the census 'catalog-gap' bucket still contains them.
const NOT_A_TITLE_RE = /[\u201C\u201D"]\s*[^\u201C\u201D"]{25,}|\b(?:tickets and listings|listings|best (?:off-broadway )?(?:shows|plays|musicals)|things to do)\b/i;
const NON_PRODUCTION_RE = /\b(?:in concert|concert|recital|symphony|orchestra|philharmonic|chorale|oratorio|quintet|sextet|quartet|trio|jazz|ballet|dance company|awards?|gala|benefit|festival|reading|cabaret|podcast|interview|obituary|tribute|masterclass|lecture|exhibit(?:ion)?|film|movie|album|book review|tour(?:ing)?|diary)\b/i;
const PLACE_PHRASES = new Set(['carnegie hall', 'lincoln center', 'west end', 'west end theatre', 'park avenue', 'lucille lortel', 'classic stage', 'stage company', 'under the radar', 'at the 92nd street y', 'new york city']);

// Outlet decoration that is not the title: "Off-Broadway Review:", "Theatre in Review:", a trailing "(The Flea Theater)".
const HEADLINE_PREFIX_RE = /^(?:(?:off[- ]off[- ]broadway|off[- ]broadway|broadway|bww|nyc|theat(?:re|er) in)\s+)?(?:review|reviews|critic'?s notes?)\s*[|:\u2013\u2014-]\s*/i;
function cleanHeadline(h) {
  let t = String(h || '').trim();
  for (let i = 0; i < 2; i++) t = t.replace(HEADLINE_PREFIX_RE, '');
  return t.replace(/\s*\([^)]*\)\s*$/, '').trim();
}

/** The token run an item offers: its cleaned headline only. A URL is never read for a title (CLAUDE.md section 3, REVIEW.md check 4). */
function itemTokens(g) {
  const h = norm(cleanHeadline(g.headline)).split(' ').filter(Boolean);
  return h.length ? [h] : [];
}

function longestCommonRun(a, b) {
  let best = [];
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      let k = 0;
      while (i + k < a.length && j + k < b.length && a[i + k] === b[j + k]) k++;
      if (k > best.length) best = a.slice(i, i + k);
    }
  }
  return best;
}

const sigWords = (tokens) => tokens.filter((w) => !STOP.has(w) && w.length >= 3);

/**
 * Does a shared run of tokens look like a production title rather than a phrase two headlines happen to share?
 * Two significant words (or a 3+ token run with one, "to have and to hold"), or a whole short headline on both sides.
 */
function runIsTitleLike(run, a, b) {
  const sig = sigWords(run);
  if (PLACE_PHRASES.has(run.join(' '))) return false;
  if (sig.length >= 2) return true;
  if (sig.length === 1 && run.length >= 4) return true; // "to have and to hold"
  // A one-word title ("Obit") counts only when it is the entire cleaned headline on at least one side.
  return sig.length === 1 && sig[0].length >= 4 && (run.length === a.length || run.length === b.length);
}

/** Held-title index: every show's significant title words, so "Waiting for Lefty" finds "Clifford Odets' Waiting for Lefty". */
function heldIndex(shows) {
  const rows = [];
  const byWord = new Map();
  for (const sh of shows || []) {
    const t = String(sh.title || '');
    const variants = new Set([norm(t), norm(t.split(/\s*[:;]\s*/)[0])]);
    for (const v of variants) {
      const sig = sigWords(v.split(' '));
      if (!sig.length) continue;
      const row = { key: v, sig: new Set(sig), openingDate: sh.openingDate || null, closingDate: sh.closingDate || null };
      rows.push(row);
      for (const w of row.sig) { if (!byWord.has(w)) byWord.set(w, []); byWord.get(w).push(row); }
    }
  }
  return { rows, byWord };
}

function venueKeys(shows) {
  const set = new Set();
  for (const sh of shows || []) { const v = norm(sh.venue); if (v) set.add(v); }
  return set;
}

/** True when shows.json already carries a show whose title contains (or is contained by) this phrase for a run the reviews fall in. */
function alreadyHeld(phrase, firstReview, held) {
  const sig = sigWords(phrase.split(' '));
  if (!sig.length) return false;
  const t = Date.parse(`${firstReview}T00:00:00Z`);
  const seen = new Set();
  for (const w of sig) {
    for (const r of held.byWord.get(w) || []) {
      if (seen.has(r)) continue;
      seen.add(r);
      const subset = sig.every((x) => r.sig.has(x)) || (r.sig.size >= 2 && [...r.sig].every((x) => sig.includes(x)));
      if (!subset) continue;
      // A one-word overlap alone is too loose: both sides need 2+ significant words, or the same single word.
      if (sig.length < 2 && r.sig.size !== sig.length) continue;
      if (!r.openingDate) return true; // an undated row of that title: do not add a twin
      const open = Date.parse(`${r.openingDate}T00:00:00Z`);
      const close = r.closingDate ? Date.parse(`${r.closingDate}T00:00:00Z`) : open + 400 * DAY;
      if (t >= open - 60 * DAY && t <= Math.max(close, open) + 120 * DAY) return true;
    }
  }
  return false;
}

// Prefer an exact decision, then allow a trailing headline article.
function findDisposition(dispositions, phrase) {
  const get = (key) => dispositions instanceof Map ? dispositions.get(key) : (Object.hasOwn(dispositions, key) ? dispositions[key] : undefined);
  return get(phrase) || (/ the$/.test(phrase) ? get(phrase.slice(0, -4)) : undefined);
}

/**
 * @param {Array<{outletId: string, catalogGaps: Array<{url, headline, publishDate}>}>} reports census reports
 * @param {Array<{title, venue?, openingDate?, closingDate?}>} shows shows.json rows (what we already carry)
 * @param {object} [options]  minOutlets, windowDays, maxNew, sinceDate ('YYYY-MM-DD': ignore older review items),
 *                            dispositions (Map/obj titleKey -> {decision}) for titles a person already decided
 * @returns {{candidates: object[], watching: object[], capped: object[], skipped: object[], stats: object}}
 */
function proposeCatalogGapShows(reports, shows, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const dispositions = o.dispositions instanceof Map ? o.dispositions : new Map(Object.entries(o.dispositions || {}));
  const held = heldIndex(shows);
  const venues = venueKeys(shows);
  const items = [];
  for (const r of reports || []) {
    for (const g of o.buckets.flatMap((b) => r[b] || [])) {
      if (!g || !g.url || !g.publishDate) continue;
      if (o.sinceDate && g.publishDate < o.sinceDate) continue;
      if (NON_PRODUCTION_RE.test(`${g.headline || ''}`)) continue;
      if (NOT_A_TITLE_RE.test(g.headline || '') || String(g.headline || '').split(/\s+/).length > 22) continue; // a quoted sentence or a listings page, not a review title
      items.push({ outletId: r.outletId, url: g.url, headline: g.headline || '', publishDate: g.publishDate, tokens: itemTokens(g) });
    }
  }

  // Link two items from different outlets that share a title-like run and were published close together.
  const phrases = new Map(); // phrase -> { items: Set<index> }
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i]; const b = items[j];
      if (a.outletId === b.outletId) continue;
      const gap = Math.abs(toDateMs(a.publishDate) - toDateMs(b.publishDate));
      if (!Number.isFinite(gap) || gap > o.windowDays * DAY) continue;
      let run = [];
      for (const ta of a.tokens) {
        for (const tb of b.tokens) {
          const r = longestCommonRun(ta, tb);
          if (r.length > run.length && runIsTitleLike(r, ta, tb)) run = r;
        }
      }
      if (!run.length) continue;
      const key = run.join(' ');
      if (!phrases.has(key)) phrases.set(key, new Set());
      phrases.get(key).add(i); phrases.get(key).add(j);
    }
  }
  // Two phrases that are one title ("waiting for lefty" / "review waiting for lefty"): keep the shorter, merge members.
  const keys = [...phrases.keys()].sort((x, y) => x.length - y.length);
  const merged = new Map();
  for (const k of keys) {
    const parent = [...merged.keys()].find((p) => ` ${k} `.includes(` ${p} `));
    if (parent) for (const i of phrases.get(k)) merged.get(parent).add(i);
    else merged.set(k, new Set(phrases.get(k)));
  }

  const skipped = [];
  const candidates = [];
  for (const [phrase, idxs] of merged) {
    const members = [...idxs].map((i) => items[i]);
    const outlets = [...new Set(members.map((m) => m.outletId))];
    const dates = members.map((m) => m.publishDate).sort();
    const row = { phrase, title: titleCase(phrase), outlets, reviews: new Set(members.map((m) => m.url)).size, firstReview: dates[0], lastReview: dates[dates.length - 1], urls: [...new Set(members.map((m) => m.url))], headlines: members.map((m) => m.headline).slice(0, 4) };
    if (outlets.length < o.minOutlets) continue;
    if (venues.has(phrase)) { skipped.push({ ...row, reason: 'phrase is a venue name' }); continue; }
    if (alreadyHeld(phrase, row.firstReview, held)) { skipped.push({ ...row, reason: 'already in shows.json for this run' }); continue; }
    const d = findDisposition(dispositions, phrase);
    if (d) { skipped.push({ ...row, reason: `already decided: ${d.decision || d}` }); continue; }
    candidates.push(row);
  }
  candidates.sort((a, b) => b.outlets.length - a.outlets.length || b.lastReview.localeCompare(a.lastReview) || a.phrase.localeCompare(b.phrase));
  const picked = candidates.slice(0, o.maxNew);
  return {
    candidates: picked,
    capped: candidates.slice(o.maxNew),
    skipped,
    stats: { items: items.length, linkedPhrases: merged.size, candidates: candidates.length, picked: picked.length },
  };
}

function titleCase(phrase) {
  const small = new Set(['a', 'an', 'the', 'of', 'and', 'to', 'in', 'on', 'at', 'for', 'or']);
  return phrase.split(' ').map((w, i) => (i > 0 && small.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(' ');
}

/** The week's one-line health verdict: fail loudly when the gap step is blind or the count jumps. */
function gapHealthVerdict({ reportsRead, reportsExpected, newestReportAgeDays, candidateCount, history = [], jumpFactor = 3, jumpFloor = 6, maxAgeDays = 9 }) {
  const problems = [];
  if (!reportsRead) problems.push('no census report could be read');
  else if (reportsExpected && reportsRead < Math.ceil(reportsExpected * 0.6)) problems.push(`only ${reportsRead} of ${reportsExpected} census reports could be read`);
  if (newestReportAgeDays != null && newestReportAgeDays > maxAgeDays) problems.push(`newest census report is ${Math.round(newestReportAgeDays)} days old (weekly run did not refresh it)`);
  const past = history.filter((n) => Number.isFinite(n)).slice(-6);
  if (past.length >= 3) {
    const sorted = [...past].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    if (candidateCount >= jumpFloor && candidateCount > Math.max(1, median) * jumpFactor) problems.push(`candidate count jumped to ${candidateCount} (recent median ${median})`);
  }
  return { ok: problems.length === 0, problems };
}

module.exports = { findDisposition, proposeCatalogGapShows, gapHealthVerdict, itemTokens, longestCommonRun, runIsTitleLike, NON_PRODUCTION_RE };
