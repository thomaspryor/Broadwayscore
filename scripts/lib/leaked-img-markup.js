'use strict';
const { preserveTrimBreadcrumb } = require('./trim-breadcrumb');
/**
 * Leaked <img> markup in stored review text (BRO-9418).
 *
 * Two shapes reach fullText:
 *   1. a whole tag: a browser collector reads p.textContent, and a lazy-load <noscript> inside
 *      the paragraph holds its <img ...> as plain text;
 *   2. the tail of a tag (`..." height="600" srcset="..." >`): an older stripper stopped at a
 *      '>' inside a quoted attribute, so the opening was cut and the rest was kept.
 *
 * Attribute values carry unescaped quotes (alt="The cast of "Cats"", data-image-meta="{"a":"0"}"),
 * so a quote closes a value only when what follows is another attribute or the end of the tag.
 * Anything that does not parse as a tag is left alone: prose is never cut on a guess.
 * Readable caption text in front of a cut tail stays.
 *
 * Pure, no I/O. preCleanForStorage() applies it to a fetched page and sanitizeReviewRecord() to
 * every saved review file, so no fetch path can store it again. scripts/strip-leaked-img-markup.js
 * cleans the backlog. Tests: leaked-img-markup.test.mjs (synthetic fixtures only).
 */

const crypto = require('crypto');
const { stripLeadingHtmlArtifacts } = require('./text-cleaning');

const LEAK_RE = /srcset=|data-attachment-id|<img\b/i;
const hasLeakedImgMarkup = (text) => typeof text === 'string' && LEAK_RE.test(text);

