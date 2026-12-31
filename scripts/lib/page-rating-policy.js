'use strict';
/**
 * page-rating-policy.js (BRO-10182): which review pages get read for a printed rating, and which readings are stored.
 * Pure decisions for scripts/settle-page-ratings.js.
 *
 * Before this, a rating was only looked for at outlets with a hand-written reader. Sampled Dec 2026, about 125
 * outlets print ratings and most had none, so their reviews were scored from the words alone. Nobody needs to list
 * outlets here: each file remembers what its page showed (pageRatingCheck), and an outlet that has ever printed a
 * rating is read in full while one that never has is only sampled again now and then.
 */
const { LETTER_GRADES } = require('./score-parsers');

const SOURCE = 'page-rating-vote';
const SAMPLE_PAGES = 4; // reads before an outlet counts as printing none
const RESAMPLE_DAYS = 45; // then one new review this often, so an outlet that starts printing ratings is noticed
const RETRY_DAYS = { failed: 1, nopage: 30, noview: 30, split: 60, unproven: 60, none: 3650, rating: 3650 };
const DAY = 864e5;

const blank = (v) => v === null || v === undefined || String(v).trim() === '';

/** Per outlet: how many pages were read, how many printed a rating, the scales and icon counts seen. */
function outletStats(files) {
  const stats = {};
  for (const d of files) {
    if (!d || !d.outletId) continue;
    const s = stats[d.outletId] || (stats[d.outletId] = { read: 0, printed: 0, lastRead: 0, scales: {}, top: 0, above4: 0, iconValues: new Set(), glyphValues: new Set() });
    const own = /^\s*(\d+(?:\.\d+)?)\s*\/\s*(\d+)/.exec(String(d.originalScore ?? ''));
    if (own && [4, 5, 10, 100].includes(Number(own[2])) && d.originalScoreSource !== SOURCE) s.scales[own[2]] = (s.scales[own[2]] || 0) + 1;
    const c = d.pageRatingCheck;
    if (!c) continue;
    if (['rating', 'none', 'split', 'unproven'].includes(c.result)) { s.read++; s.lastRead = Math.max(s.lastRead, Date.parse(c.at) || 0); }
    if (c.result !== 'rating' && c.result !== 'unproven') continue;
    s.printed++;
    if (c.shownScale) s.scales[c.shownScale] = (s.scales[c.shownScale] || 0) + 1;
    if (typeof c.rating === 'number' && c.rating <= 5) {
      s.top = Math.max(s.top, c.rating);
      if (c.rating > 4) s.above4++;
    }
    // Icons drawn on a page and stars copied into a text lose their unfilled marks in different ways, so neither backs the other.
    if (c.iconsOnly) (c.text ? s.glyphValues : s.iconValues).add(c.rating);
  }
  return stats;
}

/**
 * BRO-10412: the page can't be read, and the text we hold shows something like a rating that nobody has asked about yet.
 * `d.textMark` is set by the corpus reader when the text shows something like a rating; `check.text` keeps the mark of
 * the text that was read, so the same text is never paid for twice and a corrected one is asked again.
 */
const PAGE_CLOSED = new Set(['nopage', 'noview']);
function textDue(d) {
  const c = d.pageRatingCheck;
  if (!d.textMark || !c || c.url !== d.url || c.text === d.textMark) return false;
  // A held reading came from a text too when it carries a mark (or `fromText`, the first version's note): the text changed since.
  return PAGE_CLOSED.has(c.result) || (c.result === 'unproven' && !!(c.text || c.fromText));
}

/**
 * Of those, the ones to answer without opening the page. A "noview" with no text mark may have been another critic's
 * review standing at the address, and the old record does not say, so that page is opened once more first.
 */
const askTextOnly = (d) => textDue(d) && !(d.pageRatingCheck.result === 'noview' && !d.pageRatingCheck.text);

/** Does a text no page vouches for name this show? A one-word title counts only in its own case ("Six", not "after six years"). */
function textNamesShow(text, title) {
  const t = String(title || '').trim();
  if (!require('./submission-show-match').pageMentionsShowTitle(text, t)) return false;
  if (/\s/.test(t)) return true;
  const words = new Set(String(text).split(/[^\p{L}\p{N}]+/u));
  const bare = t.replace(/[^\p{L}\p{N}]+/gu, '');
  return words.has(bare) || words.has(bare.toUpperCase()) || bare !== t;
}

/** Star glyphs copied as text lose their colour: The Upcoming draws five on every review and greys the unearned ones. */
const bareGlyphs = (evidence, scale) => !scale && /[★⭐🌟]|\(\d+ filled\)/u.test(evidence)
  // Our own count of the run is not a printed number, and neither is one in the show's title ("the Great Comet of 1812").
  && !/[☆✩½]|1\/2|\d\s*(?:\/|out of|of|-?\s*stars?\b)/i.test(evidence.replace(/\(\d+ filled\)/g, ''));

