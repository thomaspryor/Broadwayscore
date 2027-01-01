'use strict';
/**
 * Inline script / style residue in fetched review text (BRO-9639).
 *
 * Some pages hand the extractor a body that still carries page JavaScript or CSS
 * as plain text (a newsletter form script, ad-tag snippets, a minified bundle, a
 * "related stories" widget). Metro Weekly saved a 15k-character script paragraph
 * plus the lead of an unrelated review behind a normal review; the teaser made the
 * file look like a two-show roundup and a wrong production, and the other review
 * was scored on text that was one-third code.
 *
 * Pure, no I/O. Two entry points:
 *   - countScriptMarkers(text)  how many strong code markers the text carries
 *   - stripScriptResidue(text)  the text with code regions cut (and the Metro
 *                               Weekly related-article tail, which is keyed on that
 *                               outlet's footer line), or the same string when clean
 * stripTrailingJunk() (text-cleaning.js) calls stripScriptResidue first, so every
 * fetch path inherits it; content-quality.js uses countScriptMarkers to flag stored
 * texts. Tests: scripts/lib/script-residue.test.mjs (synthetic fixtures only).
 */

// Strong markers: syntax that does not occur in review prose.
const STRONG = new RegExp([
  String.raw`\b(?:var|let|const)\s+[\w$]+\s*=`,
  String.raw`\bfunction\s*[\w$]*\s*\(`,
  String.raw`=>\s*[{(]`,
  String.raw`\b(?:window|document|navigator|console|Math|JSON|Object|Array)\.[\w$]+`,
  String.raw`\.(?:replace|push|addEventListener|querySelector(?:All)?|getElementById|getElementsBy\w+|getAttribute|setAttribute|appendChild|forEach|indexOf|textContent|innerHTML|innerText|classList|createElement)\b\s*[(=.]`,
  String.raw`\btextContent\s*=`,
  String.raw`\bif\s*\(\s*[!\w$.]+\s*(?:===?|!==?|&&|\|\||\))`,
  String.raw`\$\(\s*['"\w.#]|\$\.\w+\(`,
  String.raw`[\w#.-]{1,80}\s{0,20}\{\s{0,20}[\w-]{1,60}\s{0,20}:\s*[^;{}]{1,60};[^{}]{0,200}\}`,
  String.raw`@media\b[^{]{0,80}\{`,
  String.raw`</?script\b|<style\b`,
  String.raw`/\*!?\s*[A-Za-z][^*]{0,80}\*/`,
].join('|'), 'g');

const SYNTAX_CHAR = /[{}();=[\]<>$\\]/g;
const CAMEL = /\b[a-z]{2,}[A-Z][A-Za-z0-9]*\b/g;
const JSON_PUNCT = /\\?"\s*:\s*\\?"|\\"|","|\\n/g;
const WIN = 40;
const STEP = 20;

function countScriptMarkers(text) {
  if (typeof text !== 'string' || !text) return 0;
  const m = text.match(STRONG);
  return m ? m.length : 0;
}

/** Code-ness of a 40-char window. Prose scores 0-1.5; code scores 3+. */
function windowScore(win) {
  const strong = win.match(STRONG);
  const syn = win.match(SYNTAX_CHAR);
  const camel = win.match(CAMEL);
  const json = win.match(JSON_PUNCT);
  return (strong ? strong.length * 3 : 0) + (syn ? syn.length * 0.5 : 0)
    + (camel ? camel.length * 1.5 : 0) + (json ? json.length : 0);
}
const windowIsCode = (win) => windowScore(win) >= 3;

