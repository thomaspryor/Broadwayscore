'use strict';
/**
 * BRO-5678: a missing-show request for a Broadway or Off-Broadway production
 * that has no regional review roundup (an older Off-Broadway run, say) used to
 * dead-end in add-requested-show.js, and a session hand-built the
 * data/pending-fixes add-show plan from the show's Playbill /production/ page
 * (bro-5676.json, Love, Love, Love 2016). This module does that step.
 *
 * It reads ONE Playbill production page and turns it into the same add-show
 * action execute-approved-fix.js applies. It never writes shows.json: the
 * caller emits the action for a plan (scripts/new-fix-plan.js --actions=...).
 * Every fact comes from the page; anything the page does not state stays out
 * of the row (no synopsis, since Playbill's text is theirs, not ours).
 *
 * Refuses (ok:false with a reason) instead of guessing when:
 *   - the page is not a Playbill production page (no "(Market, Venue, YYYY)" title),
 *   - the market is not Broadway or Off-Broadway (London, regional and tours have their own add paths),
 *   - the page title does not match the requested title (a SERP collision),
 *   - the page has neither an opening date nor a first preview,
 *   - the credits do not say whether it is a play or a musical,
 *   - applyAddShow() itself refuses the row (existing id or slug, duplicate production, retired id, bad shape).
 *
 * Pure: no network, no file writes. Callers inject the HTML.
 */
const { parseTitleVenueYear, parseFactDates } = require('../validate-show-venue');
const { classifyTitleDelta } = require('./aggregator-candidate-extract');
const { decodeEntities } = require('./reverse-discovery');
const { applyAddShow } = require('./add-show-action');

const MARKET_CATEGORY = { broadway: 'broadway', 'off-broadway': 'off-broadway' };

// Credit labels Playbill prints on its own line ("Playwright:", then the name on the next line).
// A bare "Music:" / "Composer:" credit also appears on plays with incidental music,
// so only a lyrics or book credit makes it a musical.
const MUSICAL_LABEL_RE = /^(?:lyrics|book|music and lyrics|book and lyrics|book, music and lyrics|music & lyrics|lyricist)(?: by)?\s*:$/i;
const PLAY_LABEL_RE = /^(?:playwright|written by)\s*:$/i;
const LABEL_ROLE = [
  [/^playwright\s*:$/i, 'Playwright'],
  [/^written by\s*:$/i, 'Playwright'],
  [/^book(?: by)?\s*:$/i, 'Book'],
  [/^music(?: by)?\s*:$/i, 'Music'],
  [/^lyrics(?: by)?\s*:$/i, 'Lyrics'],
  [/^(?:music and lyrics|music & lyrics)(?: by)?\s*:$/i, 'Music & Lyrics'],
  [/^book and lyrics(?: by)?\s*:$/i, 'Book & Lyrics'],
  [/^book, music and lyrics(?: by)?\s*:$/i, 'Book, Music & Lyrics'],
];

