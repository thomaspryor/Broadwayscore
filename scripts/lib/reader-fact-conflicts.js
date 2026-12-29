/**
 * What a reader says about a show that our record contradicts (BRO-10282).
 *
 * A reader asked us to add The Interestings and gave its run and that it is a
 * musical. We had it as a play ending five weeks early, matched the title, and
 * answered "already on the site". The title matching is not enough: the facts
 * have to match too, or the message is a correction. Pure.
 *
 * Errs towards reporting a conflict: the cost is one more report for a worker
 * to read, against a reader being told their correct information is wrong.
 */
'use strict';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DATE_RE = new RegExp(`\\b(?:(${MONTH})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?|(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH}))\\b(?:,?\\s+(20\\d{2}))?|\\b(\\d{1,2})/(\\d{1,2})/((?:20)?\\d{2})\\b|\\b(20\\d{2})-(\\d{2})-(\\d{2})\\b`, 'gi');
const RANGE_JOIN_RE = /^\s*(?:-|–|—|to|through|thru|until|till)\s*(?:(?:sun|mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?)(?:day)?,?\s*)?$/i;

const pad = (n) => String(n).padStart(2, '0');
const iso = (y, m, d) => (m >= 1 && m <= 12 && d >= 1 && d <= 31 ? `${y}-${pad(m)}-${pad(d)}` : null);

/** Dates written in the text: { year|null, m, d, at, end }. */
function datesIn(text) {
  const out = [];
  for (const x of String(text || '').matchAll(DATE_RE)) {
    const at = x.index, end = at + x[0].length;
    const monthNo = (w) => MONTHS.indexOf(w.slice(0, 3).toLowerCase()) + 1;
    if (x[1]) out.push({ m: monthNo(x[1]), d: +x[2], year: x[5] ? +x[5] : null, at, end });
    else if (x[4]) out.push({ m: monthNo(x[4]), d: +x[3], year: x[5] ? +x[5] : null, at, end });
    else if (x[6]) out.push({ m: +x[6], d: +x[7], year: +(x[8].length === 2 ? `20${x[8]}` : x[8]), at, end });
    else out.push({ m: +x[10], d: +x[11], year: +x[9], at, end });
  }
  return out.filter((d) => iso(2027, d.m, d.d));
}

const words = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
const GENERIC = new Set(['the', 'a', 'at', 'of', 'in', 'and', 'theatre', 'theater', 'theatres', 'theaters', 'playhouse', 'stage', 'center', 'centre', 'arts', 'hall', 'house', 'repertory', 'rep', 'company']);
const VENUE_RE = /\b(?:at|to)\s+(?:the\s+)?((?:[A-Z][\w'’.]*\s+){1,4}(?:Theatre|Theater|Playhouse|Rep|Repertory|Stage))\b/g;

/**
 * @param {string} message the reader's words
 * @param {object} show our record
 * @param {string[]} titles titles the reader typed, dropped before reading words like "musical"
 * @returns {string[]} plain descriptions, safe to print publicly (facts about the show only)
 */
function factConflicts(message, show, titles = []) {
  if (!show || !message) return [];
  let text = String(message);
  for (const t of [...titles, show.title].filter(Boolean)) text = text.split(new RegExp(String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')).join(' ~ ');
  const out = [];

  const starts = [show.previewsStartDate, show.openingDate].filter(Boolean).map((d) => String(d).slice(0, 10)).sort();
  const first = starts[0] || null;
  const last = show.closingDate ? String(show.closingDate).slice(0, 10) : null;
  const dates = datesIn(text);
  // A date with no year is read as whichever year fits our run; it conflicts only when none does.
  const readings = (d) => {
    const years = d.year ? [d.year] : [...new Set([first, last].filter(Boolean).map((x) => +x.slice(0, 4)))];
    return years.map((y) => iso(y, d.m, d.d)).filter(Boolean);
  };
  const inRun = (x) => (!first || x >= first) && (!last || x <= last);
  if (first || last) {
    for (const d of dates) {
      const r = readings(d);
      if (r.length && !r.some(inRun)) out.push(`reader gives ${r[0]}, our run is ${first || '?'} to ${last || '?'}`);
    }
    for (let i = 0; i + 1 < dates.length; i++) {
      if (!RANGE_JOIN_RE.test(text.slice(dates[i].end, dates[i + 1].at))) continue;
      const a = readings(dates[i]), b = readings(dates[i + 1]);
      if (starts.length && a.some(inRun) && !a.some((x) => starts.includes(x))) out.push(`reader says it starts ${a[0]}, we have ${starts.join(' / ')}`);
      if (last && b.some(inRun) && !b.includes(last)) out.push(`reader says it ends ${b[0]}, we have ${last}`);
    }
  }

  if (show.type === 'play' && /\bmusical\b/i.test(text) && !/\bnot a musical\b/i.test(text)) out.push('reader calls it a musical, we have a play');
  if (show.type === 'musical' && /\b(?:a|new|this|the) play\b/i.test(text) && !/\bmusical\b/i.test(text)) out.push('reader calls it a play, we have a musical');

  const ours = new Set(words(`${show.venue || ''} ${String(show.city || '').replace(/-/g, ' ')} ${show.theatreCompany || ''}`));
  // Same opening letters count, so "Berkley Rep" is Berkeley Rep.
  const isOurs = (w) => ours.has(w) || (w.length >= 5 && [...ours].some((o) => o.length >= 5 && o.slice(0, 4) === w.slice(0, 4)));
  if (show.venue) {
    for (const m of text.matchAll(VENUE_RE)) {
      const named = words(m[1]).filter((w) => !GENERIC.has(w));
      if (named.length && !named.some(isOurs)) out.push(`reader places it at ${m[1]}, we have ${show.venue}`);
    }
  }
  return [...new Set(out)];
}

module.exports = { factConflicts, datesIn };
