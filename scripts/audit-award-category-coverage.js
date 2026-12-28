#!/usr/bin/env node
/**
 * audit-award-category-coverage.js: does any award body give a category we don't
 * collect, do we collect one that scores nothing, has a source page disappeared, or
 * has a body stopped updating? (BRO-10106). Runs daily as a
 * check-corpus-drift.js AUDITS entry.
 *
 * Exit codes: 0 all covered; 1 a gap, or an article could not be read (printed as
 * such, never counted as covered).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help');
const { fetchHtml } = require('./lib/precursor-category-parser');
const { madeByCurrentRules } = require('./lib/award-category-canonical');
const { classifyCategory, KNOWN_UNSCORED_CATEGORIES } = require('./lib/classify-category');
const {
  BODIES, PAGE_LIST_SCRAPERS, linkedCategories, uncoveredCategories, unscoredCategories, wikipediaPages, missingTitles, staleBodies,
} = require('./lib/award-category-coverage');

const PRECURSORS_DIR = path.join(__dirname, '..', 'data', 'precursors');
const USAGE = `Usage: node scripts/audit-award-category-coverage.js

Compares each award body's category list on Wikipedia with the ones we collect
and score, looks up every source page, and checks each body has its latest
year. Exit 0 covered; 1 gap or unreadable article.
Fix: add the page to the body's scraper (and classify-category.js), or list it
with a reason in scripts/lib/award-category-coverage.js. A page that is gone needs
another source (see scrape-lortel.js), then its line removed from the scraper.`;

async function main() {
  const problems = [];
  for (const body of BODIES) {
    try {
      const html = await fetchHtml(`https://en.wikipedia.org/wiki/${body.article}`);
      const source = body.collected ? body.collected() : fs.readFileSync(path.join(__dirname, body.scraper), 'utf8');
      const listed = linkedCategories(html, body.prefix).length;
      if (listed === 0) problems.push(`${body.name}: could not check, the article lists no category pages`);
      for (const c of uncoveredCategories(body, html, source)) problems.push(`${body.name}: not collected: ${c.replace(/_/g, ' ')}`);
      console.log(`${body.name}: ${listed} categories listed`);
    } catch (e) {
      problems.push(`${body.name}: could not check (${e.message})`);
    }
  }
  try {
    const from = new Map(); // page -> scraper
    for (const f of PAGE_LIST_SCRAPERS) for (const t of wikipediaPages(fs.readFileSync(path.join(__dirname, f), 'utf8'))) from.set(t.replace(/_/g, ' '), f);
    const titles = [...from.keys()];
    for (let i = 0; i < titles.length; i += 50) {
      const answer = JSON.parse(await fetchHtml(`https://en.wikipedia.org/w/api.php?action=query&format=json&redirects=1&titles=${encodeURIComponent(titles.slice(i, i + 50).join('|'))}`));
      if (!answer.query) throw new Error('no answer');
      for (const t of missingTitles(answer)) problems.push(`source page gone: ${t} (${from.get(t) || 'moved'})`);
    }
    console.log(`${titles.length} source pages looked up`);
  } catch (e) {
    problems.push(`source pages: could not check (${e.message})`);
  }
  const newest = {};
  for (const file of fs.readdirSync(PRECURSORS_DIR).filter((f) => f.endsWith('.json') && f !== 'pulitzer-historic.json')) {
    const { data } = JSON.parse(fs.readFileSync(path.join(PRECURSORS_DIR, file), 'utf8'));
    if (!data) continue;
    newest[file.replace('.json', '')] = Math.max(...(Array.isArray(data) ? data : Object.values(data).flat()).map((e) => Number(e.year)).filter(Boolean));
    if (Array.isArray(data)) continue;
    for (const c of unscoredCategories(Object.keys(data), classifyCategory, KNOWN_UNSCORED_CATEGORIES)) {
      problems.push(`${file}: collected but scores nothing: ${c}`);
    }
  }
  problems.push(...staleBodies(newest));
  if (!madeByCurrentRules(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'awards.json'), 'utf8')))) {
    problems.push('awards.json was not made by the current rules: run update-precursor-awards.yml');
  }
  if (problems.length === 0) return console.log('Every award category is collected and scored, or skipped on purpose; every source page exists and every body is up to date.');
  console.log(`${problems.length} award category problem(s):`);
  for (const p of problems) console.log(`  ${p}`);
  process.exitCode = 1;
  return undefined;
}

if (require.main === module) {
  if (hasHelpFlag(process.argv)) console.log(USAGE);
  else main();
}
