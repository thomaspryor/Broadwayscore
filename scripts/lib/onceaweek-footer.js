'use strict';
// BRO-9933: onceaweektheatre review bodies stored before 87b68090a end with the
// booking line, website, photo credit and WordPress tag list:
//   "...success. Until 9 July 2022 www.oldvictheatre.com Photo by X <tags>"
// New fetches strip this (article-extractor); this trims the stored rows.
const MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December';
const FOOTER_RE = new RegExp(`([.!?]["'”’)]?)\\s+(?:Booking )?[Uu]ntil (?:\\d{1,2} )?(?:${MONTHS}) \\d{4}\\s[\\s\\S]{0,500}$`);

/** Text without the footer, or null when there is no footer to cut. */
function stripOnceAWeekFooter(text) {
  if (typeof text !== 'string') return null;
  const m = FOOTER_RE.exec(text);
  // A photo credit or website must be in the cut tail: "Until <date>" alone can be review prose.
  if (!m || !/\bPhotos?(?: by| credit|:)|\bwww\./i.test(m[0])) return null;
  return text.slice(0, m.index + m[1].length);
}

module.exports = { stripOnceAWeekFooter };
