#!/usr/bin/env node
/**
 * Scrape Obie Award winners from obieawards.com, the awards' own year-by-year record.
 *
 * Until BRO-10106 this read Wikipedia's "notable winners" tables: 52 wins in all, and
 * nothing after 2019 although the Obies resumed in 2020 (the official site lists about
 * 35 honors every year). Obies have no nominees, so entries are winners only.
 *
 * Usage:
 *   node scripts/scrape-obie.js                    # dry run, 2014 to this year
 *   node scripts/scrape-obie.js --write
 *   node scripts/scrape-obie.js --write --min-year=1975
 *   node scripts/scrape-obie.js --write --force    # past the shrink guard
 */
const fs = require('fs');
const path = require('path');
const { writePrecursorJson, sleep, RATE_LIMIT_MS } = require('./lib/precursor-wikipedia');
const { yearUrl, parseObieYear } = require('./lib/obie-official');

const FIRST_YEAR = 1956;
/** No ceremony: 2021's season was judged with 2022's. */
const NO_CEREMONY = new Set([2021]);
/** The leanest real year (1957) lists 12 honors, some without a show. */
const MIN_WINS = 5;

const arg = (name) => (process.argv.find((a) => a.startsWith(`--${name}=`)) || '').split('=')[1];
const MIN_YEAR = Math.max(FIRST_YEAR, parseInt(arg('min-year'), 10) || 2014);
const THIS_YEAR = new Date().getFullYear();

/** Years already recorded: one of these can never be "no page yet". */
function storedYears() {
  const { data } = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/precursors/obie.json'), 'utf8'));
  return new Set(Object.values(data).flat().map((e) => e.year));
}

async function main() {
  const result = {};
  const stored = storedYears();
  const years = [];
  for (let year = MIN_YEAR; year <= THIS_YEAR; year++) {
    if (NO_CEREMONY.has(year)) continue;
    const url = yearUrl(year);
    const mayBeEmpty = year >= THIS_YEAR - 1 && !stored.has(year);
    const res = await fetch(url, { signal: AbortSignal.timeout(60000), headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BroadwayScorecardBot/1.0)' } });
    // A year has no page until its ceremony, which can run into the next; any other gap is a broken source.
    if (res.status === 404 && mayBeEmpty) { console.log(`${year}: no page yet`); continue; }
    if (!res.ok) throw new Error(`HTTP ${res.status} on ${url}`);
    const wins = parseObieYear(await res.text());
    if (wins.length < MIN_WINS && !mayBeEmpty) throw new Error(`${url}: only ${wins.length} wins read; the page layout probably changed`);
    if (wins.length < MIN_WINS) { console.log(`${year}: results not all posted yet`); continue; }
    console.log(`${year}: ${wins.length} wins`);
    years.push(year);
    const seen = new Set();
    for (const { category, show } of wins) {
      const key = `${category}::${show.toLowerCase()}`;
      if (seen.has(key)) continue; // two actors in one show are one Performance win for the show
      seen.add(key);
      (result[category] = result[category] || []).push({ year, winner: show });
    }
    await sleep(RATE_LIMIT_MS);
  }
  if (!years.length) throw new Error('no Obie year could be read');

  const out = writePrecursorJson('obie', result, {
    force: process.argv.includes('--force'),
    dryRun: !process.argv.includes('--write'),
    replaceFromYear: MIN_YEAR,
    meta: { source: 'obieawards.com', sourcePage: 'https://www.obieawards.com/events/', minYear: MIN_YEAR, note: 'Winners only: the Obies announce no nominees.' },
  });
  console.log(out.written
    ? `\nWrote ${out.fp} (${out.newCount} entries, was ${out.oldCount})`
    : `\nDry run; pass --write to overwrite (${out.newCount} entries vs baseline ${out.oldCount})`);
}

main().catch((e) => { console.error(e); process.exit(1); });
