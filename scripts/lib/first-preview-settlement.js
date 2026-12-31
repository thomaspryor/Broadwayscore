'use strict';
/**
 * first-preview-settlement.js (BRO-7275)
 *
 * A postponed first preview is written from the press on the day it is announced.
 *
 * Downstate's first preview moved from October 17 to 20 to 22 (illness). Playbill and
 * broadway.com said so the same day; the site kept October 17 for three days, until a
 * worker had read the "Opening-date audit: 1 show need review" card (BRO-5556). The daily
 * IBDB pass (decidePreviewsRefresh) could not help: IBDB still said October 17.
 *
 * Runs inside audit-closing-dates.js, which validates and pushes core data, an hour
 * before audit-opening-dates.js, so that audit finds the corrected date and files nothing.
 * Only a date a credible outlet's delay story states in words is written, only later, and
 * only around the stored day. Everything else is left for the opening-date audit's card.
 */

const { isDelayStory } = require('./opening-date-triage');
const { takeDaily } = require('./run-rotation');

const DAY = 86400000;
const AFTER_DAYS = 7;       // stored first preview at most this long ago
const BEFORE_DAYS = 21;     // or this far ahead (the press search looks back 30 days)
const MAX_SHIFT_DAYS = 30;  // as MAX_PREVIEWS_SHIFT_DAYS in ibdb-opening-refresh.js
const STORY_MAX_AGE_DAYS = 10;
const ACTIVE = new Set(['announced', 'upcoming', 'previews', 'open']);
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'june?', 'july?', 'aug', 'sept?', 'oct', 'nov', 'dec'];

const days = (a, b) => Math.round((Date.parse(a) - Date.parse(b)) / DAY);

