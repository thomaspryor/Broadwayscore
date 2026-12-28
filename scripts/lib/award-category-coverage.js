'use strict';
/**
 * Which award categories a body's Wikipedia article lists that we neither
 * collect nor skip on purpose (BRO-10106). Drama Desk "Unique Theatrical
 * Experience" was missing for years because nothing compared the two lists.
 */

const fs = require('fs');
const path = require('path');
const { SPECIAL_EVENT } = require('./tony-gaps');

/** Every body whose article links one page per category. Reasons are shown when a skip is questioned. */
const DANCE_OR_OPERA = 'dance or opera, which the site does not cover';
const BODIES = [
  {
    name: 'Drama Desk',
    article: 'Drama_Desk_Award',
    prefix: 'Drama_Desk_Award_for_',
    scraper: 'scrape-drama-desk.js',
    notCollected: {
      Outstanding_Director_of_a_Musical: 'same page as Direction of a Musical',
      Outstanding_Director_of_a_Play: 'same page as Direction of a Play',
      Outstanding_Lighting_Design_for_a_Musical: 'same page as Lighting Design of a Musical',
      Outstanding_Lighting_Design_for_a_Play: 'same page as Lighting Design of a Play',
      Outstanding_Sound_Design_in_a_Musical: 'same page as Sound Design of a Musical',
      Outstanding_Sound_Design_in_a_Play: 'same page as Sound Design of a Play',
    },
  },
  { name: 'Drama League', article: 'Drama_League_Award', prefix: 'Drama_League_Award_for_', scraper: 'scrape-drama-league.js', notCollected: {} },
  {
    name: 'Olivier',
    article: 'Laurence_Olivier_Awards',
    prefix: 'Laurence_Olivier_Award_for_',
    scraper: 'enrich-olivier-awards.js',
    notCollected: {
      Best_New_Dance_Production: DANCE_OR_OPERA,
      Best_New_Opera_Production: DANCE_OR_OPERA,
      Outstanding_Achievement_in_Dance: DANCE_OR_OPERA,
      Outstanding_Achievement_in_Opera: DANCE_OR_OPERA,
    },
  },
  {
    // Stored as one list (tony-nominations.json) rather than read page by page.
    name: 'Tony',
    article: 'Tony_Awards',
    prefix: 'Tony_Award_for_',
    collected: () => tonyPages(),
    notCollected: {
      Best_Author: 'last given in 1965, before the shows we cover',
      Best_Conductor_and_Musical_Director: 'last given in 1964, before the shows we cover',
      Best_Director: 'split into play and musical in 1960',
      Best_Newcomer: 'only given in the 1940s',
      Best_Stage_Technician: 'last given in 1963, before the shows we cover',
      Best_Sound_Design: 'one page for the play and musical awards, which we collect',
    },
  },
];

/** The Tony categories we hold, under their Wikipedia page names. */
function tonyPages() {
  const { nominations } = JSON.parse(fs.readFileSync(path.join(__dirname, '../../data/tony-nominations.json'), 'utf8'));
  return [...new Set([...nominations.map((n) => n.category), SPECIAL_EVENT])]
    .map((c) => `'Tony_Award_for_${c.replace(/ Design of a /, ' Design in a ').replace(/ /g, '_')}'`).join('\n');
}

/** Category pages an article links to, without the body's prefix. */
function linkedCategories(html, prefix) {
  const re = new RegExp(`/wiki/${prefix}([^"#?&]+)"`, 'g');
  return [...new Set([...html.matchAll(re)].map((m) => decodeURIComponent(m[1])))].sort();
}

/** Categories a scraper's page list names. */
function collectedCategories(scraperSource, prefix) {
  const code = scraperSource.split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n').replace(/ /g, '_');
  return new Set([...code.matchAll(new RegExp(`${prefix}([^'"]+)['"]`, 'g'))].map((m) => m[1]));
}

function uncoveredCategories(body, html, scraperSource) {
  const have = collectedCategories(scraperSource, body.prefix);
  return linkedCategories(html, body.prefix).filter((c) => !have.has(c) && !(c in body.notCollected));
}

/** Stored categories that score nothing without being listed as unscored on purpose. */
function unscoredCategories(categories, classifyCategory, knownUnscored) {
  return categories.filter((c) => !classifyCategory(c) && !knownUnscored.has(c));
}

/** Scrapers that read a fixed list of Wikipedia pages. */
const PAGE_LIST_SCRAPERS = ['scrape-drama-desk.js', 'scrape-drama-league.js', 'enrich-olivier-awards.js', 'scrape-pulitzer.js'];

/** Wikipedia page names written out in a scraper ('Drama_Desk_Award_for_...'). */
function wikipediaPages(scraperSource) {
  const code = scraperSource.split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');
  return [...new Set([...code.matchAll(/['"]([A-Z][^\s'"_]*(?:_[^\s"_]+?)*_(?:Award|Awards|Prize)(?:_[^\s"]+?)?)['"][,;\]\s)]/g)].map((m) => decodeURIComponent(m[1])).filter((t) => !t.endsWith('_')))];
}

/** Titles the MediaWiki API reports as missing. */
function missingTitles(apiAnswer) {
  return Object.values(apiAnswer?.query?.pages || {}).filter((p) => 'missing' in p).map((p) => p.title);
}

/**
 * How many months after January 1 of the year on the award its results are in, at the
 * latest. A body whose newest year is older than that has stopped updating: the
 * Lortels, Obies and WhatsOnStage each had, for up to seven years, while the file kept
 * changing because the other bodies did (BRO-10106).
 */
const RESULTS_IN_AFTER_MONTHS = {
  'critics-circle': 6, 'drama-desk': 7, 'drama-league': 7, lortel: 7, nydcc: 7, oba: 7, 'outer-critics': 7, pulitzer: 7, whatsonstage: 6,
  // The 2025 ceremonies of these two were held in early 2026.
  'evening-standard': 17, obie: 17,
  // Named for the year of the ceremony, in February.
  'grammy-musical-theater-album': 4,
};

/** Bodies whose newest stored year is older than it should be by `now`. */
function staleBodies(newestYearByBody, now = new Date()) {
  return Object.entries(newestYearByBody).flatMap(([body, newest]) => {
    const months = RESULTS_IN_AFTER_MONTHS[body];
    if (!months) return [`${body}: no due month set, so nothing would notice it stopping`];
    let due = now.getUTCFullYear();
    while (Date.UTC(due, months, 1) > now.getTime()) due--;
    return newest >= due ? [] : [`${body}: newest results are ${newest}, ${due}'s should be in`];
  });
}

module.exports = { PAGE_LIST_SCRAPERS, wikipediaPages, missingTitles, staleBodies, BODIES, linkedCategories, collectedCategories, uncoveredCategories, unscoredCategories };
