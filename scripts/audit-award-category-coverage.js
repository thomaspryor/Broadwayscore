#!/usr/bin/env node
/**
 * audit-award-category-coverage.js: does any award body give a category we don't
 * collect, or do we collect one that scores nothing? (BRO-10106). Runs daily as a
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
const { classifyCategory, KNOWN_UNSCORED_CATEGORIES } = require('./lib/classify-category');
const { BODIES, linkedCategories, uncoveredCategories, unscoredCategories } = require('./lib/award-category-coverage');

const PRECURSORS_DIR = path.join(__dirname, '..', 'data', 'precursors');
const USAGE = `Usage: node scripts/audit-award-category-coverage.js

Compares each award body's category list on Wikipedia with the ones we collect
and score. Exit 0 covered; 1 gap or unreadable article.
Fix: add the page to the body's scraper (and classify-category.js), or list it
with a reason in scripts/lib/award-category-coverage.js.`;

async function main() {
  const problems = [];
  for (const body of BODIES) {
    try {
      const html = await fetchHtml(`https://en.wikipedia.org/wiki/${body.article}`);
      const source = fs.readFileSync(path.join(__dirname, body.scraper), 'utf8');
      const listed = linkedCategories(html, body.prefix).length;
      if (listed === 0) problems.push(`${body.name}: could not check, the article lists no category pages`);
      for (const c of uncoveredCategories(body, html, source)) problems.push(`${body.name}: not collected: ${c.replace(/_/g, ' ')}`);
      console.log(`${body.name}: ${listed} categories listed`);
    } catch (e) {
      problems.push(`${body.name}: could not check (${e.message})`);
    }
  }
  for (const file of fs.readdirSync(PRECURSORS_DIR).filter((f) => f.endsWith('.json') && !f.startsWith('pulitzer'))) {
    const { data } = JSON.parse(fs.readFileSync(path.join(PRECURSORS_DIR, file), 'utf8'));
    if (!data || Array.isArray(data)) continue;
    for (const c of unscoredCategories(Object.keys(data), classifyCategory, KNOWN_UNSCORED_CATEGORIES)) {
      problems.push(`${file}: collected but scores nothing: ${c}`);
    }
  }
  if (problems.length === 0) return console.log('Every award category is collected and scored, or skipped on purpose.');
  console.log(`${problems.length} award category problem(s):`);
  for (const p of problems) console.log(`  ${p}`);
  process.exitCode = 1;
  return undefined;
}

if (require.main === module) {
  if (hasHelpFlag(process.argv)) console.log(USAGE);
  else main();
}