/** Should this file's page be read now? The caller has already checked it is a live review with no rating. */
function wantsRead(d, stat, now = Date.now(), version = null) {
  const c = d.pageRatingCheck;
  if (textDue(d) || (!c && d.textMark)) return true; // a rating in the text we hold beats any sampling
  // A changed prompt reads again the pages the old one found nothing on.
  const outdated = !!(version && c && c.v !== version && c.result === 'none');
  if (c && !outdated && c.url === d.url && now - Date.parse(c.at) < (RETRY_DAYS[c.result] || 30) * DAY) return false;
  if (d.textMark && c && c.result === 'failed') return true; // the models did not answer that day, at a silent outlet too
  if (!stat || stat.printed > 0 || stat.read < SAMPLE_PAGES) return true;
  return now - stat.lastRead > RESAMPLE_DAYS * DAY;
}

/**
 * Reading order: each outlet's first SAMPLE_PAGES come from across its years, the rest newest first. Four newest pages
 * alone called Theatre's Leiter Side silent (it drew stars until 2019), and its 49 older ratings were never read.
 * @param {object[]} files  sorted newest first
 * @param {function} alreadyRead  pages looked at before (or refused) can't be the sample again
 */
function sampleFirst(files, outletOf, alreadyRead = () => false) {
  const byOutlet = new Map();
  for (const f of files) {
    if (alreadyRead(f)) continue;
    const o = outletOf(f);
    if (byOutlet.has(o)) byOutlet.get(o).push(f); else byOutlet.set(o, [f]);
  }
  const first = new Set();
  for (const list of byOutlet.values()) {
    for (let i = 0; i < SAMPLE_PAGES; i++) first.add(list[Math.round((i * (list.length - 1)) / (SAMPLE_PAGES - 1))]);
  }
  return [...files.filter((f) => first.has(f)), ...files.filter((f) => !first.has(f))];
}

/** A site that turned away this many pages in a row is refusing us: leave the rest of it for another run. */
const REFUSALS = 8;
const hostRefuses = (streak) => streak >= REFUSALS;

/**
 * Readings kept as "unproven", to be judged again now that more of the outlet's pages are known.
 * @param {{d:object}[]} files  live reviews that still have no rating
 */
function waitingReads(files) {
  return files.filter((f) => f.d.pageRatingCheck && f.d.pageRatingCheck.result === 'unproven' && f.d.pageRatingCheck.url === f.d.url && !textDue(f.d))
    .map((f) => ({ f, check: { ...f.d.pageRatingCheck, result: 'rating' } }));
}

const WORD = { 4: 'four', 5: 'five', 10: 'ten' };
const WORD_OF = { 1: 'one', 2: 'two', 3: 'three', 4: 'four', 5: 'five' };
/**
 * Does the page really show what the rating is out of? Models answer "4 of 4" for a bare "****", so the scale counts
 * only when the evidence, or the text right around it, states it or draws the unfilled marks.
 */
function shownScale(scale, evidence, view, rating = null) {
  // The outlet's own key under the review ("**** Do Not Miss ... * Poor") says it for every rating on the page (BRO-8350).
  const key = require('./printed-star-scale').starKeyScale(view);
  if (key && (typeof rating !== 'number' || rating <= key)) return key;
  // The models may leave the scale out where the marks draw it ("★★★★☆").
  if (!scale) return [5, 4, 10].find((n) => shownScale(n, evidence, view, rating)) || null;
  const at = view.indexOf(evidence);
  const near = at < 0 ? evidence : view.slice(Math.max(0, at - 40), at + evidence.length + 60);
  const word = WORD[scale] ? `|${WORD[scale]}` : '';
  // A bare "1 of 10" is a photo counter and "3/10" can be a date (the Daily Herald's 3.5 stars were read as out of 10),
  // so those forms count only with this rating, or drawn marks, in front.
  // A month or a counter can equal the rating ("until 4/5", "photo 4 of 5"), hence the words ruled out before it.
  const whole = Math.floor(rating);
  const half = rating % 1 === 0.5 ? `|${whole || ''}\\s*(?:½|1/2|&frac12;)` : '';
  const said = Number.isInteger(rating) && WORD_OF[rating] ? `|\\b${WORD_OF[rating]}` : '';
  const mine = typeof rating === 'number'
    ? `(?<![\\d./])(?<!\\b(?:until|till?|through|thru|to|from|on|opens|opening|closes|closing|photo|image|slide|picture|page)\\s*)(?:${String(rating).replace('.', '\\.')}(?:\\.0)?${half}${said})`
    : '(?!)';
  const forms = [`\\bout of\\s*\\*(?: ?\\*){${scale - 1}}(?! ?\\*)`, `\\bout of\\s*(?:${scale}${word})\\b`, `\\bbest ${scale}\\b`, `\\bof\\s*(?:${scale}${word})[\\s-]*stars?\\b`,
    `${mine}\\s*(?:stars?\\s*)?(?:/|\\bof)\\s*(?:${scale}(?:\\.0)?${word})(?![a-z\\d]|[/.]\\d)`, `[★☆⭐*)]\\s*/\\s*${scale}(?![\\d/])`];
  if (new RegExp(forms.join('|'), 'i').test(near)) return scale;
  if (scale === 100 && /%/.test(near)) return scale;
  const runs = [...near.matchAll(/\((\d+)(\.5)? filled, (\d+) empty\)/g)];
  // "☆☆☆☆" with nothing filled is a site using that glyph for its stars, not a drawn scale (Theatre South East).
  if (runs.some((m) => (Number(m[1]) > 0 || m[2]) && Number(m[1]) + (m[2] ? 1 : 0) + Number(m[3]) === scale)) return scale;
  // Icons: filled and unfilled tokens side by side. Drawn marks are counted, so four of them never read as out of 5.
  if (scale === 5 && /⟦[^⟧]*(?:empty|grey|gray|outline|star-o\b|\bopen\b|no-?star|\boff\b(?!-))[^⟧]*⟧/i.test(near)) {
    const marks = [...near.matchAll(/⟦[^⟧]*star[^⟧]*⟧(?:\s*\(×(\d+)\))?/gi)].reduce((n, m) => n + Number(m[1] || 1), 0);
    if (marks !== 4) return scale;
  }
  return null;
}

