#!/usr/bin/env node
/**
 * merge-reddit-shards.js
 *
 * Merges Reddit sentiment shard output files into audience-buzz.json.
 * Each shard file (data/reddit-shards/shard-N.json) contains { showId: redditData }
 * for the shows processed by that shard.
 *
 * Usage:
 *   node scripts/merge-reddit-shards.js [--dry-run] [--cleanup]
 */

const fs = require('fs');
const path = require('path');
const { calculateCombinedScore, getDesignation } = require('./lib/audience-weighting');
const { loadAudienceBuzz, saveAudienceBuzz } = require('./lib/audience-buzz-write-guard');

const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `merge-reddit-shards.js — Merges Reddit sentiment shard output files into audience-buzz.json.

Usage:
  node scripts/merge-reddit-shards.js [options]
  node scripts/merge-reddit-shards.js --help, -h    print this usage and exit
`;
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const cleanup = args.includes('--cleanup');

const showsData = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/shows.json'), 'utf8'));
const showMapById = {};
for (const s of showsData.shows) showMapById[s.id] = s;
const shardDir = path.join(__dirname, '../data/reddit-shards');

// Multi-production guard: only the most recent production gets Reddit data
const mostRecentByTitle = {};
for (const s of showsData.shows) {
  const titleBase = s.title.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s*\(.*?\)\s*$/, '').trim();
  const existing = mostRecentByTitle[titleBase];
  if (!existing || (s.openingDate || '') > (existing.openingDate || '')) {
    mostRecentByTitle[titleBase] = s;
  }
}

function isMostRecentProduction(showId) {
  const show = showMapById[showId];
  if (!show) return true;
  const titleBase = show.title.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s*\(.*?\)\s*$/, '').trim();
  const newest = mostRecentByTitle[titleBase];
  return !newest || newest.id === showId;
}

function main() {
  // --help/-h checked before any real work (cousin of #260/#263/#264/#266 — see scripts/lib/cli-help.js).
  if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); return; }
  console.log('=== Reddit Shard Merger ===\n');

  // Read shard files
  if (!fs.existsSync(shardDir)) {
    console.log('No shard directory found. Nothing to merge.');
    return;
  }

  const shardFiles = fs.readdirSync(shardDir)
    .filter(f => f.startsWith('shard-') && f.endsWith('.json'))
    .sort();

  if (shardFiles.length === 0) {
    console.log('No shard files found. Nothing to merge.');
    return;
  }

  console.log(`Found ${shardFiles.length} shard files`);

  // Load all shard data
  let totalShows = 0;
  const allRedditData = {};

  for (const file of shardFiles) {
    const filePath = path.join(shardDir, file);
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const showCount = Object.keys(data).length;
      totalShows += showCount;
      console.log(`  ${file}: ${showCount} shows`);
      Object.assign(allRedditData, data);
    } catch (e) {
      console.error(`  Error reading ${file}: ${e.message}`);
    }
  }

  console.log(`\nTotal shows to merge: ${totalShows}`);

  // Load audience-buzz.json
  const audienceBuzz = loadAudienceBuzz();
  if (!audienceBuzz.shows) audienceBuzz.shows = {};

  // Merge Reddit data
  let merged = 0;
  let skipped = 0;
  let created = 0;

  for (const [showId, redditData] of Object.entries(allRedditData)) {
    // Multi-production guard: only assign to most recent production
    if (!isMostRecentProduction(showId)) {
      console.log(`  SKIP ${showId}: not the most recent production of this title`);
      skipped++;
      continue;
    }

    if (!audienceBuzz.shows[showId]) {
      // Show doesn't exist in buzz yet — create a skeleton entry
      audienceBuzz.shows[showId] = {
        designation: 'Shrugging',
        combinedScore: null,
        sources: {}
      };
      created++;
    }

    if (!audienceBuzz.shows[showId].sources) {
      audienceBuzz.shows[showId].sources = {};
    }

    audienceBuzz.shows[showId].sources.reddit = redditData;
    delete audienceBuzz.shows[showId].redditNoDataStreak; // data found: reset the no-data backoff

    // Recalculate combined score
    const sources = audienceBuzz.shows[showId].sources;
    const sd = showMapById[showId];
    const showInfo = sd ? { closingDate: sd.closingDate, status: sd.status, category: sd.category, previewsStartDate: sd.previewsStartDate, openingDate: sd.openingDate, transferOf: sd.transferOf } : undefined;
    const { score } = calculateCombinedScore(sources, showInfo);

    if (score !== null) {
      audienceBuzz.shows[showId].combinedScore = score;
      audienceBuzz.shows[showId].designation = getDesignation(score);
    }

    merged++;
  }

  console.log(`\nMerged: ${merged} shows`);
  console.log(`Created new entries: ${created}`);
  console.log(`Skipped: ${skipped}`);

  // Update metadata
  audienceBuzz._meta.lastUpdated = new Date().toISOString();
  audienceBuzz._meta.sources = ['Show Score', 'Mezzanine', 'Reddit'];
  audienceBuzz._meta.notes = 'Proportional weighting by reviewCount volume (max 80% single source)';

  if (!dryRun) {
    saveAudienceBuzz(audienceBuzz);
    console.log(`\nWrote audience-buzz.json`);

    // Clean up shard files
    if (cleanup) {
      for (const file of shardFiles) {
        fs.unlinkSync(path.join(shardDir, file));
      }
      try { fs.rmdirSync(shardDir); } catch (e) { /* dir might not be empty */ }
      console.log('Cleaned up shard files');
    }
  } else {
    console.log('\n(Dry run - no files written)');
  }
}

main();
