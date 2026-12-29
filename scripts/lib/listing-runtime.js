'use strict';
/**
 * listing-runtime.js (BRO-10182): a production's running time as its official listing prints it, and what to do when
 * ours differs. Pure functions for scripts/compare-listing-runtimes.js.
 *
 * Why: a runtime was filled once and, after the show closed, never compared with anything. In Dec 2026 about 15% of the
 * runtimes that Playbill or Official London Theatre could check were off by more than 10 minutes (Redwood said 2h 30m,
 * it ran 1h 50m). The listing was right in 33 of 42 disagreements checked against reviews and theatre sites and ours in
 * 8, so a listing never overwrites a runtime by itself: a different value is held (runtimeHeld) until
 * settle-long-runtimes.js finds it confirmed on another site. A missing runtime is filled straight away.
 */
const { parseRuntimeMinutes } = require('./parse-runtime');
const { formatRuntime } = require('./long-runtime-settlement');
const { normalizeTitle, stripSuffix, titlesMatch } = require('./title-normalization');

const TOLERANCE_MINUTES = 10;
const CLOSING_WINDOW_DAYS = 21; // same run: the listing's closing date and ours are this close
const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, ninety: 90 };

const pageText = (html) => String(html || '').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' ')
  .replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;|&#0?38;/g, '&').replace(/&#8217;|&#0?39;|&rsquo;/g, "'").replace(/\s+/g, ' ').trim();

/** Minutes at the START of a text: "2 hours and 35 minutes, including...", "2h15", "3hr 10mins", "90 minutes". */
function leadingMinutes(text) {
  const t = String(text || '').toLowerCase().trim().replace(/^(?:approx(?:imately|\.)?|about|around|circa|c\.)\s*/, '')
    .replace(/\b(one|two|three|four|five|ninety)\b/g, (w) => NUMBER_WORDS[w]);
  let m = /^(\d{1,2})\s*h(?:ours?|rs?|r)?\.?(?![a-z])(?:\s*(?:and|,|&)?\s*(?:(\d{1,2})(?:\s*m(?:in(?:ute)?s?)?\b|(?![\d-])\b)|(a half)))?/.exec(t);
  let minutes = null;
  if (m) minutes = Number(m[1]) * 60 + (m[3] ? 30 : Number(m[2] || 0));
  else if ((m = /^(\d{2,3})\s*[- ]?m(?:in(?:ute)?s?)?\b/.exec(t))) minutes = Number(m[1]);
  return minutes !== null && minutes >= 15 && minutes <= 600 ? minutes : null;
}

/** Playbill production page: <span>Running Time:</span> 2 hours, with no intermission. */
function playbillRuntime(html) {
  const m = /Running Time:?\s*<\/[a-z0-9]+>([\s\S]{0,300}?)<\/li>/i.exec(String(html || ''));
  return m ? leadingMinutes(pageText(m[1])) : null;
}

