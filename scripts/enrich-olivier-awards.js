#!/usr/bin/env node
/**
 * Refresh every show's Olivier honors in awards.json from Wikipedia.
 *
 * Reads all theatre category pages plus the newest ceremonies' own pages, decides
 * which show pages each honor belongs to (scripts/lib/olivier-attribution.js), and
 * replaces the stored Olivier node of every show, so an honor credited to the wrong
 * production is taken back. Nothing is written unless every page was read.
 */

const fs = require('fs');
const path = require('path');
const { loadShows, saveShows } = require('./lib/shows-write-guard');
const { fetchHtml } = require('./lib/precursor-category-parser');
const { sleep } = require('./lib/precursor-wikipedia');
const { parseOlivierPage, parseCeremonyPage, preferCeremonyPage, attributeOliviers, applyOliviers } = require('./lib/olivier-attribution');
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `enrich-olivier-awards.js: refresh awards.json with Olivier Award data from Wikipedia.

Usage:
  node scripts/enrich-olivier-awards.js [--dry-run] [--force]
  node scripts/enrich-olivier-awards.js --help, -h    print this usage and exit

  --dry-run  report, write nothing
  --force    write even when far fewer honors were found than are stored
`;
const AWARDS_PATH = path.join(__dirname, '..', 'data', 'awards.json');
const WIKI = 'https://en.wikipedia.org/wiki/';

/** Every category page the Olivier article links, bar dance and opera (audit-award-category-coverage.js compares the two). */
const PAGES = [
  'Laurence_Olivier_Award_for_Best_New_Musical',
  'Laurence_Olivier_Award_for_Best_New_Play',
  'Laurence_Olivier_Award_for_Best_Musical_Revival',
  'Laurence_Olivier_Award_for_Best_Revival',
  'Laurence_Olivier_Award_for_Best_Entertainment_or_Comedy_Play',
  'Laurence_Olivier_Award_for_Best_Family_Show',
  'Laurence_Olivier_Award_for_Outstanding_Achievement_in_an_Affiliate_Theatre',
  'Laurence_Olivier_Award_for_Outstanding_Achievement_in_a_Musical',
  'Laurence_Olivier_Award_for_Outstanding_Musical_Contribution',
  'Laurence_Olivier_Award_for_Best_Actor',
  'Laurence_Olivier_Award_for_Best_Actress',
  'Laurence_Olivier_Award_for_Best_Actor_in_a_Musical',
  'Laurence_Olivier_Award_for_Best_Actress_in_a_Musical',
  'Laurence_Olivier_Award_for_Best_Actor_in_a_Supporting_Role',
  'Laurence_Olivier_Award_for_Best_Actress_in_a_Supporting_Role',
  'Laurence_Olivier_Award_for_Best_Actor_in_a_Supporting_Role_in_a_Musical',
  'Laurence_Olivier_Award_for_Best_Actress_in_a_Supporting_Role_in_a_Musical',
  'Laurence_Olivier_Award_for_Best_Performance_in_a_Musical',
  'Laurence_Olivier_Award_for_Best_Performance_in_a_Supporting_Role',
  'Laurence_Olivier_Award_for_Best_Performance_in_a_Supporting_Role_in_a_Musical',
  'Laurence_Olivier_Award_for_Actor_of_the_Year_in_a_New_Play',
  'Laurence_Olivier_Award_for_Actor_of_the_Year_in_a_Revival',
  'Laurence_Olivier_Award_for_Actress_of_the_Year_in_a_New_Play',
  'Laurence_Olivier_Award_for_Actress_of_the_Year_in_a_Revival',
  'Laurence_Olivier_Award_for_Supporting_Artist_of_the_Year',
  'Laurence_Olivier_Award_for_Best_Comedy_Performance',
  'Laurence_Olivier_Award_for_Best_Company_Performance',
  'Laurence_Olivier_Award_for_Best_Newcomer_in_a_Play',
  'Laurence_Olivier_Award_for_Most_Promising_Performer',
  'Laurence_Olivier_Award_for_Most_Promising_Playwright',
  'Laurence_Olivier_Award_for_Best_Director',
  'Laurence_Olivier_Award_for_Best_Director_of_a_Play',
  'Laurence_Olivier_Award_for_Best_Director_of_a_Musical',
  'Laurence_Olivier_Award_for_Best_Theatre_Choreographer',
  'Laurence_Olivier_Award_for_Best_Set_Design',
  'Laurence_Olivier_Award_for_Best_Set_Designer',
  'Laurence_Olivier_Award_for_Best_Costume_Design',
  'Laurence_Olivier_Award_for_Best_Lighting_Design',
  'Laurence_Olivier_Award_for_Best_Sound_Design',
];

/** Won only the public-vote Olivier (Most Popular Show), which has no category page here. */
const AUDIENCE_AWARD_WINNERS = new Set(['wicked-west-end-2021']);

async function fetchPage(slug) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetchHtml(WIKI + slug);
    } catch (e) {
      if (attempt === 4 || /HTTP 404/.test(e.message)) throw e;
      await sleep(attempt * 5000);
    }
  }
}

