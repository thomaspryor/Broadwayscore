'use strict';
/**
 * BRO-10447: the Sunday Times shares thetimes.com with the daily, so a show that
 * holds the daily review reads as covered and the normal search never looks for
 * the Sunday one. The Times lists every article of a date at
 * /html-sitemap/YYYY-MM-DD; these are the pure decisions for reading the Sundays.
 */

const { foldDiacritics } = require('./title-match');

const FIRST_YEAR = 2016;
const LAST_YEAR = 2023;
const MIN_OUTLETS = 10;
const DAYS_BEFORE = 8;
const DAYS_AFTER = 36;
const DAY_MS = 864e5;

const norm = (s) => ` ${foldDiacritics(String(s || '')).toLowerCase().replace(/&/g, ' and ').replace(/[‘’']/g, '').replace(/[^a-z0-9]+/g, ' ').trim()} `;

function isLondonShow(show) {
  return /west-end|london/i.test(`${show.category || ''} ${show.market || ''}`);
}

function outletsByShow(reviews) {
  const by = new Map();
  for (const r of reviews) {
    if (!by.has(r.showId)) by.set(r.showId, new Set());
    by.get(r.showId).add(r.outletId);
  }
  return by;
}

/** Share of 2016-2023 London shows (10+ outlets) holding a Sunday Times review, per year. */
function coverageByYear(shows, reviews) {
  const by = outletsByShow(reviews);
  const out = {};
  for (const s of shows) {
    const year = Number(String(s.openingDate || '').slice(0, 4));
    if (!isLondonShow(s) || year < FIRST_YEAR || year > LAST_YEAR) continue;
    const outlets = by.get(s.id);
    if (!outlets || outlets.size < MIN_OUTLETS) continue;
    out[year] = out[year] || { shows: 0, held: 0 };
    out[year].shows += 1;
    if (outlets.has('sunday-times')) out[year].held += 1;
  }
  return out;
}

function missingShows(shows, reviews) {
  const by = outletsByShow(reviews);
  return shows.filter((s) => {
    const year = Number(String(s.openingDate || '').slice(0, 4));
    const outlets = by.get(s.id);
    return isLondonShow(s) && year >= FIRST_YEAR && year <= LAST_YEAR
      && outlets && outlets.size >= MIN_OUTLETS && !outlets.has('sunday-times');
  });
}

