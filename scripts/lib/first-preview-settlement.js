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

/**
 * Does the sentence give this day as the NEW date? "Now the first preview will begin
 * October 22" does; "Previews were originally scheduled for October 20" does not.
 */
function quoteGivesNewDate(quote, iso) {
  const [, m, d] = iso.split('-').map(Number);
  const text = String(quote || '');
  return [...text.matchAll(new RegExp(`\\b${MONTHS[m - 1]}[a-z]*\\.? ${d}(?!\\d)`, 'gi'))].some((hit) => {
    const clause = text.slice(0, hit.index).split(/[,;]|\. /).pop();
    return /\b(?:now|will|new|until|instead|later|push\w*|mov\w*|postpon\w*|delay\w*|reschedul\w*)\b/i.test(clause)
      && !/\b(?:originally|previously|initially|supposed|had been)\b/i.test(clause);
  });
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
  const dated = ((discovery && discovery.extractions) || []).filter(s => s && s.date && s.confidence === 'high' && s.publishedAt)
    .map(s => ({ ...s, url: s.sourceUrl, title: s.sourceTitle }));
  const stories = dated.filter(s => s.quoteVerified === true && isDelayStory(s) && quoteGivesNewDate(s.quote, s.date)
    && /preview|performance/i.test(s.quote)
    && s.publishedAt <= todayStr && days(todayStr, s.publishedAt) <= STORY_MAX_AGE_DAYS);
  if (stories.length === 0) return no('no-dated-delay-story');
  // The newest story wins: a second postponement replaces the first.
  const newest = stories.map(s => s.publishedAt).sort().pop();
  const dates = [...new Set(stories.filter(s => s.publishedAt === newest).map(s => s.date))];
  if (dates.length > 1) return no('newest-stories-disagree');
  const [date] = dates;
  if (dated.some(s => s.publishedAt > newest && s.date !== date)) return no('newer-story-gives-another-date');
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
      if (!dryRun) show.previewsStartDate = d.date;
    } catch (e) {
      report.failed.push({ id: show.id, reason: String(e.message).slice(0, 160) });
    }
  }
  return report;
}

module.exports = { decideFirstPreviewMove, settleFirstPreviews, needsFirstPreviewCheck, quoteGivesNewDate };
