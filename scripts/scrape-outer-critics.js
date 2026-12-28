#!/usr/bin/env node
/**
 * Outer Critics Circle results, every category, one list per year.
 *
 * Usage:
 *   node scripts/scrape-outer-critics.js                  # dry run, 2022 to now
 *   node scripts/scrape-outer-critics.js --write          # update data/precursors/outer-critics.json
 *   node scripts/scrape-outer-critics.js --year=2024 --write
 *   node scripts/scrape-outer-critics.js --min-year=2009 --write   # also the lists from 2009 to 2019
 *
 * Read from Wikipedia until Dec 2026, when it had deleted every year's page and
 * the run logged "MISSING page" and succeeded (BRO-10106). Wikipedia's last category
 * page was also a year off from 2022 on (it gave Suffs the 2023 award). A missing page
 * is now an error once the awards have been given (mid May).
 */

const { hasHelpFlag } = require('./lib/cli-help');

const FIRST_OFFICIAL = 2022;
/** The refresh job's usual --min-year. Those old lists don't change, so only a request for earlier years reads them. */
const ROUTINE_MIN_YEAR = 2014;
const official = (year) => `https://outercritics.org/outer-critics-circle-award-winners-${year - 1}-${year}/`;

const PLAYBILL = 'https://playbill.com/article';

/** Before the Circle's own site: the full lists as printed at the time. There were no awards in 2020 (honorees only) or 2021. */
const HISTORY = {
  2009: { list: `${PLAYBILL}/billy-elliot-carnage-ruined-and-avenger-are-outer-critics-circle-award-winners-com-160762` },
  2010: { list: `${PLAYBILL}/memphis-la-cage-zeta-jones-finneran-and-more-are-outer-critics-circle-award-winners-com-168485` },
  2011: { list: `${PLAYBILL}/war-horse-book-of-mormon-other-desert-cities-the-kid-are-outer-critics-circle-winners-com-179210` },
  2012: { list: `${PLAYBILL}/outer-critics-circle-winners-announced-once-and-one-man-two-guvnors-are-top-winners-com-193168` },
  2013: { list: `${PLAYBILL}/pippin-is-big-winner-of-2012-13-outer-critics-circle-awards-com-204640` },
  2014: { list: `${PLAYBILL}/64th-annual-outer-critics-circle-award-winners-announced-gentlemans-guide-wins-four-awards-com-218223` },
  2015: { list: `${PLAYBILL}/curious-incident-top-winner-at-outer-critics-circle-awards-com-348762` },
  2016: { list: `${PLAYBILL}/bright-star-and-the-humans-win-top-2016-ny-outer-critics-circle-awards-com-347165` },
  2017: { list: 'https://www.broadway.com/buzz/188386/anastasia-tops-list-of-2017-outer-critics-circle-award-nominations/', winners: 'https://variety.com/2017/legit/news/outer-critics-circle-awards-2017-full-list-1202417288/' },
  2018: { list: `${PLAYBILL}/spongebob-squarepants-leads-outer-critics-circle-nominations`, winners: `${PLAYBILL}/harry-potter-and-the-cursed-child-my-fair-lady-win-big-at-2018-outer-critics-circle-awards` },
  2019: { list: official(2019) },
};

/** Names the same award was also stored under, which counted it twice. */
const SECOND_NAMES = [
  'Outstanding Director of Play',
  'Outstanding Director of a Musical',
  'Outstanding Book of a Musical (Broadway or Off-Broadway)',
  'Outstanding New Score (Broadway or Off-Broadway)',
];

const USAGE = 'Usage: node scripts/scrape-outer-critics.js [--write] [--year=YYYY] [--min-year=YYYY]\n(reads 2022 to now; --min-year before 2014 adds the lists printed since then)';

async function main() {
  const { fetchHtml } = require('./lib/precursor-category-parser');
  const { writePrecursorJson, sleep, RATE_LIMIT_MS } = require('./lib/precursor-wikipedia');
  const { yearsThroughNow } = require('./lib/year-page-precursor');
  const { parseOccList, markWinners, toOccEntry } = require('./lib/occ-official');
  const write = process.argv.includes('--write');
  const yearArg = Number((process.argv.find((a) => a.startsWith('--year=')) || '').split('=')[1]);
  const minYear = Number((process.argv.find((a) => a.startsWith('--min-year=')) || '').split('=')[1]) || ROUTINE_MIN_YEAR;
  const now = new Date();
  const years = yearArg ? [yearArg] : [
    ...(minYear < ROUTINE_MIN_YEAR ? Object.keys(HISTORY).map(Number).filter((y) => y >= minYear) : []),
    ...yearsThroughNow(FIRST_OFFICIAL),
  ];

  const data = {};
  for (const year of years) {
    const { list, winners } = HISTORY[year] || { list: official(year) };
    let rows;
    try {
      rows = parseOccList(await fetchHtml(list));
      if (winners) rows = markWinners(rows, parseOccList(await fetchHtml(winners), { winnersOnly: true }));
    } catch (e) {
      const notYet = year === now.getFullYear() && now.getMonth() < 5;
      if (!/HTTP 404/.test(e.message) || !notYet) throw e;
      console.log(`${year}: no page yet`);
      continue;
    }
    const entries = Object.entries(rows).map(([category, r]) => [category, toOccEntry(year, r)]);
    const undecided = entries.filter(([, e]) => !e).map(([c]) => c);
    if (undecided.length === entries.length && entries.length && year === now.getFullYear()) {
      console.log(`${year}: nominations only so far`);
      continue;
    }
    if (entries.length < 20 || undecided.length) {
      throw new Error(`${list} gave ${entries.length} categories (expected at least 20), no winner for: ${undecided.join(', ') || 'none'}. Its layout changed`);
    }
    for (const [category, entry] of entries) (data[category] = data[category] || []).push(entry);
    console.log(`${year}: ${entries.length} categories`);
    await sleep(RATE_LIMIT_MS);
  }

  if (!Object.keys(data).length) return;
  const { newCount, oldCount } = writePrecursorJson('outer-critics', data, {
    dryRun: !write,
    force: process.argv.includes('--force'),
    dropCategories: yearArg ? [] : SECOND_NAMES,
    meta: { source: 'outercritics.org; lists printed by Playbill, Variety and Broadway.com before 2019; Wikipedia for earlier years', sourcePages: years.map(official).slice(-3) },
  });
  console.log(`outer-critics.json: ${oldCount} to ${newCount} category-years${write ? '' : ' (dry run; pass --write)'}`);
}

if (require.main === module) {
  if (hasHelpFlag(process.argv)) console.log(USAGE);
  else main().catch((e) => { console.error(`::error::${e.message}`); process.exit(1); });
}

module.exports = { official, HISTORY, SECOND_NAMES };