/** The Sundays (YYYY-MM-DD) on which a run's Sunday review could have appeared. */
function sundaysFor(openingDate) {
  const open = Date.parse(`${openingDate}T00:00:00Z`);
  if (!Number.isFinite(open)) return [];
  const out = [];
  for (let t = open - DAYS_BEFORE * DAY_MS; t <= open + DAYS_AFTER * DAY_MS; t += DAY_MS) {
    if (new Date(t).getUTCDay() === 0) out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

const OTHER_ARTFORM = /\b(film|films|movie|tv|television|dance|ballet|opera|book|books|album|pop|rock|classical|jazz|restaurant|art|exhibition|radio|podcast|game|car)\b[^:;]{0,12}\breviews?\b/i;

/** Could this sitemap link be a theatre review (single or round-up) for one of these titles? */
function isCandidateLink({ headline, url }, titles) {
  if (!/\/article\//.test(url || '')) return false;
  const h = String(headline || '');
  if (/\binterview\b/i.test(h)) return false;
  const named = titles.some((t) => namesTitle(h, t));
  const theatre = /\btheatre\b/i.test(h) || /\/theatre-dance\//.test(url);
  const review = /\breviews?\b/i.test(h) || /^theatre\s*:/i.test(h);
  if (named && (review || theatre)) return true;
  if (OTHER_ARTFORM.test(h)) return false;
  return theatre && review;
}

const VENUE_NOISE = /\b(theatre|theater|the|at|london|studio|playhouse|warehouse)\b/g;

function venueMentioned(text, venue) {
  const core = norm(venue).replace(VENUE_NOISE, ' ').replace(/\s+/g, ' ').trim();
  // "Playhouse Theatre" reduces to nothing: fall back to the full venue name.
  return norm(text).includes(core.length >= 3 ? ` ${core} ` : norm(venue));
}

// Titles that are also ordinary words or shared phrases need the venue even with a title in the headline.
const isShortTitle = (title) => titleVariants(title).some((t) => norm(t).trim().length <= 8);

const articleKey = (url) => {
  const slug = String(url || '').split(/[?#]/)[0].replace(/\/+$/, '').split('/').pop() || '';
  return slug.split('-').pop().toLowerCase();
};

/** The title as a page may print it: "9 to 5 The Musical" is often just "9 to 5". */
function titleVariants(title) {
  const bare = String(title || '').replace(/\s*[:–—-]?\s*(?:the|a new) musical$/i, '').trim();
  return [...new Set([title, bare].filter(Boolean))];
}

const namesTitle = (heading, title) => titleVariants(title).some((t) => norm(heading).includes(norm(t)));

/**
 * Title mentions. Case counts, so "Network" or "Six" as ordinary words do not;
 * `loose` (the headline already names the show) ignores it.
 */
function titleMentions(text, title, loose = false) {
  const clean = (v) => foldDiacritics(String(v || '')).replace(/[‘’'“”"]/g, '').replace(/&/g, 'and').replace(/\s+/g, ' ');
  const body = clean(text);
  return Math.max(0, ...titleVariants(title).map((v) => {
    const t = clean(v).replace(/[^A-Za-z0-9 ]+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return t ? (body.match(new RegExp(`(?<![A-Za-z0-9])${t}(?![A-Za-z0-9])`, loose ? 'gi' : 'g')) || []).length : 0;
  }));
}

// Sunday Times theatre writers. A feature or listing by anyone else is not a review.
const ST_CRITICS = /\b(letts|hart|jays|maxwell|segal|szalwinska|nicol|edwardes|davis|hodgkinson|treneman|marlowe|peter|halliburton)\b/i;
// Reviews of other things that happen to share a show's title.
const NOT_STAGE_RE = /\b(film|movie|tv|television|radio|book|album|podcast)\b[^:;]{0,12}\breviews?\b/i;
const SUNDAY_WRITERS = /\b(letts|hart|jays|segal|szalwinska|nicol|edwardes|dougill|hodgkinson|cairns|maxwell)\b/i;
const LISTING_RE = /what[’']s on|best of|critical list|things to do|the critics|unmissable|best (shows|theatre|plays)|to book now|preview/i;
const FOOTER_RE = /^(●|For (theatre )?tickets|What.s the best show|Follow @)/i;
const STAR_ROW_RE = /^(.{2,140}?)\s*(★{1,5}[✰☆]{0,4})(?![★✰☆])\s*(.*)$/;

function isReviewArticle(article) {
  const h = String(article.headline || '');
  if (LISTING_RE.test(h) || NOT_STAGE_RE.test(h)) return false;
  // Round-up items are signed with initials, whatever the page byline says.
  return ST_CRITICS.test(article.byline || '') || /\breviews?\b|^theatre\s*:/i.test(h);
}

// A round-up's closing capsules end on an address or a run date.
const CAPSULE_RE = /(London [A-Z]{1,2}\d{0,2}[A-Z]?|,? until [A-Z][a-z]{2,8} \d{1,2})\.?$/;

const headlineItems = (headline) => {
  const list = String(headline || '').replace(/^[^:]*reviews?\s*:\s*/i, '').split(/\s*;\s*/);
  return list.length > 1 ? list : [];
};

/** Index of the paragraph where each title's section starts, in page order; -1 if not found. */
function sectionStarts(paras, titles, from) {
  let next = from;
  return titles.map((t) => {
    for (let i = next; i < paras.length; i++) {
      if (titleMentions(paras[i], t, true)) { next = i + 1; return i; }
    }
    return -1;
  });
}

/** A round-up item ends at its writer's initials; what follows is the next item. */
function upToSignOff(paras) {
  const i = paras.findIndex((p) => /[.!?…’”"')][ \t]+[A-Z]{2,3}$/.test(p));
  return paras.slice(0, i < 0 ? paras.length : i + 1).join('\n\n');
}

const between = (paras, starts, k) => {
  const end = starts.slice(k + 1).find((i) => i > starts[k]);
  return paras.slice(starts[k], end === undefined ? paras.length : end).join('\n\n');
};

/** "Ain't Too Proud Prince Edward Theatre, London" -> the words that open the row. */
const rowLead = (head) => head.split(/\s+/).slice(0, 2).join(' ');

/**
 * This show's own part of a Sunday page: { text, stars, cut } or null when the
 * page holds several shows and this one's part cannot be told apart.
 * `how` is matchArticle's answer.
 */
function sectionFor(show, article, how) {
  let paras = String(article.text || '').split('\n').map((p) => p.trim()).filter((p) => p && !FOOTER_RE.test(p));
  // Only the capsules that close the page, and never one about this show: its own last words can end on its address.
  const own = (p) => venueMentioned(p, show.venue) || titleMentions(p, show.title) > 0;
  let tail = paras.length;
  while (tail > 1 && CAPSULE_RE.test(paras[tail - 1]) && !STAR_ROW_RE.test(paras[tail - 1]) && !own(paras[tail - 1])) tail -= 1;
  paras = paras.slice(0, tail);
  const whole = { text: paras.join('\n\n'), stars: leadingStars(paras[0]), cut: false };
  const rows = paras.map((p, i) => { const m = p.match(STAR_ROW_RE); return m && { i, head: m[1], stars: m[2], rest: m[3] }; }).filter(Boolean);
  // The Times rates out of five and often prints only the filled stars.
  const five = (r) => `${(r.stars.match(/★/g) || []).length}/5`;
  const isOwn = (head) => titleVariants(show.title).some((t) => norm(head).startsWith(norm(t)));
  if (rows.length) {
    const own = rows.filter((r) => isOwn(r.head));
    if (own.length === 1 && !(rows.length === 1 && own[0].i > 0 && how === 'body')) {
      const r = own[0];
      // One printed rating does not make the page one review: a later show's row can close a column.
      if (rows.length === 1 && (r.i === 0 || (how === 'headline' && headlineItems(article.headline).length < 2))) return { ...whole, text: upToSignOff(paras), stars: five(r) };
      // Rows that sit together are headings printed ahead of their reviews.
      const at = new Set(rows.map((x) => x.i));
      let first = r.i;
      let last = r.i;
      while (at.has(first - 1) && !paras[first - 1].match(STAR_ROW_RE)[3]) first -= 1;
      while (at.has(last + 1) && !paras[last].match(STAR_ROW_RE)[3]) last += 1;
      const next = rows.find((x) => x.i > last);
      const end = next ? next.i : paras.length;
      if (first === last && (r.rest || end > last + 1)) return { text: upToSignOff(paras.slice(r.i, end)), stars: five(r), cut: true };
      const block = rows.filter((x) => x.i >= first && x.i <= last);
      const k = block.indexOf(r);
      // Some pages print the heading block after the reviews instead.
      const trailing = end <= last + 1;
      // A lone row after the reviews: nothing says which of them it rates.
      if (trailing && block.length === 1) return null;
      const from = trailing ? 0 : last + 1;
      const body = paras.slice(0, trailing ? first : end);
      const starts = sectionStarts(body, block.map((x) => (x === r ? show.title : rowLead(x.head))), from);
      if (k === 0) {
        if (starts[1] === from) return null;
        starts[0] = from;
      }
      if (starts[k] < 0 || (block[k + 1] && starts[k + 1] < 0)) return null;
      return { text: `${r.head} ${r.stars}\n\n${upToSignOff(between(body, starts, k).split('\n\n'))}`, stars: five(r), cut: true };
    }
    // A page rating only another show is not this show's, unless the headline is ours.
    else if (rows.length > 1) return null;
  }
  const items = headlineItems(article.headline);
  if (items.length) {
    const k = items.findIndex((t) => namesTitle(t, show.title));
    if (k >= 0) {
      const starts = sectionStarts(paras, items.map((t, i) => (i === k ? show.title : t.split(/\s+(?:at|and)\s+|,/)[0])), 0);
      if (k === 0) {
        if (starts[1] === 0) return null;
        starts[0] = 0;
      }
      if (starts[k] < 0 || (items[k + 1] && starts[k + 1] < 0)) return null;
      return { text: between(paras, starts, k), stars: null, cut: true };
    }
  }
  if (how === 'headline') return whole;
  // A later show in a column without headings: from its first mention on.
  const first = paras.findIndex((p) => titleMentions(p, show.title));
  if (first < 0) return null;
  const text = upToSignOff(paras.slice(first));
  return venueMentioned(text, show.venue) && titleMentions(text, show.title) >= 2 ? { text, stars: null, cut: first > 0 } : null;
}

/**
 * Is this Sunday article this show's review? 'headline' (named in the headline),
 * 'body' (a column that names the title and the venue), or null.
 */
function matchArticle(show, article) {
  if (!isReviewArticle(article)) return null;
  const named = namesTitle(article.headline, show.title);
  const inBody = titleMentions(article.text, show.title, named);
  if (!inBody) return null;
  const venue = venueMentioned(`${article.headline}\n${article.text}`, show.venue);
  if (named && (venue || !isShortTitle(show.title))) return 'headline';
  // A column's headline need not name every show; one passing mention is not a review.
  if (venue && inBody >= 2) return 'body';
  return null;
}

// Daily critics whose Sunday-dated pieces are the online copy of a weekday review.
const DAILY_CRITICS = /\b(davis)\b/i;
const isDaily = (byline, date) => DAILY_CRITICS.test(byline || '') || (/\bmaxwell\b/i.test(byline || '') && !((String(date).match(/\b(?:19|20)\d\d\b/) || [])[0] >= '2023'));

/** A review held as the daily's that The Times' own index shows is a Sunday one. */
function isMisfiledSunday(review, sundayLink) {
  if (!sundayLink || !review.url) return false;
  const byline = String(review.criticName || '');
  if (isDaily(byline, review.publishDate || '') || LISTING_RE.test(sundayLink.headline)) return false;
  // Deleting the daily file needs positive evidence: a multi-show Sunday column or a Sunday writer.
  return (headlineItems(sundayLink.headline).length > 0 && isReviewArticle({ headline: sundayLink.headline, byline }))
    || SUNDAY_WRITERS.test(byline);
}

/**
 * The one article to file for a show, or null. `heldUrls` are the daily
 * reviews already on file: the same article is never a second, Sunday review.
 */
function pickArticle(show, articles, heldUrls) {
  const held = new Set(heldUrls.filter(Boolean).map(articleKey));
  const window = new Set(sundaysFor(show.openingDate));
  const open = Date.parse(show.openingDate);
  const hits = articles
    .filter((a) => window.has(a.date) && !held.has(articleKey(a.url)) && !isDaily(a.byline, a.date))
    .map((a) => ({ ...a, how: matchArticle(show, a) }))
    .filter((a) => a.how)
    .map((a) => ({ ...a, section: sectionFor(show, a, a.how) }));
  // A page we cannot cut ranks last: it is reported, never filed whole.
  const rank = (a) => (a.section ? 0 : 1) * 1e6 + (a.how === 'headline' ? 0 : 1) * 1000 + Math.abs(Date.parse(a.date) - open) / DAY_MS;
  return hits.sort((a, b) => rank(a) - rank(b))[0] || null;
}

/** "★★★✰✰ I'm all for..." on a single-show page is that review's own rating. */
function leadingStars(text) {
  const m = String(text || '').match(/^\s*(★{1,5})(✰{0,4}|☆{0,4})(?![★✰☆])/);
  return m && m[1].length + m[2].length === 5 ? `${m[1].length}/5` : null;
}

/** A show is settled (never searched again) once filed, or once every Sunday of its run was read. */
function outcomeFor(show, hit, readSundays, unreadUrls) {
  if (hit) return hit.section ? 'found' : 'needs-split';
  const window = sundaysFor(show.openingDate);
  if (!window.length || window.some((d) => !readSundays.has(d))) return 'incomplete';
  return unreadUrls.some((u) => window.includes(u.date)) ? 'incomplete' : 'none';
}

/** The names a page's data gives as its author, from the text of its ld+json blocks. '' when it names nobody. */
function pageAuthors(blocks) {
  const { parseJsonLd } = require('./jsonld');
  for (const node of (blocks || []).flatMap(parseJsonLd)) {
    const names = [].concat(node.author || []).map((a) => (a && a.name) || '').filter(Boolean);
    if (names.length) return names.join(', ');
  }
  return '';
}

module.exports = {
  pageAuthors, titleVariants, isMisfiledSunday, sectionFor, isReviewArticle,
  articleKey, titleMentions, matchArticle, pickArticle, leadingStars, outcomeFor,
  FIRST_YEAR, LAST_YEAR, norm, isLondonShow, coverageByYear, missingShows,
  sundaysFor, isCandidateLink, venueMentioned,
};
