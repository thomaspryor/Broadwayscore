'use strict';

/**
 * BRO-10032: the star for ONE show on an Express / Scotsman / i page that reviews several.
 *
 * The Express puts the FIRST show's stars in the page data and under the headline; the later shows carry
 * their own rating further down ("KILLER JOE Rating: 2/5"). The Scotsman and the i print one star row per
 * show. Reading the page's first rating gave Killer Joe the 5/5 of Translations and Armour the 5/5 of
 * A Chorus Line. On such a page a rating counts only when the show's name sits right next to it.
 */

const ROUNDUP_OUTLETS = new Set(['express-uk', 'the-express', 'express', 'the-scotsman', 'i-paper', 'i-newspaper', 'sunday-express']);
// "Theatre reviews: A and B", "A and B: Theatre reviews", "A and B: the best of the week's live reviews"
const ROUNDUP_HEADLINE_RE = /\breviews\s*:|:\s*(?:the best of the week.s (?:live )?|theatre )reviews\b/i;
const RATING_RE = /(?:[★☆][^\S\n]*){1,5}|(?<![\d/.])([1-5])\s*\/\s*5(?!\/|\.?\d)(?:\s*stars?\b)?/g;
const NEAR = 80;
const LISTS_RE = /\band\b|[&,|;]/i;

/**
 * @param {string} html raw page HTML, or '' when only stored text is at hand
 * @param {string} text article text
 * @param {string} outletId
 * @param {string} showTitle
 * @returns {{originalScore:string, normalizedScore:number, source:string}|null|undefined}
 *   undefined: not a several-show page, read it as usual. null: it is one, and no rating is clearly this show's.
 */
function roundupPageStar(html, text, outletId, showTitle) {
  if (!ROUNDUP_OUTLETS.has(outletId) || !showTitle) return undefined;
  const { decodeHtmlEntities } = require('./text-cleaning');
  const { normalizeShowLabel } = require('./known-show-titles');
  const { showTitleWants, countWord, starsToNumeric } = require('./score-extractors');
  const flat = (s) => decodeHtmlEntities(String(s || '')).replace(/\s+/g, ' ').trim();
  const wants = showTitleWants(showTitle);
  if (!wants.length) return undefined;
  const names = (s) => wants.some((w) => countWord(normalizeShowLabel(s.replace(/([a-z])([A-Z])/g, '$1 $2')), w) > 0);

  const headlines = [(html.match(/<title[^>]*>([^<]*)/i) || [])[1], (html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1]]
    .map((h) => flat(String(h || '').replace(/<[^>]+>/g, ' ')).replace(/\s*\|\s*(?:Theatre\s*\|.*Express\.co\.uk|The Scotsman|The i Paper)\s*$/i, ''))
    .filter(Boolean);
  const body = html
    ? flat(html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' '))
    : flat(text);
  // The Express names the one show its page rating is for; a different name there means the page has several.
  const rated = flat((html.match(/"itemReviewed"\s*:\s*\{[^{}]*?"name"\s*:\s*"([^"]*)"/) || [])[1]);
  const ratedOther = !!rated && !names(rated) && headlines.some((h) => names(h) && names(h.split(rated).join(' ')) && h.includes(rated));
  // "Theatre reviews: Hamlet" is one show: what is left without the title must still list something.
  const lists = (h) => LISTS_RE.test(h.toLowerCase().split(showTitle.toLowerCase()).join(' '));
  const lede = html ? [] : [body.slice(0, 400)];
  const several = ratedOther || [...headlines, ...lede].some((h) => ROUNDUP_HEADLINE_RE.test(h) && lists(h));
  // The headline names every show, so it is not a name next to a rating.
  let clean = headlines.reduce((t, h) => t.split(h).join(' | '), body);
  // Stored text has no marked headline; on the Express it is what stands before the page rating "5 / 5 stars".
  if (!html) clean = clean.replace(/^.{0,300}?\breviews\s*:[^★☆/]{0,250}(?=\b[1-5]\s*\/\s*5\s*stars)/i, '');
  const groups = [...clean.matchAll(RATING_RE)];
  const rows = groups.filter((m) => !m[1]).length >= 2;
  const maybe = groups.length >= 2 && (rows || [...headlines, ...lede].some((h) => /^(?:.{0,200}\b)?theatre review\s*:/i.test(h) && lists(h)));
  if (!several && !maybe) return undefined;
  const before = (m, i) => clean.slice(i > 0 ? groups[i - 1].index + groups[i - 1][0].length : 0, m.index).slice(-NEAR)
    .replace(/^.*[a-z]{3,}\.\s+/, ''); // a comparison in the previous sentence is not a label
  const after = (m) => normalizeShowLabel(clean.slice(m.index + m[0].length).trimStart().slice(0, NEAR));
  // The Express page rating is followed by the show it is for: "5 / 5 stars Translations".
  const leads = groups.filter((m) => /\/\s*5\s*stars/i.test(m[0]) && wants.some((w) => `${after(m)} `.startsWith(`${w} `)));
  // Everywhere else the name comes first: "KILLER JOE Rating: 2/5", "Armour, Oran Mor ★★★★".
  const led = groups.filter((m, i) => names(before(m, i)));
  // "5 / 5 stars Cats and Dogs ..." and "CATS Rating: 2/5": the lead may be a longer title.
  if (leads.length && groups.some((m, i) => !leads.includes(m) && names(before(m, i).slice(-30)))) return null;
  const own = leads.length ? leads : led;
  // Same title twice with different stars (two Jack and the Beanstalks): never guess, announced as several or not.
  const clash = own.length > 1 && new Set(own.map((m) => m[0].replace(/\s/g, ''))).size > 1;
  if (own.length !== 1) return several || (rows && clash) ? null : undefined;
  const filled = own[0][1] ? Number(own[0][1]) : (own[0][0].match(/★/g) || []).length;
  if (filled < 1) return several ? null : undefined;
  return { originalScore: `${filled}/5 stars`, normalizedScore: starsToNumeric(filled, 5), source: own[0][1] ? 'text-pattern' : 'unicode-stars' };
}

module.exports = { roundupPageStar, ROUNDUP_OUTLETS };