/** Official London Theatre show page: title, closing date (YYYY-MM-DD), running time in minutes and the venues it links. */
function oltShowPage(html) {
  const text = pageText(html);
  const title = pageText((/<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(String(html || '')) || [])[1]);
  const c = /\bClosing\s+(\d{2})\/(\d{2})\/(\d{4})/.exec(text);
  const r = /\bRunning Time\s+(.{1,60})/.exec(text);
  const venues = [...new Set([...String(html || '').matchAll(/href="[^"]*\/venue\/([^"/]+)/g)].map((m) => m[1]))];
  return { title, closing: c ? `${c[3]}-${c[2]}-${c[1]}` : null, minutes: r ? leadingMinutes(r[1]) : null, venues };
}

const titleKey = (t) => stripSuffix(normalizeTitle(String(t || ''))).replace(/\s+/g, '');
const daysApart = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 864e5;

/**
 * London page addresses end in a number (/show/the-lion-king-111/): could this page be about one of these titles?
 * Lets the caller skip pages of shows we don't list, or that already carry this site's runtime.
 */
function londonPageFilter(shows) {
  const keys = new Set(shows.map((s) => titleKey(String(s.title || '').replace(/['’]/g, ''))));
  return (url) => {
    const slug = (/\/show\/([^/]+)/.exec(url) || [])[1];
    return !!slug && keys.has(titleKey(slug.replace(/-\d+$/, '').replace(/-/g, ' ')));
  };
}

const venueWords = (v) => String(v || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f'’]/g, '').split(/[^a-z0-9]+/)
  .filter((w) => w.length > 2 && !/^(?:the|theatre|theater|london|royal|studio|main|house|new|and)$/.test(w));

/** Do the page's venue links name this venue? Compared by distinctive words, so "Dorfman" fits "dorfman-theatre". */
function sameVenue(venue, pageVenues) {
  const on = new Set(pageVenues.flatMap(venueWords));
  return venueWords(venue).some((w) => on.has(w));
}

/**
 * The London show whose run this page describes, or null when unsure. Same title and a closing date within
 * CLOSING_WINDOW_DAYS are not enough on their own: a dozen theatres each play a Cinderella to early January. A page that
 * names its venue must name ours; one that names none (old pages) must close on the same day.
 */
function matchLondonShow(page, shows) {
  if (!page.title || !page.closing) return null;
  const key = titleKey(page.title);
  const near = shows.filter((s) => s.closingDate && titleKey(s.title) === key && titlesMatch(s.title, page.title))
    .map((show) => ({ show, days: daysApart(show.closingDate, page.closing) }))
    .filter((x) => (page.venues && page.venues.length ? x.days <= CLOSING_WINDOW_DAYS && sameVenue(x.show.venue, page.venues) : x.days === 0));
  if (near.length !== 1) return null;
  return near[0].show;
}

/**
 * Every value the models have finished ruling on for this show. runtimeCheck describes the latest one; earlier ones stay
 * in `ruled`, or two listings that disagree would replace each other's verdict and be searched again for ever.
 */
function ruledValues(check) {
  if (!check) return [];
  return [...new Set([...(check.ruled || []), ...(check.done ? [check.value] : [])])];
}

/** The next runtimeCheck record: `fields`, plus the values ruled on before it. */
function nextCheck(previous, fields) {
  const ruled = ruledValues(previous).filter((v) => v !== fields.value);
  return ruled.length ? { ...fields, ruled } : fields;
}

/**
 * Should a ticket site's different runtime leave this one alone? Yes when a second source confirmed the published value
 * after the show opened (before that, a show in previews may still be cut).
 */
function confirmedRuntimeStands(show) {
  const v = show.runtimeVerified;
  if (!v || !show.runtime || v.runtime !== show.runtime) return false;
  return !!show.openingDate && !!v.at && v.at.slice(0, 10) >= show.openingDate;
}

/**
 * Apply a listing's running time to a show row.
 * @param {object} show  mutated when the result is 'filled' or 'held'
 * @param {{minutes:number, url:string}} listing
 * @param {{today:string}} opts
 * @returns {'filled'|'held'|'agrees'|'settled'|'waiting'}
 */
function applyListingRuntime(show, { minutes, url }, { today }) {
  const value = formatRuntime(minutes);
  const check = show.runtimeCheck;
  if (ruledValues(check).includes(value)) return 'settled'; // the models already ruled on this value
  const ours = show.runtime ? parseRuntimeMinutes(show.runtime) : null;
  if (ours !== null && Math.abs(ours - minutes) <= TOLERANCE_MINUTES) return 'agrees';
  if (show.runtimeVerified && show.runtimeVerified.runtime === show.runtime && show.runtime) return 'settled';
  if (show.runtimeHeld) return 'waiting';
  if (!show.runtime) {
    show.runtime = value; // over 3.5h: shows-write-guard holds it for the model check
    show.runtimeSource = url;
    return 'filled';
  }
  if (ours === null) return 'settled'; // "varies" and the like: written by hand
  show.runtimeHeld = { value, heldAt: today, source: url };
  return 'held';
}

const siteOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };

/** A listing cannot confirm itself: pages on the site a held value came from are not evidence for it. */
function independentUrls(urls, held) {
  const site = held && held.source ? siteOf(held.source) : '';
  return site ? urls.filter((u) => siteOf(u) !== site) : urls;
}

module.exports = { TOLERANCE_MINUTES, leadingMinutes, playbillRuntime, oltShowPage, londonPageFilter, sameVenue, matchLondonShow, ruledValues, nextCheck, confirmedRuntimeStands, applyListingRuntime, independentUrls };
