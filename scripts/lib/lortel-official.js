'use strict';
/**
 * Parses lortelaward.com, the Lucille Lortel Awards' own site (BRO-10106).
 *
 * Wikipedia never had pages for Director, Ensemble or Alternative Theater
 * Experience, and by Dec 2026 had deleted 20 of the 21 Lortel pages we read, so
 * the feed was frozen without any error.
 *
 * A year page (/2015-nominees/) has one <h2> per category. Acting, directing and
 * design list "Person, <em>Show</em>" one per line; production categories and
 * Ensemble give one block per show, whose first line is the title. Winners are gold.
 */

const { normalizeTitle } = require('./title-match');
const { pairedShowIndex } = require('./precursor-attribution');
const { mergeNominees } = require('./award-nomination-count');

const GOLD = /#f8dc71/i;
/** Before 2014 plays and musicals shared one award, stored under the "in a Play" name. */
const SHARED_ACTING = /^Outstanding (?:Lead |Featured )?(?:Actor|Actress)$/;
const SHOW_CATEGORY = /^Outstanding (?:Play|Musical|Revival|Solo Show|Ensemble|Alternative Theater Experience)$/;

const text = (html) => html
  .replace(/<[^>]+>/g, '')
  .replace(/&#(\d+);/g, (_, d) => { const n = Number(d); return n <= 0x10ffff ? String.fromCodePoint(n) : ''; })
  .replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"')
  .replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
  .replace(/\s+/g, ' ').trim();

/** Page heading to stored category name; null for headings that are not awards. */
function categoryName(heading) {
  const name = text(heading).replace(/\s*\(\*?tie\*?\)$/i, '');
  if (!/^Outstanding /.test(name)) return null;
  if (!SHARED_ACTING.test(name)) return name.replace('Theatrical Experience', 'Theater Experience');
  return `${name.replace(/^Outstanding (Actor|Actress)$/, 'Outstanding Lead $1')} in a Play`;
}

/** Split into lines, each knowing whether the gold span around it was open. */
function lines(body) {
  const out = [];
  for (const [, attrs, para] of body.matchAll(/<p([^>]*)>([\s\S]*?)<\/p>/g)) {
    let gold = GOLD.test(attrs);
    const wholeGold = gold;
    let first = true;
    for (const raw of para.split(/<br\s*\/?>/)) {
      const won = gold || GOLD.test(raw);
      if (text(raw)) out.push({ raw, won, startsBlock: first });
      first = false;
      for (const tag of raw.match(/<\/?span[^>]*>/g) || []) gold = wholeGold || (tag[1] !== '/' && GOLD.test(tag));
    }
  }
  return out;
}

const emphasised = (raw) => {
  const m = raw.match(/<(em|i)>([\s\S]*?)<\/\1>/);
  return m ? { before: text(raw.slice(0, m.index)), title: text(m[2]).replace(/^[–-]\s*/, '') } : null;
};

function parsePersonLine({ raw, won }) {
  const em = emphasised(raw);
  if (em && em.before) return { person: em.before.replace(/\s*[,;–(-]+$/, ''), show: em.title, won };
  const dash = text(raw).match(/^(.+?) – (.+)$/);
  return dash ? { person: dash[1], show: dash[2], won } : null;
}

/** @returns {Record<string, {person?: string, show: string, won: boolean}[]>} by stored category name */
function parseYearPage(html) {
  const out = {};
  for (const part of html.split(/<h2[^>]*>/).slice(1)) {
    const end = part.indexOf('</h2>');
    const category = categoryName(part.slice(0, end));
    if (!category) continue;
    const rows = lines(part.slice(end));
    out[category] = SHOW_CATEGORY.test(category)
      // A title opens each paragraph; Ensemble 2023 runs its blocks together, so any line that is only a title counts.
      ? rows.filter((r) => { const em = emphasised(r.raw); return em && !em.before && (r.startsBlock || em.title === text(r.raw)); })
        .map((r) => ({ show: emphasised(r.raw).title, won: r.won }))
      : rows.map(parsePersonLine).filter(Boolean);
  }
  return out;
}

/** The "by category" pages list every winner since the award began. */
function parseWinnersPage(html) {
  const out = [];
  for (const [, year, body] of html.matchAll(/<p>((?:19|20)\d\d)\*?<\/p>([\s\S]*?)<\/div>/g)) {
    for (const row of lines(body)) {
      const em = emphasised(row.raw);
      if (em) out.push({ year: Number(year), ...(em.before ? { person: em.before.replace(/\s*[,;–(-]+$/, '') } : {}), show: em.title });
    }
  }
  return out;
}

/** The shape enrich-awards-with-precursors.js reads. */
function toYearEntry(year, rows) {
  const winners = rows.filter((r) => r.won);
  const shows = [...winners, ...rows.filter((r) => !r.won)].map((r) => r.show);
  if (winners.length === 0 || shows.length === 0) return null;
  if (!winners[0].person) {
    return { year, winner: winners[0].show, ...(winners.length > 1 ? { winners: winners.map((w) => w.show) } : {}), nominees: shows };
  }
  return {
    year,
    winner: winners[0].person,
    ...(winners.length > 1 ? { winners: winners.map((w) => w.person) } : {}),
    nominees: [winners[0].person, ...shows],
    // One winner is paired by position: their show is the next name in the list.
    ...(winners.length > 1 ? { winnerEntries: winners.map(({ person, show }) => ({ person, show })), winnerPersonName: winners[0].person } : {}),
  };
}

const lastName = (p) => normalizeTitle(p).split(' ').pop();
const samePerson = (a, b) => normalizeTitle(a) === normalizeTitle(b)
  || (lastName(a) === lastName(b) && normalizeTitle(a)[0] === normalizeTitle(b)[0] && (normalizeTitle(a).split(' ')[0].length === 1
    || normalizeTitle(b).split(' ')[0].length === 1));
const sameShow = (a, b) => {
  const [x, y] = [normalizeTitle(a), normalizeTitle(b)];
  return x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `);
};
const covers = (shows, others) => others.every((o) => shows.some((s) => sameShow(s, o)));
const sameShows = (a, b) => covers(a, b) && covers(b, a);

/** Which show(s) a stored row credits: the winner itself, or the show listed after a winning person. */
function storedWinningShows(entry, isShowCategory) {
  if (entry.winnerEntries) return entry.winnerEntries.map((e) => e.show);
  const winners = entry.winners || (entry.winner ? [entry.winner] : []);
  if (isShowCategory) return winners;
  return winners.map((w) => entry.nominees[pairedShowIndex(entry.nominees, entry.nominees.indexOf(w), winners)]).filter(Boolean);
}

/**
 * One category-year from the site's two records (the year page and the winners
 * list) and what we already store. The site contradicts itself about once a
 * decade per category (the 2005 page has Director in gold for Intimate Apparel;
 * Doubt won), so a stored winner is replaced only when both records agree
 * against it, or when a record adds a tie to it.
 * @returns the entry to store, or null to keep what is stored
 */
function resolveYear({ year, category, rows = [], listed = [], stored }) {
  const isShowCategory = SHOW_CATEGORY.test(category);
  const gold = rows.filter((r) => r.won);
  const goldShows = gold.map((r) => r.show);
  const listedShows = listed.map((r) => r.show);
  const agree = gold.length > 0 && listed.length > 0 && sameShows(goldShows, listedShows);
  const useList = listed.length > 0 && !agree;
  const official = useList
    ? [...listed.map((l) => {
      const same = rows.filter((r) => sameShow(r.show, l.show));
      // Two people from one show can be nominated: keep the listed winner's name.
      const row = l.person ? same.find((r) => r.person && samePerson(r.person, l.person)) : same[0];
      return { ...l, ...(row && row.person ? { person: row.person } : {}), won: true };
    }), ...rows.filter((r) => !listed.some((l) => sameShow(r.show, l.show)
      && (!l.person || (r.person && samePerson(r.person, l.person)))))
      .map((r) => ({ ...r, won: false }))]
    : rows;
  const entry = toYearEntry(year, official);
  if (!entry || (!isShowCategory && official.some((r) => r.won && !r.person))) return null;
  const mine = stored ? storedWinningShows(stored, isShowCategory) : [];
  if (mine.length === 0) return entry;
  const winningShows = official.filter((r) => r.won).map((r) => r.show);
  // Same winner: keep our nominees. The site's lists are not better: its 2018
  // Choreographer nominees include two plays without dance.
  if (sameShows(mine, winningShows)) {
    // Preserve the curated set of titles, but restore separate nominees for
    // those titles. A matching winner must not freeze an old deduplicated list.
    const nominees = mergeNominees(stored.nominees, entry.nominees.filter(n =>
      stored.nominees.some(s => normalizeTitle(s) === normalizeTitle(n))));
    return nominees.length > stored.nominees.length ? { ...stored, nominees } : null;
  }
  return agree || covers(winningShows, mine) ? entry : null;
}

module.exports = { categoryName, parseYearPage, parseWinnersPage, toYearEntry, resolveYear, SHOW_CATEGORY };
