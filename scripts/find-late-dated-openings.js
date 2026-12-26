#!/usr/bin/env node
/**
 * Print (comma-joined) the opening-night candidates whose opening date arrived
 * late: opened after the normal lookback but within the late window, never
 * drafted, ready, and not already in a sent West End roundup (BRO-9409).
 * Used by opening-night-broadcast.yml "Find recently opened shows".
 *
 * Usage: node scripts/find-late-dated-openings.js --lookback=2
 * Prints nothing when there are none. Never exits non-zero on bad data.
 */
'use strict';
require('./lib/cli-help').exitOnHelp(module);

const fs = require('fs');
const path = require('path');
const { lateDatedOpenings } = require('./lib/roundup-covered-drafts');

const lookbackArg = process.argv.find((a) => a.startsWith('--lookback='));
const lookbackDays = lookbackArg ? parseInt(lookbackArg.split('=')[1], 10) : 2;
const read = (f, fb) => { try { return JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', f), 'utf8')); } catch { return fb; } };

try {
  // Fail closed: with no tracker every old show would look never-drafted.
  const sentRaw = read('opening-night-sent.json', null);
  if (!sentRaw || !sentRaw.shows) throw new Error('data/opening-night-sent.json missing or unreadable');
  const showsRaw = read('shows.json', { shows: [] });
  const reviewsRaw = read('reviews.json', []);
  const reviews = Array.isArray(reviewsRaw) ? reviewsRaw : (reviewsRaw.reviews || []);
  const ids = lateDatedOpenings({
    shows: showsRaw.shows || showsRaw,
    sentShows: sentRaw.shows,
    issues: read('newsletter-state.json', { issues: [] }).issues || [],
    reviews: Array.isArray(reviews) ? reviews : Object.values(reviews),
    lookbackDays: Number.isFinite(lookbackDays) ? lookbackDays : 2,
  });
  for (const id of ids) process.stderr.write(`Late-dated opening (date arrived after the ${lookbackDays}-day window): ${id}\n`);
  if (ids.length) process.stdout.write(ids.join(','));
} catch (e) {
  process.stderr.write(`::warning::late-dated opening check failed (${e.message})\n`);
}