/** The page's visible text, one tag-delimited fragment per line. */
function pageLines(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '\n')
    .replace(/<style[\s\S]*?<\/style>/gi, '\n')
    .replace(/<[^>]+>/g, '\n')
    .split('\n')
    .map((l) => decodeEntities(l).replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/** Split "A, B and C" into names. */
function splitNames(s) {
  return String(s || '')
    .split(/\s*,\s*|\s+and\s+|\s*&\s*/)
    .map((n) => n.trim())
    .filter((n) => n && n.length <= 80);
}

/**
 * Credits from the production block: the lines between the venue line and the
 * "First Preview" fact (the rest of the page is site chrome, awards and ads).
 */
function parseCredits(lines, venue) {
  let start = venue ? lines.findIndex((l) => l === venue) : -1;
  if (start < 0) start = lines.findIndex((l) => /^SYNOPSIS:?$/i.test(l));
  if (start < 0) return { cast: [], creativeTeam: [], type: null };
  let end = lines.findIndex((l, i) => i > start && /^(First Preview|Opening Date|Buy)$/i.test(l));
  if (end < 0) end = Math.min(lines.length, start + 60);
  const block = lines.slice(start, end);

  const cast = [];
  const creativeTeam = [];
  let musical = false;
  let play = false;
  for (let i = 0; i < block.length; i++) {
    const line = block[i];
    const dir = line.match(/^Directed by (.+)$/i);
    if (dir) for (const name of splitNames(dir[1])) creativeTeam.push({ name, role: 'Director' });
    const castM = line.match(/^Cast Includes (.+)$/i);
    if (castM) for (const name of splitNames(castM[1])) cast.push({ name, role: null });
    if (MUSICAL_LABEL_RE.test(line)) musical = true;
    if (PLAY_LABEL_RE.test(line)) play = true;
    const role = LABEL_ROLE.find(([re]) => re.test(line));
    if (role && block[i + 1] && !/:$/.test(block[i + 1])) {
      for (const name of splitNames(block[i + 1])) creativeTeam.push({ name, role: role[1] });
    }
  }
  // A musical's page can also carry a "Playwright:" for its book writer; lyrics/book credits decide.
  const type = musical ? 'musical' : play ? 'play' : null;
  return { cast, creativeTeam, type };
}

/** "Roundabout Theatre Company - Laura Pels Theatre" -> "Laura Pels Theatre" (the house, not the producer). */
function houseFromPlaybillVenue(venue) {
  const parts = String(venue || '').split(/\s+-\s+/).map((p) => p.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : null;
}

function slugify(s) {
  return String(s || '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[''"“”‘’]/g, '')
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

// An opening this long ago with no closing date on the page is not evidence the
// run is still going: refuse rather than publish a stale "open" row.
const OPEN_WITHOUT_CLOSING_MAX_DAYS = 540;

function daysBetween(a, b) {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
}

function statusFor({ firstPreview, openingDate, closingDate }, today) {
  if (closingDate && closingDate < today) return 'closed';
  if (openingDate && openingDate <= today) {
    if (!closingDate && daysBetween(openingDate, today) > OPEN_WITHOUT_CLOSING_MAX_DAYS) return null;
    return 'open';
  }
  if (firstPreview && firstPreview <= today) return 'previews';
  return 'upcoming';
}

/**
 * @param {object} o
 * @param {string} o.requestTitle  what the reader asked for
 * @param {string} o.url           the Playbill /production/ URL the HTML came from
 * @param {string} o.html          that page's HTML
 * @param {Array}  o.shows         current shows.json rows (not mutated)
 * @param {string} o.today         YYYY-MM-DD
 * @param {Function} [o.isRetired] injectable retired-id check (tests)
 * @returns {{ok:true, action:object} | {ok:false, reason:string}}
 */
function buildAddShowActionFromPlaybill({ requestTitle, url, html, shows, today, isRetired }) {
  if (!/playbill\.com\/production\//i.test(String(url || ''))) return { ok: false, reason: `not a Playbill /production/ URL: ${url}` };
  const tv = parseTitleVenueYear(String(html || ''));
  if (!tv || !tv.market || !tv.venue) return { ok: false, reason: 'page title is not "Title (Market, Venue, YYYY)": not a Playbill production page' };
  const category = MARKET_CATEGORY[tv.market.toLowerCase()];
  if (!category) return { ok: false, reason: `Playbill market "${tv.market}" is not Broadway or Off-Broadway; that market has its own add path` };
  const title = tv.rawTitle;
  // Only an exact (normalised) title match: a near-miss ("typo") on a short title
  // can be a different show, and the row's title, id and cast come from this page.
  if (classifyTitleDelta(requestTitle, title) !== 'match') {
    return { ok: false, reason: `Playbill page title "${title}" does not match the requested "${requestTitle}"` };
  }
  const dates = parseFactDates(String(html));
  if (!dates.openingDate && !dates.firstPreview) return { ok: false, reason: 'Playbill page has neither an opening date nor a first preview' };
  const ordered = [dates.firstPreview, dates.openingDate, dates.closingDate].filter(Boolean);
  if (ordered.some((d, i) => i > 0 && d < ordered[i - 1])) {
    return { ok: false, reason: `Playbill dates are out of order (preview ${dates.firstPreview || '-'}, opening ${dates.openingDate || '-'}, closing ${dates.closingDate || '-'}): the page parse is not trustworthy` };
  }
  const venue = houseFromPlaybillVenue(tv.venue);
  const { cast, creativeTeam, type } = parseCredits(pageLines(html), tv.venue);
  if (!type) return { ok: false, reason: 'Playbill credits name no playwright or composer, so play vs musical is unknown' };

  const year = (dates.openingDate || dates.firstPreview).slice(0, 4);
  const id = `${slugify(title)}${category === 'off-broadway' ? '-off-broadway' : ''}-${year}`;
  const status = statusFor(dates, today);
  if (!status) return { ok: false, reason: `opened ${dates.openingDate} with no closing date on Playbill: whether it is still running is unknown` };
  const show = {
    id,
    title,
    slug: id,
    venue,
    status,
    type,
    category,
    market: 'broadway',
    tags: status === 'closed' && Number(year) < Number(today.slice(0, 4)) - 1 ? ['historical'] : [],
    openingDateSource: 'playbill',
    discoverySource: 'manual-user-request',
    ticketLinks: [],
    cast,
    creativeTeam,
    evidenceUrls: [url],
  };
  if (dates.firstPreview) show.previewsStartDate = dates.firstPreview;
  if (dates.openingDate) show.openingDate = dates.openingDate;
  if (dates.closingDate) show.closingDate = dates.closingDate;

  const action = {
    type: 'add-show',
    show,
    description: `Add ${title} (${tv.market}, ${venue}${dates.openingDate ? `, opened ${dates.openingDate}` : `, previews ${dates.firstPreview}`}${dates.closingDate ? `, closed ${dates.closingDate}` : ''}) per Playbill ${url}`,
  };
  // The executor's own gate, run now on a copy, so a plan that CI would refuse is never emitted.
  const trial = applyAddShow((shows || []).slice(), action, isRetired ? { isRetired } : {});
  if (!trial.ok) return { ok: false, reason: trial.reason, duplicateOf: trial.duplicateOf || null };
  return { ok: true, action };
}

module.exports = { buildAddShowActionFromPlaybill, parseCredits, pageLines, houseFromPlaybillVenue, slugify, statusFor };
