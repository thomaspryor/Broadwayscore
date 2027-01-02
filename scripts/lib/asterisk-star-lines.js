'use strict';
// asterisk-star-lines.js (BRO-10468): La Voce di New York prints its rating as asterisks over five, then in words:
//   "***½ / ***** (three and a half stars out of five)", "** / ***** (two out of five stars)", "Gypsy *****/***** (five ...)"
// The word reader knew "three out of five stars" but not "three stars out of five", so about half of them were never stored. And
// in a column on several shows it took the first rating on the page for every show: Fly, You Fools! (3½) was stored as Bigfoot's 4.
const { normalizeTitle } = require('./title-match');
// 1-2: asterisks over five. 3-5: the same with the asterisks lost in copying ("**/ (two stars out of five)"), so the words count.
// 6: a full run of star glyphs ("★★★½☆").
const NUM = { one: 1, two: 2, three: 3, four: 4, five: 5 };
const STAR_LINE_RE = new RegExp([
  String.raw`(\*{1,5})\s*(½|1\/2)?\s*\/\s*\*{5}(?!\*)\s*\([^)\n]{0,60}\bstars?\b[^)\n]{0,30}\)`,
  String.raw`\/\s*\((one|two|three|four|five|[1-5])(\.5| and (?:a|one)[- ]half)?( stars?)? out of (?:five|5)(?: stars?)?\)`,
  String.raw`([★☆½]{5,6})(?![★☆])`,
].join('|'), 'gi');
function starsOf(m) {
  if (m[1]) return m[1].length + (m[2] ? 0.5 : 0);
  if (m[3]) return (NUM[m[3].toLowerCase()] || Number(m[3])) + (m[4] ? 0.5 : 0);
  const [full, half, empty] = ['★', '½', '☆'].map((g) => m[6].split(g).length - 1);
  return full + half + empty === 5 && half <= 1 ? full + half * 0.5 : NaN;
}
// The show's name stands in the billing just before its stars: title, run dates, house and address.
const BILLING_CHARS = 320;

/**
 * @returns {undefined|null|{originalScore:string, normalizedScore:number, source:string}} undefined: no such line, read on;
 * null: several ratings and none is clearly this show's.
 */
function asteriskStarLine(text, showTitle) {
  const t = String(text || '');
  const lines = [...t.matchAll(STAR_LINE_RE)].map((m) => ({ at: m.index, end: m.index + m[0].length, stars: starsOf(m) })).filter((l) => l.stars >= 0.5 && l.stars <= 5);
  if (!lines.length) return undefined;
  const score = (l) => ({ originalScore: `${l.stars}/5 stars`, normalizedScore: l.stars * 20, source: 'word-stars' });
  if (lines.length === 1) return score(lines[0]);
  const title = showTitle && normalizeTitle(showTitle);
  if (!title) return null;
  const own = lines.filter((l, i) => {
    const billing = t.slice(Math.max(i ? lines[i - 1].end : 0, l.at - BILLING_CHARS), l.at);
    return ` ${normalizeTitle(billing)} `.includes(` ${title} `);
  });
  return own.length === 1 ? score(own[0]) : null;
}

/** Outlets whose ratings are these lines. The nightly star check reads this too: until it did, a readable star was never stored. */
const ASTERISK_LINE_OUTLETS = new Set(['la-voce-di-new-york']);

module.exports = { asteriskStarLine, ASTERISK_LINE_OUTLETS };