async function main() {
  const argv = process.argv.slice(2);
  if (hasHelpFlag(argv)) { console.log(USAGE); return; }
  const dryRun = argv.includes('--dry-run');
  const awardsData = JSON.parse(fs.readFileSync(AWARDS_PATH, 'utf8'));
  const showsData = loadShows();
  const { shows } = showsData;

  const source = {};
  for (const slug of PAGES) {
    const category = slug.replace('Laurence_Olivier_Award_for_', '').replace(/_/g, ' ');
    source[category] = parseOlivierPage(await fetchPage(slug));
    const entries = source[category].flatMap((y) => y.entries);
    console.log(`${category}: ${entries.length} entries (${entries.filter((e) => e.won).length} winners), newest ${source[category].at(-1)?.year}`);
    if (!entries.some((e) => e.won)) throw new Error(`no winner read from ${slug}: its layout changed, nothing written`);
    // Every past ceremony has a winner in each category, so several without one means a new way of marking them.
    const noWinner = source[category].slice(0, -1).filter((y) => y.year !== 2021 && !y.entries.some((e) => e.won)).map((y) => y.year);
    if (noWinner.length > 3) throw new Error(`${slug}: no winner read for ${noWinner.join(', ')}, nothing written`);
    await sleep(300);
  }
  const thisYear = new Date().getUTCFullYear();
  for (const year of [thisYear - 2, thisYear - 1, thisYear]) {
    try {
      const filled = preferCeremonyPage(source, year, parseCeremonyPage(await fetchPage(`${year}_Laurence_Olivier_Awards`)));
      console.log(`${year} ceremony page: read ${filled.read} categories, ${filled.added.length} not yet on their own pages${filled.added.length ? ` (${filled.added.join(', ')})` : ''}`);
    } catch (e) {
      if (year !== thisYear || !/HTTP 404/.test(e.message)) throw e;
      console.log(`${year} ceremony page: not published yet`);
    }
  }

  const newest = Math.max(...Object.values(source).flat().map((y) => y.year));
  console.log(`\nNewest ceremony read: ${newest}`);
  for (const [category, years] of Object.entries(source)) {
    const entries = years.find((y) => y.year === newest)?.entries;
    if (entries) console.log(`  ${category}: ${entries.length} nominees, winner ${entries.filter((e) => e.won).map((e) => [e.people, e.show].filter(Boolean).join(', ')).join(' / ') || 'none yet'}`);
  }

  const wins = () => Object.values(awardsData.shows).reduce((n, e) => n + (e.olivier?.wins?.length || 0), 0);
  const winsBefore = wins();
  const honors = attributeOliviers(source, shows);
  const { added, changed, removed, before, after } = applyOliviers(awardsData.shows, honors);
  console.log(`\nMatched: ${after} honors on ${honors.size} shows (stored before: ${before})`);
  console.log(`Shows gaining Olivier data: ${added.length} | changed: ${changed.length} | taken back: ${removed.length}${removed.length ? ` (${removed.join(', ')})` : ''}`);
  if ((after < before * 0.9 || wins() < winsBefore * 0.9) && !argv.includes('--force')) {
    throw new Error(`only ${after} honors (${wins()} wins) found, ${before} (${winsBefore}) are stored: not writing (--force to override)`);
  }

  // The "Olivier Award Winning Shows" row reads this tag, for running shows only. It comes
  // off a London show that was up for awards and won none; one with no honors keeps its tag.
  const toTag = shows.filter((s) => (s.status === 'open' || s.status === 'previews')
    && honors.get(s.id)?.wins.length && !(s.tags || []).includes('olivier-winner'));
  console.log(`olivier-winner tags to add: ${toTag.length}${toTag.length ? ` (${toTag.map((s) => s.id).join(', ')})` : ''}`);

  const toUntag = shows.filter((s) => (s.status === 'open' || s.status === 'previews') && /west-end$/.test(s.category || '')
    && honors.get(s.id)?.wins.length === 0 && !AUDIENCE_AWARD_WINNERS.has(s.id) && (s.tags || []).includes('olivier-winner'));
  console.log(`olivier-winner tags to take off: ${toUntag.length}${toUntag.length ? ` (${toUntag.map((s) => s.id).join(', ')})` : ''}`);

  if (dryRun) { console.log('\n(dry run: no files written)'); return; }
  if (added.length || changed.length || removed.length) {
    awardsData._meta.lastUpdated = new Date().toISOString();
    if (!awardsData._meta.sources.includes('Wikipedia (Olivier Awards)')) awardsData._meta.sources.push('Wikipedia (Olivier Awards)');
    fs.writeFileSync(AWARDS_PATH, JSON.stringify(awardsData, null, 2) + '\n');
    console.log('\nawards.json updated.');
  } else {
    console.log('\nNo Olivier changes.');
  }
  if (toTag.length || toUntag.length) {
    for (const show of toTag) show.tags = [...(show.tags || []), 'olivier-winner'];
    for (const show of toUntag) show.tags = show.tags.filter((t) => t !== 'olivier-winner');
    saveShows(showsData);
  }
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });

module.exports = { PAGES };
