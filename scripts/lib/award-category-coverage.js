'use strict';
/**
 * Which award categories a body's Wikipedia article lists that we neither
 * collect nor skip on purpose (BRO-10106). Drama Desk "Unique Theatrical
 * Experience" was missing for years because nothing compared the two lists.
 */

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
];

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

module.exports = { BODIES, linkedCategories, collectedCategories, uncoveredCategories, unscoredCategories };
