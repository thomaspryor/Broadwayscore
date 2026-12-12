'use strict';
/**
 * Per-show row-cache lookups for rebuild inputs that CI rewrites on most runs (BRO-7766).
 *
 * data/review-texts/failed-fetches.json and data/nyt-critics-picks.json change on almost
 * every rebuild-fast run (new failures and retry stamps; _meta.lastUpdated and pageChecks).
 * In the row-cache manifest their whole-file hashes discarded every cached show (replayed
 * on 10 of 60 production runs, 2026-12-05/06). Like the critic registry (BRO-8543), both
 * are now read untracked and every in-loop read goes through a tracked lookup here, so a
 * show is rebuilt only when an answer it actually used changed.
 *
 * Rule for rebuild-all-reviews.js: inside the show loop, read failed-fetch entries only via
 * failedFetchFor() and NYT pick membership only via isNytCriticsPick().
 */
const fs = require('fs');
const reads = require('./critic-registry-reads');

let failedFetchMap = new Map();

/** Load failed-fetches.json (untracked) into the map failedFetchFor() answers from. Throws on a bad file. */
function loadFailedFetches(file) {
  const next = new Map();
  const ff = JSON.parse(reads.readUntracked(() => fs.readFileSync(file, 'utf8')));
  for (const entry of ff) if (entry && entry.reviewId) next.set(entry.reviewId, entry);
  failedFetchMap = next;
  return next.size;
}

/** The failed-fetches entry for `${showId}/${file}`, or undefined. Recorded for the show being rebuilt. */
const failedFetchFor = reads.defineLookup('failed-fetch', (reviewId) => failedFetchMap.get(reviewId));

let pickSet = () => new Set();
/**
 * Where isNytCriticsPick() reads the pick set: a function returning a Set of canonical URLs.
 * It is called inside readUntracked, so whatever files it reads stay out of the manifest; the
 * per-URL answers are what each show records.
 */
function setNytPickSource(getSet) {
  let memo = null;
  pickSet = () => memo || (memo = reads.readUntracked(getSet));
}

/** Is this canonical review URL an NYT Critic's Pick? Recorded for the show being rebuilt. */
const isNytCriticsPick = reads.defineLookup('nyt-critics-pick', (canonicalUrl) => pickSet().has(canonicalUrl));

module.exports = { loadFailedFetches, failedFetchFor, setNytPickSource, isNytCriticsPick };
