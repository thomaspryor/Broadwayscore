#!/usr/bin/env node
/**
 * Lucille Lortel Award nominations + winners from the awards' own site,
 * lortelaward.com (Off-Broadway, 1986 to now).
 *
 * Usage:
 *   node scripts/scrape-lortel.js                   # dry run, prints what would change
 *   node scripts/scrape-lortel.js --write           # update data/precursors/lortel.json
 *   node scripts/scrape-lortel.js --min-year=2014
 *
 * Read from Wikipedia until Dec 2026, when it had deleted 20 of the 21 pages
 * (BRO-10106). Rows already stored are kept unless the site contradicts them;
 * the rules are in scripts/lib/lortel-official.js.
 */

const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help');

const SITE = 'https://lortelaward.com';
const FIRST_YEAR_PAGE = 2001;

/** Winners-list pages, by stored category name. */
const WINNERS_PAGES = {
  'Outstanding Play': ['outstanding-play'],
  'Outstanding Musical': ['outstanding-musical'],
  'Outstanding Revival': ['outstanding-revival'],
  'Outstanding Solo Show': ['outstanding-solo-show'],
  'Outstanding Alternative Theater Experience': ['outstanding-alternative-theater-experience'],
  'Outstanding Director': ['outstanding-director'],
  'Outstanding Choreographer': ['outstanding-choreographer'],
  'Outstanding Ensemble': ['outstanding-ensemble'],
  'Outstanding Lead Performer in a Play': ['lead-performer-in-a-play'],
  'Outstanding Lead Performer in a Musical': ['lead-performer-in-a-musical'],
  'Outstanding Featured Performer in a Play': ['featured-performer-in-a-play'],
  'Outstanding Featured Performer in a Musical': ['featured-performer-in-a-musical'],
  // Plays and musicals shared the acting awards until 2013, on their own page.
  'Outstanding Lead Actor in a Play': ['lead-actor', 'lead-actor-in-a-play'],
  'Outstanding Lead Actress in a Play': ['lead-actress', 'lead-actress-in-a-play'],
  'Outstanding Featured Actor in a Play': ['featured-actor', 'featured-actor-in-a-play'],
  'Outstanding Featured Actress in a Play': ['featured-actress', 'featured-actress-in-a-play'],
  'Outstanding Lead Actor in a Musical': ['lead-actor-in-a-musical'],
  'Outstanding Lead Actress in a Musical': ['lead-actress-in-a-musical'],
  'Outstanding Featured Actor in a Musical': ['featured-actor-in-a-musical'],
  'Outstanding Featured Actress in a Musical': ['featured-actress-in-a-musical'],
  'Outstanding Scenic Design': ['scenic-design'],
  'Outstanding Costume Design': ['costume-design'],
  'Outstanding Lighting Design': ['lighting-design'],
  'Outstanding Sound Design': ['sound-design'],
  'Outstanding Projection Design': ['projection-design'],
};

const USAGE = 'Usage: node scripts/scrape-lortel.js [--write] [--min-year=YYYY] [--force]';

async function main() {
  const { fetchHtml } = require('./lib/precursor-category-parser');
  const { writePrecursorJson, sleep, RATE_LIMIT_MS, PRECURSORS_DIR } = require('./lib/precursor-wikipedia');
  const { parseYearPage, parseWinnersPage, resolveYear } = require('./lib/lortel-official');
  const minYear = Number((process.argv.find((a) => a.startsWith('--min-year=')) || '--min-year=1986').split('=')[1]);
  const write = process.argv.includes('--write');
  const thisYear = new Date().getFullYear();

  const byYear = {};
  for (let year = Math.max(minYear, FIRST_YEAR_PAGE); year <= thisYear; year++) {
    try {
      byYear[year] = parseYearPage(await fetchHtml(`${SITE}/${year}-nominees/`));
    } catch (e) {
      // No ceremony in 2021, and this year's page appears with its nominations.
      if (!/HTTP 404/.test(e.message) || (year !== 2021 && year !== thisYear)) throw e;
      byYear[year] = {};
      console.log(`${year}: no page yet`);
      continue;
    }
    const n = Object.keys(byYear[year]).length;
    if (n < 10) throw new Error(`${SITE}/${year}-nominees/ gave ${n} categories (expected at least 10): its layout changed`);
    await sleep(RATE_LIMIT_MS);
  }

  const listed = {};
  for (const [category, pages] of Object.entries(WINNERS_PAGES)) {
    listed[category] = [];
    for (const page of pages) {
      listed[category].push(...parseWinnersPage(await fetchHtml(`${SITE}/${page}/`)));
      await sleep(RATE_LIMIT_MS);
    }
    if (listed[category].length === 0) throw new Error(`${SITE}/${pages[0]}/ lists no winners: its layout changed`);
  }

  // A category the site adds must not pass unseen (that is how three went missing).
  const unknown = new Set(Object.values(byYear).flatMap((y) => Object.keys(y)).filter((c) => !WINNERS_PAGES[c]));
  if (unknown.size > 0) throw new Error(`lortelaward.com lists categories we do not collect: ${[...unknown].join(', ')}`);

  const stored = JSON.parse(fs.readFileSync(path.join(PRECURSORS_DIR, 'lortel.json'), 'utf8')).data;
  const result = {};
  for (const category of Object.keys(WINNERS_PAGES)) {
    const years = new Set([...listed[category].map((l) => l.year), ...Object.keys(byYear).map(Number)]);
    result[category] = [];
    for (const year of [...years].filter((y) => y >= minYear).sort()) {
      const before = (stored[category] || []).find((e) => e.year === year);
      const entry = resolveYear({
        year, category, stored: before,
        rows: (byYear[year] || {})[category],
        listed: listed[category].filter((l) => l.year === year),
      });
      if (!entry) continue;
      const names = (e) => (e.winnerEntries || []).map((w) => `${w.person} (${w.show})`).join(' + ') || (e.winners || [e.winner]).join(' + ');
      console.log(`${year} ${category}: ${before ? names(before) : 'not stored'} -> ${names(entry)}`);
      result[category].push(entry);
    }
  }

  const out = writePrecursorJson('lortel', result, {
    force: process.argv.includes('--force'),
    dryRun: !write,
    meta: { source: SITE, minYear },
  });
  console.log(`${out.written ? 'Wrote' : 'Dry run:'} ${out.newCount} entries (was ${out.oldCount})`);
}

if (require.main === module) {
  if (hasHelpFlag(process.argv)) console.log(USAGE);
  else main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { WINNERS_PAGES };
