/**
 * opening-date-triage.js (BRO-7275)
 *
 * Decides whether a press-cluster date that differs from the stored
 * openingDate / previewsStartDate is a real discrepancy or the audit's own
 * artifact. Five "Opening-date audit: show need review" cards in 30 days
 * (billy-crystal-860-2026 twice, other-desert-cities-2026, ...) were all the
 * same artifact: opening-night party/photo coverage is PUBLISHED the day after
 * the show opened ("Toast Billy Crystal at 860's Opening Night", "Photo Op ...
 * Oct 19"), the press-cluster extractor reads that publication date as the
 * opening date, and every case turned out to be stored-date-correct.
 *
 * Rule: for an `opening` field of a status='open' show whose stored date is
 * already in the past, a press date exactly 1 day later is an artifact.
 *
 * The same mistake reaches first previews and later days ("Video: Inside the First
 * Preview of Much Ado", published Monday 11-02, stored Saturday 10-31): a date that is
 * only the articles' own publication day, just after the stored one, is an artifact too,
 * unless a story talks of a delay or announces the day ("previews begin tonight").
 * Everything else (previews-start shifts, not-yet-opened shows, press date EARLIER
 * than stored) still flags.
 */
const DAY = 86400000;

function dayDiff(a, b) {
  return Math.round((Date.parse(a) - Date.parse(b)) / DAY);
}

const COVERAGE_LAG_MAX_DAYS = 4; // opened before a holiday weekend, photos on Tuesday

/** Is the story (headline, address or sentence) about a changed date? */
function isDelayStory({ title, url, quote } = {}) {
  const text = [title, String(url || '').replace(/[-_/]/g, ' '), quote].join(' ');
  return /\b(?:delay(?:s|ed|ing)?|postpon\w*|push(?:es|ed|ing)? back|reschedul\w*)\b/i.test(text);
}

/**
 * Does the sentence itself say the event was on that day ("officially opened November 3",
 * "began November 2")? Then the date is a claim about the show, not the page's own date.
 */
function statesTheDay(quote) {
  // Photo credits print the page's date with its year ("Oct 19, 2026"); a sentence usually does not.
  const month = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?';
  if (!quote || new RegExp(`\\b${month} \\d{1,2}(?!\\d)(?!(?:st|nd|rd|th)?,? \\d{4})`, 'i').test(quote)) return true;
  return /\b(?:tonight|today|will|now|beg[aiu]n(?:s|ning)?|start(?:s|ed|ing)?|open(?:s|ed)|premier\w*|bow(?:s|ed)|launch\w*|kick\w*|pushed|moved|gave|held|took place|played|marked|debuted)\b|\bopening night (?:was|is)\b|\bon (?:\w+day,? )?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d/i.test(quote);
}

/** Every story's "date" is just the day it was published, soon after the stored date. */
function isPublicationDay({ stored, discoveredDate, sources }) {
  const lag = dayDiff(discoveredDate, stored);
  return lag >= 1 && lag <= COVERAGE_LAG_MAX_DAYS && Array.isArray(sources) && sources.length > 0
    && sources.every(s => s.publishedAt && s.publishedAt === s.date && !isDelayStory(s) && !statesTheDay(s.quote));
}

/** @returns {{flag: boolean, reason: string}} */
function triageOpeningFinding({ fieldType, stored, discoveredDate, today, status, sources }) {
  if (!stored || !discoveredDate) return { flag: true, reason: 'no-stored-date-or-no-press-date' };
  if ((fieldType === 'previews-start' || status === 'open') && Date.parse(stored) < Date.parse(today)
    && isPublicationDay({ stored, discoveredDate, sources })) return { flag: false, reason: 'publication-date-of-coverage' };
  if (fieldType !== 'opening') return { flag: true, reason: 'not-opening-field' };
  // Only a show that has actually opened: a show still in previews with a past
  // stored date is the likeliest real delay and must still flag.
  if (status !== 'open') return { flag: true, reason: 'not-open-status' };
  if (Date.parse(stored) >= Date.parse(today)) return { flag: true, reason: 'not-yet-opened' };
  if ((sources || []).some(s => s.quote && statesTheDay(s.quote))) return { flag: true, reason: 'story-states-the-date' };
  if (dayDiff(discoveredDate, stored) === 1) return { flag: false, reason: 'next-day-opening-night-coverage' };
  return { flag: true, reason: 'date-differs' };
}

module.exports = { triageOpeningFinding, isDelayStory };