/** A four-star outlet's "3-5-Star-Rating.png" is three and a half stars; elsewhere it could mean 3 of 5, so it stays. */
function halfStarNames(view, registryScale) {
  return registryScale === 4 ? view.replace(/(img=)([0-3])[-_]5(?=[-_]stars?)/gi, '$1$2.5') : view;
}

/** Evidence that is only repeated icons, with no unfilled one and no number: some themes draw five and hide the rest. */
function iconsOnly(evidence, scaleShown) {
  if (scaleShown || !/⟦/.test(evidence)) return false;
  return !/\d|(?<![a-z])(?:one|two|three|four|five)(?![a-z])/i.test(evidence.replace(/\(×\d+\)/g, '').replace(/⟦[^⟧]*\b(?:fa|h|col|mb|me|icon)-?\d+[^⟧]*⟧/g, '')) && !/half/i.test(evidence);
}

/**
 * What the outlet's ratings are out of, from its registry entry or from its other reviews; null when nothing says.
 * Only 4 or 5 is ever assumed: a rating out of 10 or 100 must show it on its own page. (One stray "/100" once turned
 * an outlet's five drawn stars into 5/100.) A rating above 4 rules out a four-star scale.
 */
function outletScale(stat, registryScale) {
  if (registryScale === 4 || registryScale === 5) return registryScale;
  if (!stat) return null;
  const four = stat.scales[4] || 0;
  const five = stat.scales[5] || 0;
  // One "5 Stars" among 124 was a critic's flourish: Let's Play Theatrical Review's own key stops at four (BRO-10182).
  const above4 = stat.top > 4 && stat.top <= 5 && !(stat.printed >= 20 && stat.above4 === 1);
  // One page's word is not enough for five: the Daily Herald never goes above four, and one stray "3/5" made it a five.
  // Eight ratings and never above four: likely a four-star paper whose few stored "/5"s are wrong (Third Coast Review).
  if (stat.printed >= 8 && !above4) return four > 0 && four >= 4 * five ? 4 : null;
  if (five >= 4 * four && (five > 1 || above4)) return 5;
  if (four >= 4 * five && four > 0 && !above4) return 4;
  return null;
}

/**
 * Turn an agreed reading into a stored rating, or say why not.
 * @returns {{value:string, normalized:number}|{hold:string}}
 */
function storable(check, stat, registryScale) {
  if (typeof check.rating === 'string') {
    const n = LETTER_GRADES[check.rating];
    return n === undefined ? { hold: 'unknown-grade' } : { value: check.rating, normalized: n };
  }
  if (!(check.rating > 0)) return { hold: 'zero' }; // an unset rating widget prints 0.00
  if (check.iconsOnly && !(stat && (check.text ? stat.glyphValues : stat.iconValues).size >= 2)) return { hold: 'icons-never-vary' };
  // An outlet registered as four-star prints out of 4 whatever its icons seem to say.
  const scale = registryScale === 4 && check.shownScale === 5 ? null : check.shownScale || outletScale(stat, registryScale);
  if (!scale) return { hold: 'scale-unknown' };
  if (![4, 5, 10, 100].includes(scale)) return { hold: 'odd-scale' };
  // 4.1 out of 5 is an average of readers' votes; a critic gives whole or half stars.
  if (scale <= 5 && (check.rating * 2) % 1 !== 0) return { hold: 'looks-averaged' };
  if (check.rating > scale) return { hold: 'above-scale' };
  // "80%", not "80/100": a printed percentage is a score, read within 5 points; 80/100 would be read as four stars.
  const value = scale === 100 ? `${check.rating}%` : `${check.rating}/${scale} stars`;
  const normalized = Math.round((check.rating / scale) * 100);
  return { value, normalized };
}

module.exports = { textDue, askTextOnly, textNamesShow, bareGlyphs, halfStarNames, SOURCE, SAMPLE_PAGES, RESAMPLE_DAYS, RETRY_DAYS, blank, outletStats, wantsRead, sampleFirst, REFUSALS, hostRefuses, waitingReads, shownScale, iconsOnly, outletScale, storable };
