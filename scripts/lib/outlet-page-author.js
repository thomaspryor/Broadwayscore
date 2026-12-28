'use strict';

/**
 * outlet-page-author.js (BRO-9989): where a few outlets print the critic, in markup the generic byline
 * readers cannot use safely. An author box or a "/author/" link can be a sidebar, a related story or
 * the site account anywhere else, so every rule here is scoped to its own outlet.
 *
 *   outletPageAuthor(html, { url, outletId }) -> name | null | undefined
 *
 * undefined: no rule, or it found nothing, so the generic readers still run. null: the page names nobody
 * this rule trusts, and the read ends there (the outletBylineOverride contract in content-quality.js).
 *
 * PAGE_READER_VERSIONS is what lets a new rule reach reviews already stamped "no author on page":
 * backfill-unknown-critics.js waits 14 days before reading such a page again, unless the outlet's
 * version here is newer than the one on the stamp. Bump an outlet's number when its reading changes.
 */

const PAGE_READER_VERSIONS = {
  stagebuddy: 1,
  camdennewjournal: 1,
  westminsterextra: 1,
  'third-coast-review': 1,
  'a-younger-theatre': 1,
  monstagigz: 1,
  frontmezzjunkies: 1,
  firstnightmagazine: 1,
  'boston-globe': 1, // JSON-LD author.name is a list (byline-extraction.js extractJsonLdAuthor)
  'jonathan-baz': 2,
};

// One "Friday, 2nd June 2017 — By <a href="/author/julie-tomlin">Julie Tomlin</a>" line under the
// headline; the "By Richard Osley" tiles below it are other stories.
const NEW_JOURNAL_RE = /<p [^<>]{0,200}\bArticlePublishInfo\b[^<>]{0,200}>[^<]{0,200}<a [^<>]{0,300}\/author\/[^<>]{0,300}>([^<]{1,80})<\/a>/i;

