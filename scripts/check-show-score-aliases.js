#!/usr/bin/env node
/**
 * check-show-score-aliases.js (BRO-9172 acceptance check)
 *
 * Show Score bills four closed Broadway shows under names the generic page
 * checks refuse, so the scraper deleted their curated URLs. The fix is a
 * reviewed per-show alias in scripts/lib/show-score-page-check.js
 * (PAGE_ALIASES). This script checks the wiring with the same shared logic the
 * scraper uses:
 *   - every card show (and every other alias entry) has an alias whose show id
 *     exists in data/shows.json;
 *   - data/show-score-urls.json maps the show to exactly the alias's page;
 *   - showScoreValidationTitle() returns the alias title for that page and the
 *     show's own title for a different page or a different page name.
 * It also prints whether data/audience-buzz.json has sources.showScore for the
 * show. That part is informational: the next live scrape fills it in.
 *
 * Usage: node scripts/check-show-score-aliases.js
 * Exit codes: 0 wiring correct / 1 wiring wrong / 2 input missing or unreadable.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { PAGE_ALIASES, pageAliasFor, showScoreValidationTitle } = require('./lib/show-score-page-check');

const ROOT = path.join(__dirname, '..');
const CARD_SHOW_IDS = [
  'tina-2019',
  'cirque-du-soleil-paramour-2016',
  'shuffle-along-or-the-making-of-the-musical-sensation-of-1921-and-all-that-followed-2016',
  'wolf-hall-parts-one-and-two-2015',
];
const SS_ORIGIN = 'https://www.show-score.com';

function readJson(rel) {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  } catch (e) {
    console.error(`Cannot read ${rel}: ${e.message}`);
    process.exit(2);
  }
}

if (process.argv.includes('--help')) {
  console.log('Usage: node scripts/check-show-score-aliases.js\nChecks the BRO-9172 Show Score page aliases against data/show-score-urls.json and data/shows.json.');
  process.exit(0);
}

const shows = readJson('data/shows.json').shows || [];
const urls = (readJson('data/show-score-urls.json').shows) || {};
let buzz = null;
try { buzz = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/audience-buzz.json'), 'utf8')); } catch { /* informational only */ }
const buzzShows = buzz ? (buzz.shows || buzz) : null;

const byId = new Map(shows.map(s => [s.id, s]));
const ids = [...new Set([...CARD_SHOW_IDS, ...Object.keys(PAGE_ALIASES)])];
const problems = [];

for (const id of ids) {
  const show = byId.get(id);
  const alias = PAGE_ALIASES[id];
  const curated = urls[id];
  const lines = [];
  if (!show) problems.push(`${id}: not in data/shows.json`);
  if (!alias) problems.push(`${id}: no PAGE_ALIASES entry`);
  if (show && alias) {
    const want = `${SS_ORIGIN}${alias.path}`;
    if (curated !== want) problems.push(`${id}: show-score-urls.json has ${JSON.stringify(curated || null)}, want ${want}`);
    if (!pageAliasFor(show, want)) problems.push(`${id}: alias does not apply to its own page ${want}`);
    if (showScoreValidationTitle(show, want, alias.title) !== alias.title) problems.push(`${id}: alias title not used for its own page`);
    // Narrowness: a different page or page name falls back to the show's own title.
    if (showScoreValidationTitle(show, `${want}-2`, alias.title) !== show.title) problems.push(`${id}: alias leaks to another URL path`);
    if (showScoreValidationTitle(show, want, 'Some Other Show') !== show.title) problems.push(`${id}: alias leaks to another page name`);
    lines.push(`alias "${alias.title}" -> ${alias.path}`, `curated ${curated ? 'yes' : 'NO'}`);
  }
  const ss = buzzShows && buzzShows[id] && buzzShows[id].sources && buzzShows[id].sources.showScore;
  lines.push(buzzShows ? (ss ? `audience-buzz showScore ${ss.score}% (${ss.reviewCount} reviews)` : 'audience-buzz showScore missing (filled by the next live scrape)') : 'audience-buzz.json not available');
  console.log(`${id}\n  ${lines.join('\n  ')}`);
}

if (problems.length) {
  console.log(`\nFAIL: ${problems.length} problem(s)`);
  for (const p of problems) console.log(`  - ${p}`);
  process.exit(1);
}
console.log(`\nOK: ${ids.length} Show Score page alias(es) wired (alias + curated URL).`);
