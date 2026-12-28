'use strict';
/**
 * junk-page-split-evidence.js (BRO-10128): what settles a 2-to-1 junk-page vote.
 *
 * settle-junk-page-reviews.js asks up to three models whether a listing's quote reviews this production, and releases
 * the review only when all of them say so. One dissent used to be final. On 2026-12-28, 32 hidden reviews had two
 * "review" answers and one dissent: nine New York Times reviews among them, but also interviews, ticket pages and two
 * reviews of an earlier production (Giant at the Royal Court, Indecent at the Vineyard). So 2 of 3 alone is not enough.
 * What settles it is what the record says apart from the quote the models read:
 *   the link      is a review's own address: it names the show and says "review", or is the paper's review template
 *   the date      in the link and on the record falls around this production's opening, and no other production of the
 *                 title opened nearer to it. With no date, no other production may fit the link.
 *   the byline    is a named critic who has written for this outlet on other shows, and the link names nobody else
 *   the quote     is long enough to score and does not run on into another outlet's entry
 *   the outlet    has no counted review of this show (a second one could double it)
 * All of them must hold; otherwise the review stays hidden, as before. Nothing is asked of a person.
 *
 * Pure (CLAUDE.md §15). The caller supplies what needs the corpus: siblings, criticShows, outletCounted.
 */
const { pathNamesReview, isBlockedReviewUrl } = require('./domain-filters');
const { extractDateFromUrl } = require('./url-date');
const { parsePublishDate } = require('./review-date-checks');

const DAY = 864e5;
const LEAD_DAYS = 45; // previews
const PRESS_DAYS = 120; // late weeklies and monthlies
const MIN_CRITIC_SHOWS = 2;
const MIN_QUOTE_CHARS = 60;