const RULES = {
  // <div class="authorbox"> ... <h5>Written by: <a href=".../author/elyset20">Elyse Trevers</a></h5>
  stagebuddy: /<div [^<>]{0,200}\bauthorbox\b[^<>]{0,200}>[\s\S]{0,600}?Written by:\s{0,20}<a [^<>]{0,300}\/author\/[^<>]{0,300}>([^<]{1,80})<\/a>/i,
  camdennewjournal: NEW_JOURNAL_RE,
  westminsterextra: NEW_JOURNAL_RE,
  // React splits the name: <a class="ct-meta-element-author" ...><span>Doug<!-- --> <!-- -->Mose</span></a>
  'third-coast-review': /<a [^<>]{0,300}\bct-meta-element-author\b[^<>]{0,300}>\s{0,20}(?:<span[^<>]{0,200}>)?((?:[^<]|<!--[^<>]{0,40}-->){1,160})<\/(?:span|a)>/i,
  // <div id="cb-author-box"> ... <span class="fn">Shirley Both</span>; WordPress marks a commenter's name
  // the same way, so the match stops at the first mention of comments.
  'a-younger-theatre': /<div [^<>]{0,200}\bcb-author-box\b(?:(?!comment)[\s\S]){0,2500}?<span [^<>]{0,200}\bfn\b[^<>]{0,200}>([^<]{1,80})<\/span>/i,
  // Every post is under the "mrmonstagigz" account; the text opens "By Neil Durham WORTH A LOOK?:"
  // (or "By Aline Mahrud ..."), which the page description repeats.
  monstagigz: /<meta [^<>]{0,100}\bname=["']description["'][^<>]{0,100}?\bcontent=["']\s{0,20}By\s{1,5}([^"<>]{3,60}?)\s{1,5}WORTH A LOOK/i,
};

/**
 * Front Mezz Junkies posts everything under Steven Ross's account ("ross"), guests included ("By Acton",
 * "By Dennis W", "By Cheryl"), so the account proves nothing: only a printed "by Ross" in the page
 * description or the top of the post does.
 */
// The post's byline is the first "by <Name>" that is not a photo, cast or creative credit. "by Ross" there
// is Steven Ross; anyone else there is a guest, however many Rosses the article goes on to mention.
const BY_NAME_RE = /(?:(\w+)\W{1,3})?\b[Bb]y:?\s+([A-Z][\w’'-]*)(\s+[A-Z][\w’'-]+\s*[.;:)])?/g;
const CREDIT_WORD_RE = /^(?:photos?|photography|photographed|images?|directed|direction|staged|written|composed|created|produced|adapted|choreographed|choreography|designed|design|conceived|book|music|lyrics|songs|performed|presented|starring|and)$/i;
// These can also end a show's title ("Gutenberg! The Musical By Ross"), so they only rule out other names.
const WORK_WORD_RE = /^(?:play|musical|comedy|drama|thriller|adaptation|novel|film|score|memoir|series)$/i;
function signedByRoss(text) {
  for (const [, before = '', first, surnameEnd] of text.matchAll(BY_NAME_RE)) {
    if (CREDIT_WORD_RE.test(before)) continue;
    if (first === 'Ross') return !surnameEnd;
    if (!WORK_WORD_RE.test(before)) return false;
  }
  return false;
}

function frontMezzJunkies(html) {
  const desc = /<meta [^<>]{0,100}\b(?:name|property)=["'](?:og:)?description["'][^<>]{0,100}?\bcontent=(?:"([^"]{0,2000})"|'([^']{0,2000})')/i.exec(html);
  if (desc && signedByRoss(desc[1] || desc[2] || '')) return 'Steven Ross';
  const at = html.search(/class=["'][^"'<>]{0,200}\bentry-content\b/);
  if (at < 0) return null;
  const top = html.slice(at, at + 30000).replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/\s+/g, ' ').slice(0, 1500);
  return signedByRoss(top) ? 'Steven Ross' : null;
}

// The byline is a login name that is one person's own.
const ACCOUNTS = {
  firstnightmagazine: { guillermonazarareverter: 'Guillermo Nazara' },
};
// The article's own JSON-LD author reference ("author":{"@id":".../author/<login>/#person"}), then the
// visible byline link.
const ACCOUNT_RES = [
  /"author"\s*:\s*\{\s*(?:"@type"\s*:\s*"Person"\s*,\s*)?"@id"\s*:\s*"[^"]*?\/author\\?\/([a-z0-9_-]+)/i,
  /<span[^>]+class=["'][^"']*\bbyline\b[^"']*["'][^>]*>[^<]*(?:<span[^>]*>[^<]*)?<a[^>]+href=["'][^"']*\/author\/([a-z0-9_-]+)/i,
];
// A shared account, not a person.
const NOT_NAMED_RE = /^(?:guest(?: (?:author|writer|contributor|reviewer))?|staff|admin|editor)$/i;

function jonathanBaz(html) {
  const $ = require('cheerio').load(html);
  const posts = $('.post.hentry');
  if (posts.length !== 1) return null;
  const post = posts.first();
  // text() joins adjacent nodes, turning "Kaabachi<br>Runs" into "KaabachiRuns".
  // Preserve rendered line boundaries and include text directly inside .post-body.
  const body = post.find('.post-body').clone();
  body.find('script, style').remove();
  body.find('br').replaceWith('\n');
  body.find('div, p, section, article, blockquote, li, ul, ol, h1, h2, h3, h4, h5, h6, table, tr').each((_, el) => {
    $(el).prepend('\n').append('\n');
  });
  for (const line of body.text().split(/[\r\n]+/)) {
    const match = line.trim().match(/^Reviewed by\s*:?\s+([\p{L}][\p{L}'’.-]*(?:\s+[\p{L}][\p{L}'’.-]*){1,3})\s*\.?$/u);
    if (match) return match[1].replace(/\s+/g, ' ');
  }
  // An unparseable guest credit must not be replaced by the posting account.
  if (/\breviewed\s+by\b/i.test(post.find('.post-body').text())) return null;
  const author = post.find('.post-footer .post-author');
  if (author.length !== 1 || !/^\s*Posted by\b/i.test(author.text())) return null;
  return author.find('[itemprop="name"]').first().text().trim() === 'Jonathan Baz' ? 'Jonathan Baz' : null;
}

function outletOf({ url, outletId } = {}) {
  if (outletId && outletId !== 'unknown') return String(outletId);
  if (!url) return null;
  try { return (require('./review-normalization').resolveOutletFromUrl(url) || {}).outletId || null; } catch { return null; }
}

/** The critic this outlet's own page layout names; see the contract above. */
function outletPageAuthor(html, options = {}) {
  if (!html) return undefined;
  const outlet = outletOf(options);
  if (!outlet) return undefined;
  if (outlet === 'jonathan-baz') return jonathanBaz(html);
  if (outlet === 'frontmezzjunkies') return frontMezzJunkies(html);
  // The Globe's own JSON-LD names the critic. When it names a desk ("Globe Staff") nobody is credited: the
  // generic readers would go on to its book-event teasers ("By Min Jin Lee").
  if (outlet === 'boston-globe' && /application\/ld\+json[\s\S]*?"author"\s*:/i.test(html)) return require('./byline-extraction').extractJsonLdAuthor(html) || null;
  if (Object.hasOwn(ACCOUNTS, outlet)) {
    const m = ACCOUNT_RES.map((re) => re.exec(html)).find(Boolean);
    const login = m && m[1].toLowerCase();
    return login && Object.hasOwn(ACCOUNTS[outlet], login) ? ACCOUNTS[outlet][login] : undefined;
  }
  if (!Object.hasOwn(RULES, outlet)) return undefined;
  const m = RULES[outlet].exec(html);
  if (!m) return undefined;
  const { decodeHtmlEntities } = require('./text-cleaning');
  const name = decodeHtmlEntities(m[1].replace(/<!--[\s\S]*?-->/g, '')).replace(/\s+/g, ' ').trim();
  return name && !NOT_NAMED_RE.test(name) ? name : undefined;
}

/** 0 for an outlet with no page rule of its own. */
function pageReaderVersion(outletId) {
  return Object.hasOwn(PAGE_READER_VERSIONS, outletId) ? PAGE_READER_VERSIONS[outletId] : 0;
}

module.exports = { outletPageAuthor, pageReaderVersion, PAGE_READER_VERSIONS, RULES, ACCOUNTS };
