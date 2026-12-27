'use strict';
/**
 * BRO-9414: a show's own review texts as synopsis evidence.
 *
 * A closed regional / Off-Broadway run often has no listing page and no SERP
 * hits, so generateSynopsisWithLLM answered UNKNOWN or the grounding judge saw
 * nothing. Its reviews describe the plot. This module reads the show's review
 * texts (data/review-texts/<showId>/*.json, private repo) and returns short
 * excerpts the prompt and the grounding judge can use as evidence. Excerpts
 * are evidence only: the synopsis is written in the model's own words.
 *
 * Pure apart from reading the directory given.
 */

const fs = require('fs');
const path = require('path');
const { foldDiacritics } = require('./title-match');

const DEFAULT_DIR = path.join(__dirname, '..', '..', 'data', 'review-texts');
const BAD_FLAGS = ['wrongProduction', 'wrongShow', 'isRoundupArticle'];
const MIN_WORDS = 150;

function listReviewFiles(showId, dir = DEFAULT_DIR) {
  if (!showId || /[\\/]/.test(showId)) return [];
  const sub = path.join(dir, showId);
  try {
    return fs.readdirSync(sub).filter(f => f.endsWith('.json') && f !== 'index.json').map(f => path.join(sub, f));
  } catch { return []; }
}

/** Number of review files for a show (cheap: a directory listing, no parsing). */
function countReviewFiles(showId, dir = DEFAULT_DIR) {
  return listReviewFiles(showId, dir).length;
}

function norm(t) {
  return foldDiacritics(String(t || '').toLowerCase()).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

// A review of a same-titled show filed under this id would pass the flags: require the title in the text.
function mentionsTitle(text, title) {
  const t = norm(title).split(' ').slice(0, 4).join(' ');
  return !t || norm(text).includes(t);
}

function usableText(r, title) {
  if (!r || typeof r.fullText !== 'string') return null;
  if (BAD_FLAGS.some(f => r[f])) return null;
  const text = r.fullText.replace(/\s+/g, ' ').replace(/"{2,}/g, "'").trim();
  if (text.split(' ').length < MIN_WORDS) return null;
  if (!mentionsTitle(text, title)) return null;
  return text;
}

function usableReviews(showId, { dir = DEFAULT_DIR, title } = {}) {
  const rows = [];
  for (const file of listReviewFiles(showId, dir)) {
    let r;
    try { r = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    const text = usableText(r, title);
    if (text) rows.push({ outlet: r.outlet || r.outletId || 'review', text });
  }
  return rows.sort((a, b) => b.text.length - a.text.length);
}

/**
 * Up to `max` excerpts (each ~`chars` long) from the show's longest usable
 * reviews, as {title, snippet} rows shaped like SERP results. The excerpt
 * starts at the first mention of the title: a review's opening is often opinion.
 */
function loadReviewEvidence(showId, { dir = DEFAULT_DIR, max = 3, chars = 1200, title } = {}) {
  return usableReviews(showId, { dir, title }).slice(0, max).map(r => {
    const key = norm(title).split(' ').sort((a, b) => b.length - a.length)[0];
    const at = key ? r.text.toLowerCase().indexOf(key) : -1;
    const start = at > 200 ? at - 200 : 0;
    return { title: `${showId}: ${r.outlet} review of this production`, snippet: r.text.slice(start, start + chars) };
  });
}

/** True when the synopsis repeats a run of `n` consecutive words from any review (copyright guard). */
function copiesReviewText(synopsis, showId, { dir = DEFAULT_DIR, title, n = 6 } = {}) {
  const words = norm(synopsis).split(' ');
  if (words.length < n) return false;
  const grams = new Set();
  for (let i = 0; i + n <= words.length; i++) grams.add(words.slice(i, i + n).join(' '));
  for (const r of usableReviews(showId, { dir, title })) {
    const rw = norm(r.text).split(' ');
    for (let i = 0; i + n <= rw.length; i++) if (grams.has(rw.slice(i, i + n).join(' '))) return true;
  }
  return false;
}

/** Shows with usable review evidence first (then by review-file count), stable otherwise. */
function sortReviewsFirst(shows, { count = s => usableReviews(s.id, { title: s.title }).length } = {}) {
  return shows
    .map((s, i) => ({ s, i, n: count(s) }))
    .sort((a, b) => (b.n > 0) - (a.n > 0) || b.n - a.n || a.i - b.i)
    .map(x => x.s);
}

module.exports = { countReviewFiles, loadReviewEvidence, copiesReviewText, sortReviewsFirst, DEFAULT_DIR };
