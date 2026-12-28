'use strict';
const { preserveTrimBreadcrumb } = require('./trim-breadcrumb');
/**
 * Raw HTML left in stored review text (BRO-10109): signup boilerplate links,
 * paragraph/inline tags, WordPress block comments, ad iframes and the comment
 * form's "You can use these tags: <a href=""> ..." line.
 *
 * Only known tag names with well-formed attributes are cut, and the words inside
 * a tag stay, so prose holding '<' or '>' is left alone. Script, style, iframe and
 * noscript elements go with their contents, which are never review text.
 * <img> is handled by leaked-img-markup.js (BRO-9418), which runs first here.
 *
 * Pure, no I/O. preCleanForStorage() applies it to a fetched page and
 * sanitizeReviewRecord() to every saved review file.
 * scripts/strip-leaked-img-markup.js --html cleans the backlog.
 */

const crypto = require('crypto');
const { stripLeakedImgRecord, stripLeakedImgMarkup } = require('./leaked-img-markup');
const { decodeStoredEntities, stripScriptCrumbs } = require('./stored-entity-decode');

const BLOCK = 'p|div|ul|ol|li|h[1-6]|figure|figcaption|blockquote|table|tbody|thead|tr|td|th|section|article|header|footer|aside|nav|main';
const INLINE = 'a|abbr|acronym|b|cite|code|del|em|font|i|q|s|span|strike|strong|sub|sup|time|u';
const DROP = 'script|style|iframe|noscript|svg';
// Attributes need a value (or be a known boolean), so prose like "<b and c>" is not a tag.
const ATTRS = `(?:\\s+(?:[a-zA-Z_:][\\w:.-]*\\s*=\\s*(?:"[^"]{0,2000}"|'[^']{0,2000}'|[“”″][^“”″<>]{0,2000}[“”″]|[^\\s"'<>“”″]+)|(?:allowfullscreen|async|defer|hidden|open|download)\\b))*\\s*/?`;
const tag = (names) => `</?(?:${names})(?![\\w-])${ATTRS}>`;

// A page cut off mid-tag ('<p class="social-title"' at the very end).
const CUT_TAIL = `<(?:${BLOCK}|${INLINE}|iframe|br)\\s+[a-zA-Z_:][\\w:.-]*=["'][^<>]{0,300}$`;
const CUT_TAIL_RE = new RegExp(CUT_TAIL, 'i');
const DETECT_RE = new RegExp(`${tag(`${BLOCK}|${INLINE}|iframe|br`)}|<(${DROP})(?![\\w-])${ATTRS}>[\\s\\S]{0,20000}?</\\1\\s*>|</(?:${DROP})\\s*>|<!--[\\s\\S]{0,5000}?-->|${CUT_TAIL}`, 'i');
const COMMENT_FORM_RE = new RegExp(
  `(?:XHTML:\\s*)?You (?:can|may) use (?:these|the following) (?:HTML )?tags(?: and attributes)?:(?:\\s*${tag('[a-z]+')})+`, 'gi');
const COMMENT_RE = /<!--[\s\S]{0,5000}?-->/g;
const DROP_RE = new RegExp(`<(${DROP})(?![\\w-])${ATTRS}>(?:(?!<\\1\\b)[\\s\\S]){0,20000}?</\\1\\s*>`, 'gi');
const BR_RE = new RegExp(tag('br'), 'gi');
const BLOCK_RE = new RegExp(tag(BLOCK), 'gi');
// An unclosed <script>/<style> keeps its tag, so its code stays findable; iframes hold no text.
const INLINE_RE = new RegExp(`${tag(`${INLINE}|iframe`)}|</(?:${DROP})\\s*>`, 'gi');

const hasLeakedHtmlTags = (text) => typeof text === 'string' && DETECT_RE.test(text);

/** The text with raw HTML cut, or the same string when there is none. */
function stripLeakedHtmlTags(text) {
  if (!hasLeakedHtmlTags(text)) return text;
  let out = text;
  // Repeat: a tag quoted inside another tag's attribute leaves an outer tag to cut.
  for (let i = 0; i < 5; i++) {
    const next = out
      .replace(COMMENT_FORM_RE, '')
      .replace(COMMENT_RE, '')
      .replace(DROP_RE, '')
      .replace(BR_RE, '\n')
      .replace(BLOCK_RE, '\n\n')
      .replace(INLINE_RE, '')
      .replace(CUT_TAIL_RE, '');
    if (next === out) break;
    out = next;
  }
  if (out === text) return text;
  return out.replace(/\r\n?/g, '\n').replace(/(?<![ \t])[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Entities decoded first (they can spell a tag), then tags and script crumbs cut. */
function cleanStoredText(text) {
  if (typeof text !== 'string' || !text) return text;
  const decoded = decodeStoredEntities(text);
  const noImg = decoded === text ? text : stripLeakedImgMarkup(decoded);
  return stripScriptCrumbs(stripLeakedHtmlTags(noImg));
}

const TRIM_REASON = 'leaked HTML and coded characters cleaned (BRO-10109/10127)';

/**
 * A review record with <img> markup and other raw HTML cut from fullText, or the
 * same object when nothing changes or the record is locked. Same contract as
 * stripLeakedImgRecord: word counts follow, fullTextTrimmed names the exact prior
 * text, no rescore is queued.
 */
function stripLeakedMarkupRecord(d, at = new Date().toISOString()) {
  const img = stripLeakedImgRecord(d, at);
  if (!img || typeof img.fullText !== 'string' || img._locked === true) return img;
  const text = cleanStoredText(img.fullText);
  if (text === img.fullText || !text.trim()) return img;
  const out = { ...img, fullText: text };
  const words = text.split(/\s+/).filter(Boolean).length;
  for (const f of ['textWordCount', 'wordCount']) if (typeof out[f] === 'number') out[f] = words;
  out.fullTextTrimmed = preserveTrimBreadcrumb(d.fullTextTrimmed, {
    reason: TRIM_REASON,
    fromLength: d.fullText.length,
    toLength: text.length,
    priorFullTextHash: crypto.createHash('sha256').update(d.fullText).digest('hex'),
    at,
  });
  // Keep one level of history, as page-furniture-record.js does.
  if (d.fullTextTrimmed && typeof d.fullTextTrimmed === 'object') {
    const { previous, ...prev } = d.fullTextTrimmed; // eslint-disable-line no-unused-vars
    out.fullTextTrimmed.previous = prev;
  }
  return out;
}

module.exports = { cleanStoredText, stripLeakedHtmlTags, hasLeakedHtmlTags, stripLeakedMarkupRecord, TRIM_REASON };
