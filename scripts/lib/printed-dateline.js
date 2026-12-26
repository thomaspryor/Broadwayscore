'use strict';
/**
 * BRO-9312: datelines an outlet prints in its article text in a shape the "Month D, YYYY" byline
 * reader (body-date-mismatch.extractDateFromText) cannot read. Every review from these outlets
 * landed undated although its page said when it was published:
 *   - "Thursday, 17th December — By Lucy Popescu" (Islington Tribune, Camden New Journal,
 *     Westminster Extra): no year. The weekday fixes it: a day and month fall on the same weekday
 *     only every 5, 6 or 11 years, so inside one production's run there is one possible year. Two
 *     possible years, or a show with no dates, gives null: never a guess.
 *   - "Mon, 10/26/2026 - 5:50pm by <name>" (Drupal, Spotlight on Lake). The weekday must match.
 *   - "Review date: 18 Dec 2026" (Chortle), "Review Date August 25, 2026" (Curtain Call Chicago).
 * Pure: no I/O, never a URL.
 */

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?';
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const WEEKDAY = '(Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day';

// The dash + "By <Name>" is required: "opened on Thursday, 9th November" in prose is not a dateline.
const YEARLESS = new RegExp(`\\b${WEEKDAY},?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH})\\s*[—–-]+\\s*By\\s+[A-Z]`);
const DRUPAL = /\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+(\d{2})\/(\d{2})\/(\d{4})\s+-\s+\d{1,2}:\d{2}\s*[ap]m\b/i;
const REVIEW_DATE = new RegExp(`\\bReview date:?\\s+(?:(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH}),?\\s+(\\d{4})|(${MONTH})\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4}))\\b`, 'gi');

const HEAD_CHARS = 500;
const DAY_MS = 86400000;
/** A review may run this long before the first performance (press days, transfers) or after the last one. */
const WINDOW_BEFORE_DAYS = 30;
const WINDOW_AFTER_DAYS = 90;

const monthNumber = (name) => MONTHS.findIndex((m) => m.startsWith(String(name).toLowerCase().slice(0, 3))) + 1;

/** YYYY-MM-DD when the calendar day exists, else null. */
function ymd(y, m, d) {
  const t = new Date(Date.UTC(+y, +m - 1, +d));
  if (t.getUTCFullYear() !== +y || t.getUTCMonth() !== +m - 1 || t.getUTCDate() !== +d) return null;
  return t.toISOString().slice(0, 10);
}
const weekdayOf = (date) => DAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];
const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const isoDay = (v) => {
  const s = String(v || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(`${s}T00:00:00Z`)) ? s : null;
};

/**
 * The one year in which "Thursday, 17th December" is a Thursday inside this production's run.
 * @returns {string|null} YYYY-MM-DD
 */
function resolveYearlessDate({ weekday, day, month, show, notAfter }) {
  if (!show) return null;
  const first = isoDay(require('./date-guard').earliestShowDate(show));
  if (!first) return null;
  const from = addDays(first, -WINDOW_BEFORE_DAYS);
  const closed = isoDay(show.closingDate);
  const lastDay = closed ? addDays(closed, WINDOW_AFTER_DAYS) : notAfter;
  const to = lastDay < notAfter ? lastDay : notAfter;
  const hits = [];
  for (let y = +from.slice(0, 4); y <= +to.slice(0, 4); y++) {
    const d = ymd(y, month, day);
    if (d && d >= from && d <= to && weekdayOf(d) === weekday) hits.push(d);
  }
  return hits.length === 1 ? hits[0] : null;
}

/**
 * @param {string} text  the article's extracted text
 * @param {object} [opts]
 * @param {object|null} [opts.show]  shows.json record (needed for a dateline with no year)
 * @param {string|null} [opts.fetchedAt]  when the text was fetched; the date cannot be later than the day after
 * @param {Date} [opts.now]
 * @returns {{date: string, method: 'review-date-label'|'drupal-submitted'|'weekday-byline'}|null}
 */
function printedDateline(text, { show = null, fetchedAt = null, now = new Date() } = {}) {
  if (typeof text !== 'string' || !text) return null;
  const notAfter = addDays(isoDay(fetchedAt) || now.toISOString().slice(0, 10), 1);
  const bounded = (date, method) => (date && date >= '1990-01-01' && date <= notAfter ? { date, method } : null);

  const labelled = new Set([...text.matchAll(REVIEW_DATE)]
    .map((m) => (m[1] ? ymd(m[3], monthNumber(m[2]), m[1]) : ymd(m[6], monthNumber(m[4]), m[5]))));
  if (labelled.size === 1) return bounded([...labelled][0], 'review-date-label');
  if (labelled.size > 1) return null;

  const head = text.slice(0, HEAD_CHARS);
  const sub = head.match(DRUPAL);
  if (sub) {
    const d = ymd(sub[4], sub[2], sub[3]);
    return d && weekdayOf(d) === sub[1].toLowerCase() ? bounded(d, 'drupal-submitted') : null;
  }
  const y = head.match(YEARLESS);
  if (y) {
    const d = resolveYearlessDate({ weekday: y[1].toLowerCase().slice(0, 3), day: +y[2], month: monthNumber(y[3]), show, notAfter });
    return bounded(d, 'weekday-byline');
  }
  return null;
}

/**
 * The review's own date from its body text: the printed dateline first (a posted stamp beats the run
 * date a listing prints beside it), then the full-date byline.
 * A URL path date only vetoes (bodyPublishDateFallback, BRO-5351).
 * @returns {{publishDate: string|null, dateSource?: 'text-regex', reason?: string}}
 */
function bodyTextPublishDate(text, { url = null, show = null, fetchedAt = null, now = new Date() } = {}) {
  if (typeof text !== 'string' || text.length <= 100) return { publishDate: null, reason: 'no-body-date' };
  const printed = printedDateline(text, { show, fetchedAt, now });
  const textDate = (printed && printed.date) || require('./body-date-mismatch').extractDateFromText(text) || null;
  return require('./publish-date-provenance').bodyPublishDateFallback({
    textDate, urlDate: url ? require('./url-date').extractDateFromUrl(url) : null,
  });
}

/**
 * May the backfill date this stored record from the dateline its text prints? Same vetoes as every other
 * writer: a disagreeing URL date (BRO-5351) and a date implausible for this production.
 * @param {(text: string) => string|null} [opts.readDate]  a second reader, asked only when the text prints no
 *   dateline (never after a refused one) and held to the same vetoes
 * @returns {{date: string, method: string}|{skip: string}|null}  null when the text prints no date
 */
function storedTextDateline(data, { show = null, now = new Date(), readDate = null } = {}) {
  const fetchedAt = data.textFetchedAt || data.firstSeenAt || null;
  const printed = printedDateline(data.fullText, { show, fetchedAt, now });
  const read = printed || !readDate || !data.fullText ? null : readDate(data.fullText);
  if (!printed && !read) return null;
  const r = printed ? bodyTextPublishDate(data.fullText, { url: data.url, show, fetchedAt, now })
    : require('./publish-date-provenance').bodyPublishDateFallback({ textDate: read, urlDate: data.url ? require('./url-date').extractDateFromUrl(data.url) : null });
  if (!r.publishDate) return { skip: `${printed ? printed.date : read} not stored: ${r.reason}` };
  const refusal = require('./gap-acceptance').pageDateRefusal(r.publishDate, data, show);
  return refusal ? { skip: `not stored: ${refusal}` } : { date: r.publishDate, method: printed ? printed.method : 'text-regex' };
}

module.exports = {
  storedTextDateline, printedDateline, resolveYearlessDate, bodyTextPublishDate };