const MAX_VALUE = 6000; // a long srcset is ~2-3k characters
const MAX_TAG = 20000; // stop scanning a tag that never closes
const ATTR_START = /\s*([a-zA-Z_][\w:.-]*)=(["'])/y;
const BARE_ATTR = /\s+(?:[a-zA-Z_][\w:.-]*=[^\s"'<>]+|[a-z][\w-]*)(?=\s*\/?>|\s+[\w:.-]+=["'])/y;
const TAG_END = /\s*\/?>/y;
// What may follow the quote that really closes a value.
const AFTER_CLOSE = /^(?:\s*\/?>|\s*[a-zA-Z_][\w:.-]*=["']|\s+[a-z][\w-]*(?:=[^\s"'<>]+)?(?:\s*\/?>|\s+[\w:.-]+=["'])|\s+\/(?=\s))/;
const LOST_CLOSE = /^\s+\/\s/; // ' / ': a tag end only after a value with no inner quote

function matchAt(re, text, at) {
  re.lastIndex = at;
  return re.exec(text);
}

const URL_ATTR = /^(?:src|srcset|href|data-(?:src|srcset|lazy-src|lazy-srcset|permalink|(?:orig|large|medium)-file))$/;
/** A quote that was never closed runs into the review: a paragraph break, or words where a url belongs. */
function valueHoldsProse(name, value) {
  if (/\n\s*\n/.test(value) || /<img\b/i.test(value)) return true;
  if (URL_ATTR.test(name)) return /(?:^|\s)[A-Za-z’']{2,}[,.]?\s+[A-Za-z’']+(?=[\s,.!?]|$)/.test(value);
  if (/^(?:alt|title|class)$/.test(name) && /<[a-z/]/i.test(value)) return true;
  // A value with inner quotes is ambiguous (a caption naming a "Show", or a quote never closed): keep it caption-sized.
  if (name !== 'data-image-meta' && /["']\S/.test(value.replace(/[\w’]'[\w]/g, '')) && value.length > 300) return true;
  return value.length > 2000;
}

/** End index of the quoted value opened just before `at`, or -1. */
function valueEnd(text, at, quote, name) {
  const limit = Math.min(text.length, at + MAX_VALUE);
  for (let i = text.indexOf(quote, at); i !== -1 && i < limit; i = text.indexOf(quote, i + 1)) {
    // Text cut off mid-tag: the last value may end the text only when it is one token (width="150").
    const atEnd = !text.slice(i + 1, i + 200).trim() && !/\s/.test(text.slice(at, i));
    const after = text.slice(i + 1, i + 200);
    if (LOST_CLOSE.test(after) && text.slice(at, i).includes(quote)) return -1;
    if (atEnd || AFTER_CLOSE.test(after)) {
      return valueHoldsProse(name, text.slice(at, i)) ? -1 : i + 1;
    }
  }
  return -1;
}

/** Consume attributes from `at`. Returns { end, names, closed } or null when none parse. */
function readAttributes(text, at) {
  const names = [];
  let end = at;
  while (end - at < MAX_TAG) {
    const m = matchAt(ATTR_START, text, end);
    if (m) {
      const stop = valueEnd(text, end + m[0].length, m[2], m[1].toLowerCase());
      if (stop === -1) break;
      names.push(m[1].toLowerCase());
      end = stop;
      continue;
    }
    const bare = names.length ? matchAt(BARE_ATTR, text, end) : null;
    if (!bare) break;
    end += bare[0].length;
  }
  if (!names.length) return null;
  const close = matchAt(TAG_END, text, end);
  if (close) return { end: end + close[0].length, names, closed: true };
  const slash = matchAt(/\s+\/(?=\s)/y, text, end); // "... class="x" / Prose": the '>' itself was lost
  if (slash) return { end: end + slash[0].length, names, closed: true };
  return { end, names, closed: !text.slice(end, end + 200).trim() };
}

const IMG_ONLY = /^(?:srcset|data-attachment-id|data-(?:orig|large|medium)-file|data-image-[\w-]+)$/;
const TAIL_START = /["']\s*(?=[a-zA-Z_][\w:.-]*=["'])/g;

/** [start, end) ranges of leaked markup. */
function findRanges(text) {
  const ranges = [];
  for (const m of text.matchAll(/<img\b/gi)) {
    if (ranges.length && m.index < ranges[ranges.length - 1][1]) continue;
    const at = m.index + m[0].length;
    const tag = readAttributes(text, at);
    if (tag && tag.closed) { ranges.push([m.index, tag.end]); continue; }
    // A bare "<img>" is leaked only when glued to the next sentence; "an <img> tag" in prose stays.
    const empty = matchAt(/\s*\/?>(?=[A-Z])/y, text, at);
    if (empty) ranges.push([m.index, at + empty[0].length]);
  }
  const whole = ranges.slice();
  let k = 0;
  const inWhole = (i) => {
    while (k < whole.length && whole[k][1] <= i) k++;
    return k < whole.length && i >= whole[k][0];
  };
  let last = 0;
  for (const m of text.matchAll(TAIL_START)) {
    if (m.index < last || inWhole(m.index)) continue;
    const tail = readAttributes(text, m.index + m[0].length);
    if (!tail) continue;
    last = tail.end; // never re-read the same run of attributes
    if (tail.closed && tail.names.some((n) => IMG_ONLY.test(n))) ranges.push([m.index, tail.end]);
  }
  return ranges.sort((a, b) => a[0] - b[0]);
}

/** The text with leaked <img> markup cut, or the same string when there is none. */
function stripLeakedImgMarkup(text) {
  // Repeat: cutting a tag nested in a broken one can complete the outer tag, and a second save must find nothing.
  let out = text;
  for (let i = 0; i < 5; i++) {
    const next = cutOnce(out);
    if (next === out) break;
    out = next;
  }
  return out;
}

function cutOnce(text) {
  if (!hasLeakedImgMarkup(text)) return text;
  const ranges = findRanges(text);
  if (!ranges.length) return text;
  let out = '';
  let gap = '';
  let at = 0;
  const add = (piece) => {
    const body = piece.trim();
    if (!body) { gap += piece; return; }
    gap += piece.slice(0, piece.indexOf(body));
    const glue = /\n\s*\n/.test(gap) ? '\n\n' : gap.includes('\n') ? '\n' : gap || !/^[,.;:!?)’”]/.test(body) ? ' ' : '';
    out += (out ? glue : '') + body;
    gap = piece.slice(piece.indexOf(body) + body.length);
  };
  for (const [s, e] of ranges) { add(text.slice(at, s)); at = e; }
  add(text.slice(at));
  return out;
}

const TRIM_REASON = 'leaked <img> markup removed (BRO-9418)';

/**
 * A review record with the markup cut from fullText, or the same object when nothing changes or
 * the record is locked. Word counts follow the text. fullTextTrimmed names the exact text it
 * replaced, so a push restore (review-write-guard _deliberateTextTrim) does not put it back.
 * No rescore is queued: no word of the review changes, only image markup leaves.
 */
function stripLeakedImgRecord(d, at = new Date().toISOString()) {
  if (!d || typeof d.fullText !== 'string' || d._locked === true) return d;
  let text = stripLeakedImgMarkup(d.fullText);
  if (text === d.fullText) return d;
  text = stripLeadingHtmlArtifacts(text); // a leading <br> the cut exposed
  if (!text.trim()) return d; // markup only: nothing to keep, leave it for the empty-body rules
  const out = { ...d, fullText: text };
  const words = text.split(/\s+/).filter(Boolean).length;
  for (const f of ['textWordCount', 'wordCount']) if (typeof out[f] === 'number') out[f] = words;
  out.fullTextTrimmed = preserveTrimBreadcrumb(d.fullTextTrimmed, {
    reason: TRIM_REASON,
    fromLength: d.fullText.length,
    toLength: text.length,
    priorFullTextHash: crypto.createHash('sha256').update(d.fullText).digest('hex'),
    at,
  });
  return out;
}

module.exports = { stripLeakedImgMarkup, hasLeakedImgMarkup, findRanges, stripLeakedImgRecord, TRIM_REASON };
