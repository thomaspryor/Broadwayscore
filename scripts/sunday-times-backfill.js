#!/usr/bin/env node
/**
 * BRO-10447: file the Sunday Times reviews found on The Times' Sunday index
 * (sunday-times-backfill-fetch.js fills the cache). Each show's outcome is kept
 * in data/audit/sunday-times-backfill.json; a settled show is never searched again.
 * Usage: node scripts/sunday-times-backfill.js --cache=DIR --review-texts=DIR [--write]
 *        node scripts/sunday-times-backfill.js --coverage
 */
'use strict';
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');
const lib = require('./lib/sunday-times-backfill');

const arg = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || `=${d}`).split('=').slice(1).join('=');
const DATA = path.join(__dirname, '..', 'data');
const LEDGER = path.join(DATA, 'audit', 'sunday-times-backfill.json');
const load = (f, k) => { const j = JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8')); return j[k] || j; };

function main() {
  const shows = load('shows.json', 'shows');
  const reviews = load('reviews.json', 'reviews');
  if (process.argv.includes('--coverage')) {
    for (const [y, c] of Object.entries(lib.coverageByYear(shows, reviews))) {
      console.log(`${y}: ${c.held}/${c.shows} (${Math.round((100 * c.held) / c.shows)}%)`);
    }
    return;
  }
  const cache = arg('cache', '');
  const textsDir = arg('review-texts', '');
  if (!cache || !textsDir) throw new Error('--cache=DIR and --review-texts=DIR are required');
  const write = process.argv.includes('--write');
  const readCache = (f) => JSON.parse(fs.readFileSync(path.join(cache, f), 'utf8'));
  const index = readCache('sundays.json');
  const byUrl = readCache('articles.json');
  const articles = Object.entries(byUrl).map(([url, a]) => ({ url, ...a }));
  const missing = lib.missingShows(shows, reviews);
  let ledger = {};
  try { ledger = JSON.parse(fs.readFileSync(LEDGER, 'utf8')).shows; } catch { /* first run */ }

  const titles = new Map();
  for (const s of missing) for (const d of lib.sundaysFor(s.openingDate)) titles.set(d, [...(titles.get(d) || []), s.title]);
  const unread = [];
  for (const [d, links] of Object.entries(index)) {
    for (const l of links) if (!byUrl[l.url] && lib.isCandidateLink(l, titles.get(d) || [])) unread.push({ ...l, date: d });
  }
  const readSundays = new Set(Object.keys(index));

  const { createOrMergeReviewFile } = require('./lib/review-file-writer');
  const { criticForInitials } = require('./lib/times-round-up');
  const counts = {};
  for (const show of missing) {
    if (['found', 'none'].includes(ledger[show.id]?.outcome)) continue;
    const held = reviews.filter((r) => r.showId === show.id && r.outletId === 'times-uk').map((r) => r.url);
    const hit = lib.pickArticle(show, articles, held);
    const entry = { outcome: lib.outcomeFor(show, hit, readSundays, unread), searchedOn: new Date().toISOString().slice(0, 10) };
    if (hit && hit.section) {
      const { text, stars, cut } = hit.section;
      const signed = text.trim().match(/[.!?…’”"')]\s+([A-Z]{2,3})$/);
      const critic = (signed && criticForInitials(signed[1], hit.byline)) || (!/,| and /.test(hit.byline || '') && hit.byline) || 'Unknown';
      const res = createOrMergeReviewFile(show.id, {
        outlet: 'The Sunday Times', outletId: 'sunday-times', criticName: critic, url: hit.url, source: 'sunday-times-backfill',
        // One column URL is shared by the shows it reviews, each filing only its own part.
        fields: { fullText: text, publishDate: hit.date, ...(stars ? { originalScore: stars } : {}), ...(cut ? { allowCrossShowUrl: true } : {}) },
      }, { dryRun: !write, reviewTextsDir: textsDir });
      Object.assign(entry, { url: hit.url, date: hit.date, critic, match: hit.how, write: res.action, ...(res.reason ? { reason: res.reason } : {}), ...(res.heldOutRule ? { heldOutRule: res.heldOutRule } : {}) });
      // A refused write is not a held review: leave it to be looked at again.
      if (res.action === 'skipped') entry.outcome = 'refused';
      console.log(`RESULT ${show.id} | ${critic} | ${hit.date} | ${hit.how}${cut ? ' cut' : ''} ${stars || ''} ${text.length}c | ${res.action} ${res.reason || ''} ${res.heldOutRule || ''} | ${hit.headline}`);
    } else if (hit) {
      Object.assign(entry, { url: hit.url, date: hit.date });
      console.log(`RESULT ${show.id} | NEEDS-SPLIT | ${hit.url}`);
    }
    counts[entry.outcome] = (counts[entry.outcome] || 0) + 1;
    ledger[show.id] = entry;
  }
  console.log(JSON.stringify(counts));
  if (write) fs.writeFileSync(LEDGER, `${JSON.stringify({ shows: ledger }, null, 2)}\n`);
}

if (require.main === module) main();
