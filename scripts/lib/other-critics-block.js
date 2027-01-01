'use strict';
/**
 * other-critics-block: the part of a stored review page that is not the critic's own review.
 *
 * New York Theatre Guide and London Theatre print a strip of lines from other reviews under their own
 * ("..."Ben Brantley for New York Times "..."Adam Feldman for Time Out New York), and The Broadway Blog ends
 * with "Here's what other reviewers have to say". The page is stored whole, so the quote picker took another
 * critic's line for this one (Waitress: Time Out's line shown as New York Theatre Guide's) and the scorer read
 * five other verdicts as part of the review (BRO-10449).
 *
 * Pure (CLAUDE.md §15): no I/O.
 */

const PRESS = String.raw`(?:(?:The |the |THE )?(?:New York (?:Times|Daily News|Post|Sun|Magazine|Observer)|NEW YORK (?:TIMES|DAILY NEWS|POST|SUN)|(?:NY |N\.Y\. )?Daily News|Time ?Out(?: New York| London)?|TIME ?OUT|Associated Press|ASSOCIATED PRESS|Hollywood Reporter|HOLLYWOOD REPORTER|Variety|VARIETY|News[dD]ay|NEWSDAY|USA Today|USA TODAY|Bloomberg(?: News)?|BLOOMBERG(?: NEWS)?|Washington Post|Wall Street Journal|Entertainment Weekly|Village Voice|Vulture|Deadline|The ?Wrap|NY ?1|NBC ?(?:New York|NY)|AM New York|am ?(?:NY|New ?York)|New Jersey Newsroom|(?:Bergen |The )Record|RECORD|Journal News|JOURNAL NEWS|Star-Ledger|STAR-LEDGER|Back ?[sS]tage|BACKSTAGE|Theater ?[mM]ania|Guardian|GUARDIAN|(?:Daily |Sunday )?Telegraph|(?:DAILY )?TELEGRAPH|(?:i|The )?Independent|INDEPENDENT|(?:London )?Evening Standard|EVENING STANDARD|(?:Sunday |Financial )?Times|(?:FINANCIAL |FINANICAL )?TIMES|Observer|Stage|THE STAGE|Whats ?On ?Stage|(?:Daily |Sunday )?Express|(?:Daily )?Mail(?: on Sunday)?|DAILY (?:MAIL|EXPRESS)|Metro|i ?[nN]ews|City AM|Broadway ?News|Broadway ?World|Chicago Tribune))`;
// A closing quote mark, then the line's credit: "Ben Brantley for New York Times", "Michael Billington, The Guardian" and,
// on old pages, "Ben BrantleyNew York Times".
const NAME = String.raw`\p{Lu}[\p{L}\p{M}'’.-]*?(?:\s+(?:de|van|von|la|di|del))?(?:\s+\p{Lu}[\p{L}\p{M}'’.-]*?){1,3}`;
const BYLINE = new RegExp(String.raw`["”'’]\s*[-–—]?\s*${NAME}\s*(?:\s(?:for|of)\s+|,\s*|\s*)${PRESS}(?![\p{L}])`, 'gu');
// Older pages put the credit first, in capitals: JOHN SIMON for BLOOMBERG says, "Pleasantly relaxing."
const CAPS_BYLINE = new RegExp(String.raw`\b[A-Z][A-Z.'’-]+(?:\s+[A-Z][A-Z.'’-]+){1,2}\s+(?:for|of|from)\s+(?:the\s+)?${PRESS}(?![\p{L}])`, 'gu');
const LINKS_LINE = /External links to full reviews/i;
const SAY = String.raw`(?:(?:had|have)\s+to\s+say|have\s+said|are\s+saying|said|says?)\b`;
const HEADING = new RegExp(String.raw`(?:^|\n|[.!?"”…)]\s?)\s*(?:and\s+)?(?:(?:here(?:['’]s| is)\s+)?what\s+(?:the\s+|some\s+)?(?:other\s+(?:reviewers|critics)|popular\s+press)\s+${SAY}\s*(?:[:…"“\n]|\.\.)|(?:here(?:['’]s| is)\s+)?what\s+the\s+(?:critics|press)\s+${SAY}\s*(?:[:…]|\.\.))`, 'iu');
const AFTER_CREDIT = /^[\s,.()–—-]*(?:[★☆✩✭\s]+|(?:\d|one|two|three|four|five)[ -]?stars?|\d ?\/ ?5)?[\s,.()]*(?:["“‘']|Originally published|External links|$)/iu;
const STRIP_OUTLETS = new Set(['nytg', 'london-theatre']);
const MAX_CUTTING = 1200;
const TICKETS_LINE = /tickets are (?:now )?on sale(?: (?:until|now)[^."“]{0,24})?\s*$/i;
const MIN_OWN_SHARE = 0.25; // earlier than this it is a page of cuttings or a critic's opening aside, not a strip under a review

/**
 * Where the quotation closed at `close` opens: the nearest mark that starts a sentence, not a title inside one. -1 when
 * none opens near: the cutting lost its opening mark, and further up is the critic's own text.
 */
function openingMark(text, close) {
  for (let i = close - 1; i >= Math.max(0, close - MAX_CUTTING); i--) {
    if (!'"“‘\''.includes(text[i])) continue;
    const before = text.slice(Math.max(0, i - 40), i);
    if (/\S$/.test(before) && /\s/.test(text[i + 1] || ' ')) continue; // glued to the word before, loose after: a closing mark
    if (!/\S/.test(before) || /\n\s*$/.test(before) || /[.!?"”…)\]:]\s*$/.test(before) || TICKETS_LINE.test(before)) return i;
  }
  return -1;
}

/**
 * @param {string} text stored page
 * @param {string} [outletId] on the two outlets that print the strip on every page, one credited line at the very end is enough
 * @returns {number} index where the strip of other critics' lines starts, or -1
 */
function otherCriticsBlockStart(text, outletId) {
  if (typeof text !== 'string' || text.length < 200) return -1;
  const starts = [];
  const heading = HEADING.exec(text);
  if (heading) starts.push(heading.index + (/^[.!?"”…)]/.test(heading[0]) ? 1 : 0));
  const links = LINKS_LINE.exec(text);
  if (links) starts.push(links.index);
  const all = [...text.matchAll(BYLINE)];
  const end = (m) => m.index + m[0].length;
  // In a strip a credit is followed at once by the next quotation (a star count may sit between), by the links, or by the end.
  // Only the last unbroken run counts: a colleague quoted in the middle of the review is not where the strip starts.
  const followed = all.filter((m) => AFTER_CREDIT.test(text.slice(end(m), end(m) + 60)));
  let first = followed.length - 1;
  while (first > 0 && followed[first].index - end(followed[first - 1]) <= MAX_CUTTING) first--;
  const credits = followed.slice(Math.max(0, first));
  const rest = credits.length ? text.length - end(credits[credits.length - 1]) : 0;
  const single = STRIP_OUTLETS.has(outletId) && rest < 40;
  // A heading says where the strip starts; a quotation the critic made earlier must not pull that forward.
  if (!heading && credits.length && (links || single || (credits.length >= 2 && rest < text.length * 0.6))) {
    for (const c of credits) { const i = openingMark(text, c.index); if (i >= 0) { starts.push(i); break; } } // a cut-off first quotation has no opening mark
  }
  const caps = [...text.matchAll(CAPS_BYLINE)];
  // They follow one another to the end of the page; two colleagues named in the middle of a review do not.
  const gaps = caps.map((m, i) => (i + 1 < caps.length ? caps[i + 1].index : text.length) - m.index);
  if (caps.length >= 2 && gaps.every((g) => g <= MAX_CUTTING)) starts.push(caps[0].index);
  const from = Math.min(...starts.filter((i) => i >= text.length * MIN_OWN_SHARE));
  return Number.isFinite(from) ? from : -1;
}

/** The page without the strip. */
function stripOtherCriticsBlock(text, outletId) {
  const at = otherCriticsBlockStart(text, outletId);
  return at < 0 ? text : text.slice(0, at).trim();
}

/** Lower-case words with single spaces. Most texts are plain ASCII once the typographic marks are gone, and take the short way. */
function words(s) {
  let t = String(s || '').replace(/&[a-zA-Z#0-9]+;/g, ' ').replace(/['’‘`]/g, '').replace(/[“”–—…•\u00a0]/g, ' ');
  if (!/[^\x00-\x7f]/.test(t)) return t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); // eslint-disable-line no-control-regex
  t = t.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  return t.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Is the quote another critic's line from the strip, and not also in the critic's own part? */
function quoteIsFromOtherCritics(quote, text, outletId) {
  const at = otherCriticsBlockStart(text, outletId);
  if (at < 0) return false;
  const q = words(quote).slice(0, 70).trim();
  return q.length >= 12 && ` ${words(text.slice(at))} `.includes(` ${q}`) && !` ${words(text.slice(0, at))} `.includes(` ${q}`);
}

module.exports = { otherCriticsBlockStart, stripOtherCriticsBlock, quoteIsFromOtherCritics, words };