/** [start, end) ranges of code in `text`. */
function findCodeRanges(text) {
  const n = text.length;
  if (n < WIN) return [];
  const scores = [];
  for (let s = 0; s < n; s += STEP) scores.push(windowScore(text.slice(s, s + WIN)));
  const flags = scores.map((x) => x >= 3);
  // Hysteresis: windows next to code that still look code-ish (score >= 1.5) belong to it.
  for (let pass = 0; pass < 6; pass++) {
    for (let i = 0; i < flags.length; i++) {
      if (!flags[i] && scores[i] >= 1.5 && ((i > 0 && flags[i - 1]) || (i + 1 < flags.length && flags[i + 1]))) flags[i] = true;
    }
  }
  // Bridge a single prose-looking window between two code windows (string literals, long names).
  for (let pass = 0; pass < 3; pass++) {
    for (let i = 1; i < flags.length - 1; i++) if (!flags[i] && flags[i - 1] && flags[i + 1]) flags[i] = true;
  }
  const ranges = [];
  let i = 0;
  while (i < flags.length) {
    if (!flags[i]) { i++; continue; }
    let j = i;
    while (j + 1 < flags.length && flags[j + 1]) j++;
    let start = i * STEP;
    let end = Math.min(n, j * STEP + WIN);
    // Tighten the left edge: first syntax char or marker inside the first window, then back to token start.
    const first = text.slice(start, start + WIN);
    const k = first.search(/[{}();=[\]<>$\\]|\b(?:var|let|const|function|window|document)\b/);
    if (k > 0) start += k;
    while (start > 0 && !/\s/.test(text[start - 1])) start--;
    // Tighten the right edge: last syntax char in the last window, then forward to token end.
    const lastWin = text.slice(Math.max(start, end - WIN), end);
    const m = lastWin.match(/[\s\S]*[{}();=[\]<>$\\]/);
    if (m) end = Math.max(start, end - WIN) + m[0].length;
    while (end < n && !/\s/.test(text[end])) end++;
    ranges.push([start, end]);
    i = j + 1;
  }
  // Merge ranges separated by nothing but whitespace/punctuation.
  const merged = [];
  for (const r of ranges) {
    const prev = merged[merged.length - 1];
    if (prev && !/[A-Za-z]{3,}/.test(text.slice(prev[1], r[0]))) prev[1] = r[1];
    else merged.push(r);
  }
  // One call split over two windows: join ranges only a short non-prose gap apart, then demand evidence.
  const near = [];
  for (const r of merged) {
    const prev = near[near.length - 1];
    const gap = prev ? text.slice(prev[1], r[0]) : '';
    if (prev && gap.length <= 120 && !/[a-z]{3,}[.!?]["'”’)]?\s+[A-Z]/.test(gap) && !PROSE_RUN.test(gap)) prev[1] = r[1];
    else near.push([r[0], r[1]]);
  }
  // A code range needs real evidence: 2+ strong markers and some length.
  const real = near.filter(([s, e]) => e - s >= 80 && countScriptMarkers(text.slice(s, e)) >= 2);
  return carveProse(text, fillCodeLines(text, real));
}

// Five plain words in a row: a sentence, never the argument list of an ad call.
const PROSE_RUN = /(?:\b[A-Za-z’']{2,}\s+){4}[A-Za-z’']{2,}/;
const CSS_BARE_SELECTOR = /^(?:html|body|a|p|div|span|img|ul|ol|li|h[1-6]|table|td|th|tr|blockquote|em|strong|b|i|u|font|center|figure|figcaption|button|input|svg|path|label|form|nav|header|footer|section|article|aside|main)$|[-_\d]/i;
// A bare sentence (no quote or code character around it) inside a code range is review prose that the windows swallowed.
const BARE_SENTENCE = /(?<=^|[\s.;)}])[A-Z][A-Za-z’',:;\- ]{35,}?[.!?](?=\s|$)/g;
function carveProse(text, ranges) {
  const out = [];
  for (const [s, e] of ranges) {
    let at = s;
    const seg = text.slice(s, e);
    BARE_SENTENCE.lastIndex = 0;
    let m;
    while ((m = BARE_SENTENCE.exec(seg))) {
      if (!PROSE_RUN.test(m[0])) continue;
      const a = s + m.index;
      const before = text[a - 1];
      if (before === '"' || before === "'" || before === '`') continue;
      if (a > at) out.push([at, a]);
      at = a + m[0].length;
    }
    if (at < e) out.push([at, e]);
  }
  return out;
}

const CSS_VALUEISH = /(?:^|[;\s])[a-z]+-[a-z-]+\s*:|:\s*(?:-?\d*\.?\d+(?:px|em|rem|%|pt|vh|vw)|#[0-9a-f]{3,8}|var\(|rgba?\(|none|auto|inherit)/i;
// Do not consume the previous declaration's delimiter; minified rules have no spaces.
const CSS_DECL_G = /(?:^|(?<=[;\s]))(?:--[\w-]+|-?[a-z][a-z-]{2,34})\s*:\s*[^;{}]+(?:;|$)/g;
/**
 * Brace-balanced CSS rules ("<selector>{prop:value;...}") left in the text by a page's inline style block.
 * Needs a selector token and at least two declarations (one when the selector starts with . # @ [ :).
 */
function findCssRanges(text) {
  const out = [];
  const re = /\{([^{}]{1,3000})\}/g;
  let m;
  while ((m = re.exec(text))) {
    const inner = m[1];
    if (/^\s*["'[]/.test(inner)) continue; // JSON object or array literal
    const decls = (inner.match(CSS_DECL_G) || []).length;
    if (!decls) continue;
    // Selector: the token before "{", extended back over further selector tokens (".a .b > c, .d").
    const SEL_START = /^(?:[.#@:[>+~]|\*(?!\/))/;
    const TAGS = /^(?:html|body|a|p|div|span|img|ul|li|h[1-6]|figure|figcaption|button|input|svg|path)$/i;
    let start = m.index;
    let hops = 0;
    for (;;) {
      let t = start;
      while (t > 0 && /\s/.test(text[t - 1])) t--;
      let bg = t;
      while (bg > 0 && !/[\s{}]/.test(text[bg - 1])) bg--;
      // A caption's last word glued to an emotion class ("Attractions.css-1akm6h5-Paragraph{...}"): the selector starts at the dot.
      const glued = /[\/@]/.test(text.slice(bg, t)) ? -1 : text.slice(bg, t).search(/[A-Za-z’'.,)]\.css-[\w-]+$/);
      if (glued >= 0) bg += glued + 1;
      const tok = text.slice(bg, t);
      if (!tok || hops >= 8 || m.index - bg > 240) break;
      const bare = tok.replace(/,$/, '');
      const prevTok = (() => { let q = bg; while (q > 0 && /\s/.test(text[q - 1])) q--; let r = q; while (r > 0 && !/[\s{}]/.test(text[r - 1])) r--; return text.slice(r, q); })();
      const atRuleName = /^[\w-]+$/.test(bare) && /^@(?:page|font-face|keyframes)$/.test(prevTok);
      const attribute = /^[a-z]+\[[\w-]+(?:[~|^$*]?=)[^\]\s]+\](?::[\w-]+)?$/i.test(bare);
      const specificSelector = /^(?:p\.p1|table#partner_feeds|video\.cnx-ad-slot|[vow]\\:\*)$/i.test(bare) || /^span\.[\w-]+$/i.test(bare) && /\bmso-[\w-]+\s*:/.test(inner);
      const cssTag = /^(?:blockquote(?::(?:before|after))?|iframe(?::[^\s]+)?|video|ol|ul)$/i.test(bare);
      const classList = /^[a-z][\w-]*,[.#][\w-]+$/i.test(bare);
      const descendant = TAGS.test(bare) && /^(?:[>+~])$|(?:^|,)[.#][\w-]+$/.test(prevTok);
      const ok = atRuleName || attribute || specificSelector || cssTag && /^(?:[.#]|[a-z][\w-]*[.#])/.test(prevTok) || classList || descendant || SEL_START.test(bare) || (decls >= 3 || bare.startsWith('style[')) && /^(?:[a-z]+\.(?:Mso|css-)[\w-]*|style\[data-emotion\])$/i.test(bare) || (hops === 0 && decls >= 2 && /^[\w-]+$/.test(bare) && CSS_BARE_SELECTOR.test(bare) && CSS_VALUEISH.test(inner)) || (hops > 0 && TAGS.test(bare));
      if (!ok) break;
      start = bg;
      hops++;
    }
    const strong = start < m.index;
    if (!(decls >= 2 || (strong && /^(?:[.#@[:*]|style\[data-emotion\]|p\.p1|table#partner_feeds|video\.cnx-ad-slot|a\[href\^=|[vow]\\:\*)/.test(text.slice(start, m.index).trim())))) continue;
    if (!strong) continue;
    let end = m.index + m[0].length;
    // The CSS comment banners and HTML comment wrapper Word puts around its style block go with the rules.
    for (;;) {
      const before = text.slice(0, start).replace(/\s+$/, '');
      const c = /(?:\/\*[^*]{0,80}\*\/|<!--)$/.exec(before);
      if (!c) break;
      start = before.length - c[0].length;
    }
    const after = /^\s*(?:\/\*[^*]{0,80}\*\/\s*)*(?:-->)?/.exec(text.slice(end));
    if (after && after[0].trim()) end += after[0].length;
    out.push([start, end]);
  }
  return out;
}

/** A charset-led stylesheet may retain nested wrappers after its leaf rules were stripped. */
function findCharsetRanges(text) {
  const ranges = [];
  for (const m of text.matchAll(/@charset\s+["'][\w-]+["']\s*;/g)) {
    let at = m.index + m[0].length;
    let rules = 0;
    // Consume only stylesheet syntax, stopping before the first prose token, even
    // when a damaged @media block is missing its closing brace (BRO-9653).
    for (;;) {
      const rest = text.slice(at);
      const wrapper = /^(?:\s+|\/\*[^]*?\*\/|[}\\]|@(?:media|(?:-webkit-)?keyframes)\b[^{};]*\{)/.exec(rest);
      if (wrapper) { at += wrapper[0].length; continue; }
      const rule = /^((?:[.#][\w-]+|[a-z][\w-]*\.[\w-]+|\d+(?:\.\d+)?%)[^{};]{0,240})\{([^{}]*)\}/.exec(rest);
      if (!rule || !(rule[2].match(CSS_DECL_G) || []).length || rule[2].replace(CSS_DECL_G, '').trim()) break;
      const selectors = rule[1].trim().split(/[\s,]+/);
      if (!selectors.every(s => /^[>+~]$|^\d+(?:\.\d+)?%$/.test(s)
        || /^(?:[.#][\w-]+|[a-z][\w-]*[.#][\w-]+)(?:::[\w-]+|:[\w-]+)?$/i.test(s)
        || /^(?:span|i|div|p|a|img)(?:::[\w-]+|:[\w-]+)?$/i.test(s))) break;
      at += rule[0].length;
      rules++;
    }
    if (rules) ranges.push([m.index, at]);
  }
  return ranges;
}

/** Blogger leaves selectors with their declarations missing, as well as its comment RPC call. */
function findBloggerRanges(text) {
  const call = /\bBLOG_CMT_createIframe\(\s*(['"])https:\/\/(?:www|draft)\.blogger\.com\/rpc_relay\.html\1\s*\)\s*;?/g;
  const ranges = [...text.matchAll(call)].map(m => [m.index, m.index + m[0].length]);
  const css = /\.post-body\s+a\.b-tooltip-container\b/g;
  let m;
  while ((m = css.exec(text))) {
    let at = m.index;
    const token = /^(?:\.post-body\s+a\.b-tooltip-container(?::hover)?(?=[\s{}]|$)(?:\s*\{[^{}]*\})?|@media\s*\(hover:\s*hover\)|[{}\s]+)/;
    let next;
    while ((next = token.exec(text.slice(at)))) at += next[0].length;
    const fragment = text.slice(m.index, at);
    const opens = (fragment.match(/\{/g) || []).length;
    const closes = (fragment.match(/\}/g) || []).length;
    // A complete rule or repeated stripped selectors are widget evidence. Never
    // pre-cut half a rule, or a lone selector mentioned in ordinary prose.
    if (at > m.index && opens === closes && (opens || fragment.split('.post-body').length > 2)) {
      ranges.push([m.index, at]); css.lastIndex = at;
    }
  }
  return ranges;
}

/** An archive widget is identified by arrow/date/count entries, never its title alone. */
function stripBloggerArchive(text) {
  const arrow = String.raw`(?:[►▼]|&#(?:9658|9660);|&#x25(?:ba|bc);)(?:\s|&#160;|&nbsp;)*`;
  const month = '(?:January|February|March|April|May|June|July|August|September|October|November|December)';
  const archive = new RegExp(String.raw`(?:\bBlog Archive\s+)?${arrow}(?:19|20)\d{2}\s*\(\d+\)\s*${arrow}${month}\s*\(\d+\)\s*${arrow}${month}\s*\(\d+\)`, 'i').exec(text);
  const titled = new RegExp(String.raw`\bBlog Archive\s+${arrow}(?:19|20)\d{2}\s*\(\d+\)\s*${arrow}${month}\s*\(\d+\)`, 'i').exec(text);
  const match = archive || titled;
  return match && match.index >= (match[0].startsWith('Blog Archive') ? 200 : 120) ? cutRanges(text, [[match.index, text.length]]) : text;
}

/**
 * Join code ranges across a gap that is not review prose: short (<= 200 chars) or quote-delimited
 * (a string literal inside the script, e.g. the consent text in a form's JSON config, reads as prose
 * to the window test). A prose paragraph between two script blocks is kept. A tail of <= 400 chars
 * after the last range on its line (the end of a script statement) goes with it.
 */
function fillCodeLines(text, ranges) {
  const quote = /["'`\\]/;
  const out = [];
  for (const r of ranges) {
    const prev = out[out.length - 1];
    if (prev && !text.slice(prev[1], r[0]).includes('\n')) {
      const gap = text.slice(prev[1], r[0]);
      const before = gap.trimEnd().slice(-1) || text.slice(prev[1] - 1, prev[1]);
      const prevTail = text.slice(Math.max(prev[0], prev[1] - 3), prev[1]);
      const after = r[0] < text.length ? text[r[0]] : '';
      const delimited = quote.test(before) || quote.test(prevTail.slice(-1)) || quote.test(gap.trimStart()[0] || '') || quote.test(after);
      const jsonish = (gap.match(/\\"|":|",|\\n|\}\s*[,;)]/g) || []).length >= 2;
      const sentence = /[.!?]["'”’)]?\s+[A-Z]/.test(gap);
      if ((gap.length <= 200 && !sentence) || (delimited && gap.length <= 1500) || jsonish) { prev[1] = r[1]; continue; }
    }
    out.push([r[0], r[1]]);
  }
  for (const r of out) {
    let lineEnd = text.indexOf('\n', r[1]);
    if (lineEnd < 0) lineEnd = text.length;
    const tail = text.slice(r[1], lineEnd);
    if (tail.length <= 400 && (!/[A-Za-z]{3,}\s+[A-Za-z]{3,}\s+[A-Za-z]{3,}/.test(tail) || windowScore(tail.slice(0, WIN)) >= 3 || lineIsCode(tail) === true)) r[1] = lineEnd;
  }
  return out;
}

const PROSE_LINE = /^[^{}<>;=$\\]*[A-Za-z]{3,}[^{}<>;=$\\]* [A-Za-z]{2,}[^{}<>;=$\\]* [A-Za-z]{2,}[^{}<>;=$\\]* [A-Za-z]{2,}[^{}<>;=$\\]*$/;
const HTML_LINE = /^\s*(?:<\/?[a-z!][^>]*>?\s*)+$|^\s*<!--|-->\s*$|^\s*(?:async|defer|src=|type=|content=|name=|rel=|href=)/i;

/** One line of a multi-line script: marker, closing punctuation, short syntax-heavy fragment, or a bare tag. */
function lineIsCode(line) {
  const t = line.trim();
  if (!t) return null; // blank: neutral
  if (countScriptMarkers(t) > 0) return true;
  if (HTML_LINE.test(t)) return true;
  if (/^\.[A-Za-z$_][\w$]*\s*\(/.test(t) || /^[\w$]+(?:\.[\w$]+)*\([^\n]*\)\s*;?\s*$/.test(t) && (t.match(SYNTAX_CHAR) || []).length >= 2 && !PROSE_LINE.test(t)) return true;
  if (/^[)\]}\s,;]+$/.test(t) || /^\/\*|^\*\/|^\/\//.test(t)) return true;
  if (t.length <= 120) {
    const syn = (t.match(SYNTAX_CHAR) || []).length;
    if (/[;{},(]\s*$/.test(t) && syn >= 2 && !PROSE_LINE.test(t)) return true;
    if (/^[\w$.'"-]+\s*:\s*[^\s]/.test(t) && /[,{(]\s*$/.test(t)) return true;
  }
  return false;
}

/** Runs of consecutive code lines (blank lines bridge) with at least 2 strong markers. */
function findCodeLineBlocks(text) {
  const lines = text.split('\n');
  const offs = [];
  let o = 0;
  for (const l of lines) { offs.push(o); o += l.length + 1; }
  const kinds = lines.map(lineIsCode);
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    if (kinds[i] !== true) { i++; continue; }
    let j = i;
    let k = i + 1;
    while (k < lines.length && (kinds[k] === true || (kinds[k] === null && k + 1 < lines.length && kinds[k + 1] === true))) {
      if (kinds[k] === true) j = k;
      k++;
    }
    const start = offs[i];
    const end = offs[j] + lines[j].length;
    if (j > i && countScriptMarkers(text.slice(start, end)) >= 2) blocks.push([start, end]);
    i = j + 1;
  }
  return blocks;
}

function unionRanges(a) {
  const r = a.slice().sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const c of r) {
    const p = out[out.length - 1];
    if (p && c[0] <= p[1] + 1) p[1] = Math.max(p[1], c[1]);
    else out.push([c[0], c[1]]);
  }
  return out;
}

const METRO_FOOTER = /Follow Us:\s*Facebook Twitter Flipboard YouTube Instagram RSS/;
const BYLINE = /^By [^\n]{3,60} on (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.? \d{1,2}, \d{4}\b/;
const INFO_LINE = /\b(?:runs through|has a final performance|continues through|plays through|runs until)\b[^\n]*\b(?:visit|Visit|call|Call|tickets?|Tickets?)\b/;

/**
 * Metro Weekly appends its "related reviews" teasers (a lead paragraph or two per
 * review, often under their own "By X on <date>" lines) and a page footer after
 * the article. Keyed on the outlet's footer line, which no review quotes.
 * The article ends at its closing info line ("... runs through Nov. 1 at ...
 * Call ..., or visit ..."); with no such line, at the second byline.
 */
function stripMetroWeeklyTail(text) {
  if (!METRO_FOOTER.test(text)) return text;
  const lines = text.split('\n');
  let cut = -1;
  let byline = -1;
  for (let i = 1; i < lines.length; i++) {
    if (BYLINE.test(lines[i].trim())) { byline = i; break; }
  }
  // The article ends at the last closing info line before the first teaser byline (or the first one).
  for (let i = 1; i < (byline > 0 ? byline : lines.length); i++) {
    if (INFO_LINE.test(lines[i])) { cut = i + 1; if (byline <= 0) break; }
  }
  if (cut < 0 && byline > 0) cut = byline;
  let out = cut > 0 ? lines.slice(0, cut).join('\n') : text;
  out = out.replace(/\s*Follow Us:\s*Facebook Twitter Flipboard YouTube Instagram RSS[^\n]*/g, '');
  // Never cut a text down to nothing: keep the original when the head is too thin.
  return out.trim().length >= 200 ? out.trim() : text;
}

/**
 * A page template glued behind the article (closing </div>s, <script>/<meta> blocks, </body></html>):
 * cut from its first tag when 1500+ chars of prose precede it and the rest is tag-dense.
 */
function stripHtmlTail(text) {
  const m = /<(?:\/div|script|svg|\/body|\/html|meta|link|!--)\b/i.exec(text);
  if (!m || m.index < 1500) return text;
  const rest = text.slice(m.index);
  const tags = (rest.match(/<\/?[a-z!][^>]{0,200}>/gi) || []).length;
  if (tags < 8 || tags * 300 < rest.length) return text;
  return text.slice(0, m.index).trim();
}

const CSS_RULE_HINT = /\{[^{}]{0,3000};[^{}]{0,3000}\}|\{\s*[a-z-]{3,35}\s*:[^{}]{1,3000}\}/;

/** `text` with the [start, end) ranges replaced by a space and the whitespace tidied; the text itself when that would leave almost nothing. */
function cutRanges(text, ranges) {
  let res = '';
  let at = 0;
  for (const [s, e] of ranges) { res += text.slice(at, s) + ' '; at = e; }
  res += text.slice(at);
  const out = res.split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return out.length < Math.max(100, text.length * 0.02) ? text : out;
}

/** Cut code regions out of `text`. Returns the same string when nothing is cut. */
function stripScriptResidue(text) {
  const cut = stripResidueRegions(text);
  if (typeof cut !== 'string') return cut;
  // Once the rules before it are cut, a Word export can leave its last section rule and comment closer at the head
  // (BRO-10198). Head only: inside a closed comment it is findCssRanges' anchor.
  // One or more: a multi-section export leaves several in a row (BRO-10352).
  const head = /^\s*(?:div\.(?:Word)?Section\d+\s*\{\s*page\s*:\s*(?:Word)?Section\d+\s*;\s*\}\s*)+(?:-->)?\s*/i;
  return head.test(cut) ? cut.replace(head, '') : cut;
}

function stripResidueRegions(text) {
  if (typeof text !== 'string' || text.length < 120) return text;
  // Word exports can leave just the comment banner and a single section rule.
  // Match only this specific fragment so an unterminated banner cannot eat prose.
  // Closed banners belong to findCssRanges, including both comment delimiters.
  const wordStub = /<!--\s*\/\*\s*(?:Font|Style|List) Definitions\b(?!\s*\*\/)(?:\s+(?:a:link,\s*a:visited,\s*)?div\.(?:Word)?Section\d+\s*\{\s*page\s*:\s*(?:Word)?Section\d+\s*;\s*\})?(?:\s*-->)?/g;
  const wordRanges = [...text.matchAll(wordStub)].map(m => [m.index, m.index + m[0].length]);
  // Some exports end mid-rule, and BWW sometimes leaves a bare selector.
  const fragments = /@page\s+WordSection\d+\s*\{(?:\s*[a-z-]+\s*:[^;{}]+;)+\s*$|\.portus-main-article-block\s+ol(?=\s|$)(?![^{}]{0,60}\{)|a\[href\^=["'][^"']+["']\]\s*\{\s*display\s*:\s*none\s*(?=a\[href\^=|$)/gi;
  const fragmentRanges = [...text.matchAll(fragments)].map(m => [m.index, m.index + m[0].length]);
  const templateRanges = unionRanges(wordRanges.concat(fragmentRanges, findBloggerRanges(text), findCharsetRanges(text)));
  if (templateRanges.length) text = cutRanges(text, templateRanges);
  text = stripBloggerArchive(text);
  if (countScriptMarkers(text) < 3) {
    // CSS-only residue (a Word "Style Definitions" block, a WSJ emotion style tag) carries 1-2 markers (BRO-9650).
    if (CSS_RULE_HINT.test(text)) {
      const css = unionRanges(findCssRanges(text));
      if (css.length) text = cutRanges(text, css);
    }
    const t = stripMetroWeeklyTail(text); return t === text ? text : t;
  }
  // A raw HTML dump (dozens of tags) is a different defect: the article itself sits inside the tags.
  const tags = (text.match(/<[a-z][^>]{0,200}>/gi) || []).length;
  if (tags >= 30) return text;
  const ranges = unionRanges(findCodeRanges(text).concat(findCodeLineBlocks(text), findCssRanges(text)));
  // A page that starts mid-style leaves a short code fragment before the first range.
  if (ranges.length && ranges[0][0] > 0 && ranges[0][0] <= 600) {
    const head = text.slice(0, ranges[0][0]);
    if (/^\s*[^A-Z\s]/.test(head) && !/(?:\b[A-Za-z’']{2,}\s+){2}[A-Za-z’']{2,}/.test(head) && !/[a-z]{3,}[.!?]["'”’)]?\s+[A-Z]/.test(head) && (head.match(SYNTAX_CHAR) || []).length >= 3 && /^[\s]*[^A-Z\s]*[\w-]*\s*[,;:)}]|^[\s]*(?:[a-z-]+,\s*)+[a-z]/.test(head) && !/\b[A-Z][a-z]+ [a-z]+ [a-z]+ [a-z]+/.test(head)) ranges[0][0] = 0;
  }
  let out = text;
  if (ranges.length) {
    let res = '';
    let at = 0;
    for (const [s, e] of ranges) { res += text.slice(at, s) + ' '; at = e; }
    res += text.slice(at);
    out = res
      .split('\n')
      .map((l) => l.replace(/[ \t]+/g, ' ').trim())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    // Cutting code must never eat the review: refuse a cut that leaves almost nothing.
    if (out.length < Math.max(100, text.length * 0.02)) return text;
  }
  const tail = stripMetroWeeklyTail(stripHtmlTail(out));
  return tail === text ? text : tail;
}

module.exports = { stripScriptResidue, countScriptMarkers, findCodeRanges, findCodeLineBlocks, findCssRanges, stripMetroWeeklyTail };