// Review pages whose address carries an id and at most a title parameter. When it names no title, the review must be
// dated to the opening itself: the paper ran it the next morning, and no other show's review fits that date and critic.
const REVIEW_TEMPLATES = [{ host: /(^|\.)nytimes\.com$/i, path: /\/theater\/treview\.html$/i, title: 'tols_title' }];
const MORNING_AFTER_DAYS = 3;
// The tail of a title that links leave out ("Matilda The Musical", "Wolf Hall Parts One & Two").
const TITLE_TAIL_RE = /[\s:,-]+(?:(?:the|a|a new) musical|parts? (?:one|1|i)\b.*)$/i;
// "... Straz Center - Tampa, FL Deborah Bostock-Kelley, BroadwayWorld: Vocally, the show is": the next entry of a listing.
const NEXT_ENTRY_RE = /[.!?…]\s+(?:[^.!?]{0,60}\s)?[A-Z][\w'’.-]+ [A-Z][\w'’-]+, [A-Z][\w'’&. -]{2,40}:\s/;

const letters = (s) => String(s || '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '');

/** Exactly two "review" answers and one that says otherwise. An unreadable reply ('none') is no answer. */
function isTwoToOne(votes) {
  const v = votes || {};
  return v.review === 2 && Object.entries(v).reduce((a, [k, n]) => a + (k === 'none' ? 0 : Number(n) || 0), 0) === 3;
}

/** @returns {'titled'|'template'|null} 'template': a review page that does not say which show */
function reviewAddress(u, title) {
  if (isBlockedReviewUrl(u.href)) return null;
  const p = u.pathname.toLowerCase();
  if (/round-?up/.test(p)) return null;
  const template = REVIEW_TEMPLATES.find((t) => t.host.test(u.hostname) && t.path.test(u.pathname));
  if (template) {
    // "VIOLET HOUR, THE (PLAY)"
    const named = (u.searchParams.get(template.title) || '').replace(/\s*\((?:play|musical)\)\s*$/i, '').replace(/^(.*), (the|an?)$/i, '$2 $1').trim();
    return !named ? 'template' : letters(named) === letters(title) ? 'titled' : null;
  }
  if (!pathNamesReview(p) && !p.split('/').includes('reviews')) return null;
  const { urlLooksLikeReview } = require('./review-guards'); // lazy: heavy, and it loads the settler's own readers
  const page = u.origin + u.pathname;
  const short = String(title || '').replace(TITLE_TAIL_RE, '');
  return [title, short].some((t) => t && urlLooksLikeReview(page, t)) ? 'titled' : null;
}

/** Dates known for the article, from the link (NYT's pdate=YYYYMMDD, or the path) and the record. */
function articleDates(u, d) {
  const out = [];
  const p = /^(\d{4})(\d{2})(\d{2})$/.exec(u.searchParams.get('pdate') || '');
  if (p) out.push(Date.UTC(+p[1], p[2] - 1, +p[3]));
  const fromPath = extractDateFromUrl(u.href);
  if (fromPath && /^\d{4}-\d{2}-\d{2}$/.test(fromPath.date || '')) out.push(Date.parse(fromPath.date));
  const pub = parsePublishDate(d.publishDate);
  if (pub) out.push(pub.getTime());
  return out;
}

/** The markets a link names, or null: "-broadway-is-addictive", "/reviews/theatre/london/", "-tour-review". */
function marketsNamed(pathname) {
  const p = pathname.toLowerCase();
  if (/\btour(?:ing)?\b/.test(p)) return ['tour'];
  if (/off-?broadway/.test(p)) return ['off-broadway'];
  if (/\bbroadway\b/.test(p)) return ['broadway'];
  if (/\blondon\b|west-?end/.test(p)) return ['west-end', 'off-west-end'];
  return null;
}

/** Does the date (or, undated, the link) point at this production rather than another one of the title? */
function runProblem(dates, u, show, siblings, address) {
  const opened = Date.parse(show.openingDate);
  if (!opened) return 'no opening date';
  const touring = /tour/.test(String(show.category || '')) || /-tour-/.test(String(show.id || ''));
  const named = marketsNamed(u.pathname);
  if (named && !named.includes(touring ? 'tour' : show.category)) return 'the link names another market';
  if (!dates.length) {
    if (address === 'template') return 'no date, and the link has no title';
    if (touring) return 'no date, and a title tours more than once';
    return siblings.some((s) => !named || named.includes(s.category)) ? 'no date, and another production fits the link' : null;
  }
  const morningAfter = address === 'template';
  const from = opened - (morningAfter ? 0 : LEAD_DAYS) * DAY;
  const to = morningAfter ? opened + MORNING_AFTER_DAYS * DAY : touring ? (Date.parse(show.closingDate) || Infinity) : opened + PRESS_DAYS * DAY;
  if (dates.some((t) => t < from || t > to)) return 'dated outside this run\'s press window';
  const nearer = (s, t) => Date.parse(s.openingDate) && Math.abs(Date.parse(s.openingDate) - t) < Math.abs(opened - t);
  return dates.some((t) => siblings.some((s) => nearer(s, t))) ? 'another production opened nearer to the date' : null;
}

function bylineProblem(u, d, criticShows) {
  const critic = String(d.criticName || '').trim();
  if (!critic || /^(unknown|unnamed|staff)\b/i.test(critic)) return 'no named critic';
  const inLink = letters((u.searchParams.get('byline') || '').replace(/^\s*by\s+/i, ''));
  if (inLink && inLink !== letters(critic)) return 'the link names another critic';
  return criticShows >= MIN_CRITIC_SHOWS ? null : 'critic not known at this outlet';
}

/**
 * Does the record itself back the two "review" votes?
 * @param {object} d  review record
 * @param {object} show
 * @param {{quotes:string[], siblings?:object[], criticShows?:number, outletCounted?:boolean}} ctx
 *   quotes: the listing quotes voted on; siblings: other productions of the title; criticShows: other shows this critic
 *   has a file for at this outlet; outletCounted: the outlet already has a counted review of this show
 * @returns {{ok:boolean, why:string}}
 */
function splitEvidence(d, show, { quotes = [], siblings = [], criticShows = 0, outletCounted = false } = {}) {
  const no = (why) => ({ ok: false, why });
  if (outletCounted) return no('the outlet already has a counted review');
  let u;
  try { u = new URL(d.url); } catch { return no('no link'); }
  const address = reviewAddress(u, show.title);
  if (!address) return no('the link is not a review of this show');
  const byline = bylineProblem(u, d, criticShows);
  if (byline) return no(byline);
  const clean = quotes.map((q) => String(q).replace(/\s*(?:\.\.\.|…)?\s*read more\s*$/i, '').trim());
  if (!clean.some((q) => q.length >= MIN_QUOTE_CHARS)) return no('quote too short to score');
  if (clean.some((q) => NEXT_ENTRY_RE.test(q))) return no('the quote runs into another outlet\'s');
  const run = runProblem(articleDates(u, d), u, show, siblings, address);
  return run ? no(run) : { ok: true, why: `${address} review link` };
}

module.exports = { isTwoToOne, splitEvidence, reviewAddress, NEXT_ENTRY_RE };