const DATE = new RegExp(`\\b(${MONTHS.join('|')})[a-z]*\\.? (\\d{1,2})(?!\\d)`, 'gi');
// The sentence has to be about the run's first preview starting, not about performances in general.
const STARTS = /\b(?:first|1st)\s+(?:\w+\s+){0,2}preview\b|\b(?:begin|start|commence)(?:s|ning|ing)?\s+previews\b|\bpreviews\s+(?:(?:\w+\s+){0,4}(?:begin|start|commence)|(?:have been|were|are)\s+(?:now\s+)?(?:delayed|postponed|pushed|moved|rescheduled)\b)/i;
// Anything here and the sentence may mean something else: a run picking up again, a performer, another production, a date nobody is sure of.
const UNSURE = /\b(?:not|never|no longer|resum\w*|return\w*|re-?open\w*|again|since|cancel\w*|his|her|their|role|debut|joins?|joining|star|understudy|tour|west end|london|off-broadway|indefinite\w*|earliest|tentativ\w*|hop(?:e|es|ed|ing)|expect\w*|likely|might|could|may (?:be|now|begin|start)|if|around|approximately|or later|further|pending|subject to|unless|tba|tbd|updat\w*|announc\w*|called off|scrapp\w*|scrubb\w*|axed|shelved)\b|n['\u2019]t\b/i;

// The whole clause up to the date has to be one of these. A date after any other verb ("an update
// on October 22") is about something else, however much the sentence talks of previews.
const DAY_NAMED = '[a-z]+ \\d{1,2}';
const FIRST = '(?:the |its )?(?:(?:first|1st) (?:broadway )?preview|(?:broadway )?previews)';
const SHOW = 'the (?:play|musical|show|production|revival)';
const WILL = '(?:will now|now will|will|(?:is|are) now (?:scheduled|set|slated) to)';
const MOVED = '(?:delayed|postponed|pushed(?: back)?|moved|rescheduled)';
const GIVES_DAY = new RegExp(`^(?:now )?(?:${[
  `${FIRST} ${WILL} (?:begin|start|commence|be)(?: on)?`,
  `(?:${SHOW} )?${WILL} (?:begin|start|commence) (?:previews|performances)(?: on)?`,
  `(?:${FIRST} (?:has been|have been|was|were|is|are)(?: now)? ${MOVED}|${SHOW} has(?: now)? ${MOVED} its (?:${DAY_NAMED} )?first preview)`
    + `(?: from ${DAY_NAMED})?(?: (?:to|until) ${DAY_NAMED} and (?:then|later|now))? (?:to|until)`,
].join('|')})$`, 'i');

/** Weekdays and month dots out, so "begin Thurs., Oct. 22" reads as one phrase. */
const plain = quote => String(quote || '').replace(/\b(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?\b\.?,?\s+/gi, '').replace(/\b(jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\.\s*/gi, '$1 ').replace(/\s+/g, ' ');

/** Every day the sentence names, in the year nearest to `iso`. */
function datesIn(quote, iso) {
  return [...plain(quote).matchAll(DATE)].map((hit) => {
    const m = MONTHS.findIndex(x => new RegExp(`^${x}$`, 'i').test(hit[1])) + 1;
    const at = y => `${y}-${String(m).padStart(2, '0')}-${hit[2].padStart(2, '0')}`;
    const year = Number(iso.slice(0, 4));
    const date = [at(year - 1), at(year), at(year + 1)].sort((a, b) => Math.abs(days(a, iso)) - Math.abs(days(b, iso)))[0];
    return { date, before: plain(quote).slice(0, hit.index), after: plain(quote).slice(hit.index + hit[0].length) };
  });
}

/**
 * Does the sentence plainly give this day as the NEW first preview? It is written to the
 * site on this, so only known wordings pass: "now ... will begin October 22", "postponed ... to
 * October 22". "From October 22 to 25", "its October 20 first preview" and "will not begin
 * October 20" do not, and neither does a sentence that could be about something else.
 */
function quoteGivesNewDate(quote, iso) {
  const text = plain(quote);
  if (!STARTS.test(text) || UNSURE.test(text)) return false;
  const hits = datesIn(quote, iso).filter(h => h.date === iso);
  return hits.length > 0 && hits.every(({ before, after }) => {
    // "postponed to October 22, has now been delayed": the day was given up again.
    if (/\b(?:push|postpon|delay|mov(?:e|ing)|reschedul)\w*/i.test(after)) return false;
    return GIVES_DAY.test(before.split(/[,;:]|\. /).pop().trim());
  });
}

/** A later day in the same sentence that is neither the opening nor the closing: we may have the wrong one. */
function namesLaterDate(show, quote, iso) {
  return datesIn(quote, iso).some(h => h.date > iso && h.date !== show.openingDate && h.date !== show.closingDate);
}

function needsFirstPreviewCheck(show, todayStr) {
  if (!show || show.category !== 'broadway' || !ACTIVE.has(show.status) || !show.previewsStartDate) return false;
  if (show.humanCorrectedPreviewsStartDate || show.humanCorrectedOpeningDate) return false;
  const away = days(show.previewsStartDate, todayStr);
  return away >= -AFTER_DAYS && away <= BEFORE_DAYS;
}

/**
 * @param {object} show
 * @param {{extractions: {sourceUrl, sourceTitle, quote, date, confidence, publishedAt, quoteVerified}[]}|null} discovery - discoverAnnouncedDate(title, 'previews-start')
 * @returns {{apply: boolean, reason: string, date?: string, sources?: string[]}}
 */
function decideFirstPreviewMove(show, discovery, { todayStr }) {
  const no = reason => ({ apply: false, reason });
  if (!needsFirstPreviewCheck(show, todayStr)) return no('not-around-its-first-preview');
  const stored = show.previewsStartDate;
  // Every reading, not discovery.sources: that is only the largest group of dates, and a
  // second postponement starts as the odd one out.
  const dated = ((discovery && discovery.extractions) || []).filter(s => s && s.date && s.confidence === 'high')
    .map(s => ({ ...s, url: s.sourceUrl, title: s.sourceTitle }));
  const stories = dated.filter(s => s.publishedAt && s.quoteVerified === true && isDelayStory(s)
    && quoteGivesNewDate(s.quote, s.date) && !namesLaterDate(show, s.quote, s.date)
    && s.publishedAt <= todayStr && days(todayStr, s.publishedAt) <= STORY_MAX_AGE_DAYS);
  if (stories.length === 0) return no('no-dated-delay-story');
  // The newest story wins: a second postponement replaces the first.
  const newest = stories.map(s => s.publishedAt).sort().pop();
  const dates = [...new Set(stories.filter(s => s.publishedAt === newest).map(s => s.date))];
  if (dates.length > 1) return no('newest-stories-disagree');
  const [date] = dates;
  // Any other reading as new as this one, or of unknown age and later, and we are not sure.
  if (dated.some(s => s.date !== date && (s.publishedAt ? s.publishedAt >= newest : s.date > date))) return no('newer-story-gives-another-date');
  if (date === stored) return no('stored-date-is-current');
  if (date < stored) return no('earlier-than-stored');
  if (days(date, stored) > MAX_SHIFT_DAYS) return no('over-30-days');
  if (date < newest) return no('before-the-story');
  if (show.openingDate && date >= show.openingDate) return no('not-before-opening');
  return { apply: true, reason: 'press-announced-delay', date, sources: stories.filter(s => s.date === date).map(s => s.url) };
}

/**
 * Checks every Broadway show around its first preview and moves the postponed ones
 * on the given records (the caller saves). `discover(show)` is the press search.
 */
async function settleFirstPreviews(shows, { todayStr, dryRun = false, discover, canStart = () => true }) {
  const report = { checked: 0, moved: [], unchanged: [], failed: [], deferred: 0 };
  // A different show first each day, so a slow day does not always leave out the same ones.
  const due = shows.filter(s => needsFirstPreviewCheck(s, todayStr));
  for (const show of takeDaily(due, todayStr, due.length)) {
    if (!canStart()) { report.deferred++; continue; }
    report.checked++;
    try {
      const d = decideFirstPreviewMove(show, await discover(show), { todayStr });
      if (!d.apply) { report.unchanged.push({ id: show.id, stored: show.previewsStartDate, reason: d.reason }); continue; }
      report.moved.push({ id: show.id, from: show.previewsStartDate, to: d.date, sources: d.sources });
      if (!dryRun) {
        show.previewsStartDatePrevious = show.previewsStartDate;
        show.previewsStartDate = d.date;
        show.previewsStartDateSource = `press delay story, ${d.date} (audit ${todayStr}): ${d.sources.join(', ')}`;
      }
    } catch (e) {
      report.failed.push({ id: show.id, reason: String(e.message).slice(0, 160) });
    }
  }
  return report;
}

module.exports = { decideFirstPreviewMove, settleFirstPreviews, needsFirstPreviewCheck, quoteGivesNewDate };
