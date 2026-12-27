'use strict';
// BRO-9933: onceaweektheatre review bodies stored before 87b68090a can end with
// a booking line, the venue website, a photo credit and the WordPress tag list.
// This trims stored rows only. Pure, no I/O. Test: onceaweek-footer.test.mjs.
const MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December';
const SITE = '(?:https?://)?(?:www\\.)?[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(?:com|org|net|co\\.uk|org\\.uk|london)(?:/\\S*)?';
const PHOTO = 'Photos?(?: by| credit|:)';
const BOOKING = `(?:Booking )?[Uu]ntil (?:\\d{1,2} )?(?:${MONTHS}) \\d{4}`;
// The website or photo credit must FOLLOW the booking line directly, so a dated
// sentence in the review ("Until 5 June 2021 the theatre was dark.") never matches.
const FOOTERS = [
  `${BOOKING}\\s+(?:${SITE}|${PHOTO})[\\s\\S]{0,500}`,
  `www\\.\\S+\\s+${PHOTO} [^\\n]{0,300}`,
  `${PHOTO} [^.!?\\n]{0,80}`,
].map(body => new RegExp(`([.!?]["'”’)]?)\\s+${body}$`));

const TRIM_REASON = 'booking line, photo credit and tags removed (BRO-9933)';

/** Text without the footer, or null when there is no footer to cut. */
function stripOnceAWeekFooter(text) {
  if (typeof text !== 'string') return null;
  for (const re of FOOTERS) {
    const m = re.exec(text);
    if (m) return text.slice(0, m.index + m[1].length);
  }
  return null;
}

/** The record with its footer cut (tier not re-graded), or null. Locked rows are left alone. */
function stripRecord(d, at) {
  if (!d || d._locked === true) return null;
  const text = stripOnceAWeekFooter(d.fullText);
  if (text === null) return null;
  const out = { ...d, fullText: text };
  const words = text.split(/\s+/).filter(Boolean).length;
  for (const f of ['textWordCount', 'wordCount']) if (typeof out[f] === 'number') out[f] = words;
  const norm = (s) => String(s).replace(/\s+/g, ' ').trim().toLowerCase();
  if (out.llmPullQuote && !norm(text).includes(norm(out.llmPullQuote))) out.llmPullQuote = null;
  // Push restore must not read the old (longer) copy as richer text.
  out.fullTextTrimmed = { reason: TRIM_REASON, fromLength: d.fullText.length, toLength: text.length, at };
  return out;
}

module.exports = { stripOnceAWeekFooter, stripRecord, TRIM_REASON };
