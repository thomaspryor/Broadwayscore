'use strict';
/**
 * sec-form-d-page.js (BRO-9171): read an SEC Form D page (rendered xsl view or raw primary_doc.xml) the way the
 * figure check needs it. A Form D names the producing company ("Paranormal Broadway Ltd Liability Co", "PR Musical
 * LLC"), not the show, and is filed a year or two before opening, so the general rule in commercial-source-verify.js
 * (title within 400 characters of the figure, opening year nearest it) never confirmed one: 21 of 22 rejected
 * research rows that cited a Form D had the figure on the page (Dec 2026 archive replay).
 *
 * Pure: no fetching here.
 */
const { foldDiacritics } = require('./title-match');
const { decodeHtmlEntities } = require('./text-cleaning');

const key = (v) => foldDiacritics(String(v || '')).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const isSecHost = (host) => host === 'sec.gov' || String(host || '').endsWith('.sec.gov');

/** Visible text of the page, with the raw XML amount tags kept as words (same rule as commercial-source-verify). */
function plainText(page) {
  const text = String(page || '').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    // Entities decoded (BRO-9171): "Can&#8217;t Make This Stuff Up, LLC" must read as the company's name.
    .replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(text).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

/** The issuer's name: the raw XML's <entityName>/<issuerName>, else the rendered page's "Name of Issuer" field. */
function secIssuer(page) {
  const raw = String(page || '');
  const tag = raw.match(/<(?:entityName|issuerName)>\s*([^<]{2,120}?)\s*</i);
  if (tag) return decodeHtmlEntities(tag[1]).trim();
  const m = plainText(raw).match(/Name of Issuer\s+(.{3,100}?)\s+(?:Jurisdiction|Street Address|Previous Name)/);
  return m ? m[1].trim() : null;
}

/**
 * CIK and filing year read from the filing itself, never from its URL (CLAUDE.md: URLs are inconsistent, and a
 * Wayback or mirror copy rewrites them). Raw XML: <cik>, <signatureDate>, else <dateOfFirstSale>. Rendered page:
 * the first 10-digit number after "CIK (Filer ID Number)", the date in the "Name of Signer Title Date" block,
 * else the "Date of First Sale". `url` is accepted for call-site compatibility and ignored.
 */
function secFilingMeta(url, page) {
  const raw = String(page || '');
  const text = plainText(raw);
  const cikM = raw.match(/<cik>\s*(\d{1,10})\s*</i) || text.match(/CIK \(Filer ID Number\)[\s\S]{0,200}?\b(\d{10})\b/);
  const cik = cikM ? String(Number(cikM[1])) : null;
  const yearOf = (m) => (m ? Number(m[1]) : null);
  const filedYear = yearOf(raw.match(/<signatureDate>\s*((?:19|20)\d{2})-\d{2}-\d{2}/i))
    || yearOf(text.match(/Name of Signer Title Date[\s\S]{0,600}?\b((?:19|20)\d{2})-\d{2}-\d{2}\b/))
    || yearOf(raw.match(/<dateOfFirstSale>\s*<value>\s*((?:19|20)\d{2})-/i))
    || yearOf(text.match(/Date of First Sale\s+((?:19|20)\d{2})-\d{2}-\d{2}/));
  return { cik, filedYear: filedYear || null };
}

// Words too common in show titles or company names to tie a company to one show on their own.
const GENERIC = new Set(('broadway musical musicals theatre theater theatrical company productions production play plays ' +
  'story stories house night nights love life world music american america girls women little great years christmas ' +
  'limited liability partnership partners holdings revival return tour touring stage dance about after before first ' +
  'street black white heart magic dream dreams people').split(' '));

// An issuer word that says the company is a stage production. A shared title word alone is no proof ("Sweet Home
// Productions LLC" is not Sweet Charity), so a partial match also needs one of these.
const THEATRICAL_MARKER = /\b(?:broadway|musical|theatrical|play)\b/;

/**
 * Whether the issuer's name ties it to this show: it contains a full title form (showTitleForms), or a distinctive
 * word of the title (5+ letters, not generic) as a whole word together with a stage-production word
 * ("Paranormal Broadway Ltd Liability Co" names Paranormal Activity; "Water Street LLC" does not name Water for
 * Elephants; "Make Way Broadway LLC" names nothing, so a code name needs a page that links it, and a core as thin
 * as "PR Musical" cannot be linked at all).
 */
function issuerNamesShow(issuer, titleForms) {
  const ik = ` ${key(issuer)} `;
  if (ik.trim() === '') return false;
  const forms = (titleForms || []).map(key).filter(Boolean);
  if (forms.some((f) => ik.includes(` ${f} `))) return true;
  if (!THEATRICAL_MARKER.test(ik)) return false;
  const words = new Set(forms.length ? forms[0].split(' ') : []);
  for (const w of words) if (w.length >= 5 && !GENERIC.has(w) && ik.includes(` ${w} `)) return true;
  return false;
}

/**
 * The Form D's own offering figures: "Total Offering Amount $ 8,000,000" / "Total Amount Sold $ 7,910,000" on the
 * rendered page, <totalOfferingAmount>/<totalAmountSold> in the raw XML. Only these count, so a minimum investment
 * or a sales commission elsewhere on the filing never matches.
 * @returns {{field:'totalOfferingAmount'|'totalAmountSold', amount:number}[]}
 */
function formDAmounts(page) {
  const raw = String(page || '');
  const out = [];
  for (const m of raw.matchAll(/<(totalOfferingAmount|totalAmountSold)>\s*(\d+(?:\.\d+)?)\s*</gi)) {
    out.push({ field: /offering/i.test(m[1]) ? 'totalOfferingAmount' : 'totalAmountSold', amount: Number(m[2]) });
  }
  const text = plainText(raw);
  for (const m of text.matchAll(/Total (Offering Amount|Amount Sold)\s*\$\s*([\d,]+(?:\.\d+)?)/gi)) {
    out.push({ field: /offering/i.test(m[1]) ? 'totalOfferingAmount' : 'totalAmountSold', amount: Number(m[2].replace(/,/g, '')) });
  }
  return out.filter((a) => Number.isFinite(a.amount) && a.amount > 0);
}

/**
 * Filed in the two years before the production's year, or the year after (a late Form D or amendment). Tight on
 * purpose: a revival or tour of the same title files its own Form D years apart.
 */
function filedInWindow(filedYear, productionYear) {
  const y = Number(productionYear);
  return Number.isFinite(filedYear) && Number.isFinite(y) && filedYear >= y - 2 && filedYear <= y + 1;
}

/**
 * Whether a Form D page confirms this capitalization for this show. Pure.
 * @param {number} figure
 * @param {string} page raw page (xsl render or XML)
 * @param {{url:string, titleForms:string[], year:string, linkedCiks?:Map<string,string>|object, showId?:string}} ctx
 *   linkedCiks: CIK -> show id links proven elsewhere (a page that names both the company and the show).
 * @returns {{found:boolean, quote?:string, issuer?:string, cik?:string, linkedBy?:'name'|'link', reason?:string}}
 */
function confirmFormD(figure, page, ctx = {}) {
  if (!(typeof figure === 'number' && figure > 0)) return { found: false, reason: 'no figure' };
  const all = formDAmounts(page);
  const offering = Math.max(0, ...all.filter((a) => a.field === 'totalOfferingAmount').map((a) => a.amount));
  const hit = (a) => Math.abs(a.amount - figure) < 0.01;
  // Total Amount Sold is the raise so far, not the budget: it counts only once the offering is fully sold.
  const sold = all.find((a) => a.field === 'totalAmountSold' && hit(a) && offering > 0 && a.amount >= offering);
  const offered = all.find((a) => a.field === 'totalOfferingAmount' && hit(a));
  if (!sold && !offered) return { found: false, reason: 'figure is not the filing\'s offering amount or a fully sold amount' };
  const issuer = secIssuer(page);
  const { cik, filedYear } = secFilingMeta(ctx.url, page);
  if (!filedInWindow(filedYear, ctx.year)) return { found: false, issuer, cik, reason: `filed ${filedYear || 'year unknown'}, outside ${ctx.year} - 2 .. + 1` };
  let linkedBy = null;
  if (issuer && issuerNamesShow(issuer, ctx.titleForms)) linkedBy = 'name';
  else if (cik && ctx.showId && ctx.linkedCiks) {
    const linked = ctx.linkedCiks instanceof Map ? ctx.linkedCiks.get(cik) : ctx.linkedCiks[cik];
    if (linked === ctx.showId) linkedBy = 'link';
  }
  if (!linkedBy) return { found: false, issuer, cik, unlinked: Boolean(issuer && cik), reason: `issuer "${issuer || 'unknown'}" does not name the show` };
  const money = (n) => `$${n.toLocaleString('en-US')}`;
  // Wording that capitalizationBasisFromText reads: "sold of" -> sold, "Total Offering Amount $" -> maximum.
  const what = sold ? `${money(figure)} sold of a ${money(offering)} offering` : `Total Offering Amount ${money(figure)}`;
  return { found: true, issuer, cik, linkedBy, quote: `SEC Form D, ${issuer} (filed ${filedYear}): ${what}` };
}

// Legal-form words dropped from an issuer's name before looking for it on another page.
const LEGAL_FORM = /\b(?:ltd|limited|liability|co|company|llc|l l c|lp|l p|inc|incorporated|partnership|corp|corporation)\b/g;

/** The issuer's distinguishing name: "Make Way Broadway Ltd Liability Co" -> "make way broadway". */
function issuerCore(issuer) {
  return key(issuer).replace(LEGAL_FORM, ' ').replace(/\s+/g, ' ').trim();
}

/** Whether a core name is specific enough to find on another page: not only generic words, and not one short word. */
function coreIsDistinctive(core) {
  const words = core ? core.split(' ') : [];
  const own = words.filter((w) => !GENERIC.has(w));
  if (!own.length) return false; // "broadway", "broadway musical", "productions"
  if (words.length === 1) return core.length >= 6;
  return own.some((w) => w.length >= 3) || own.length >= 2;
}

// Pages anyone can write on: a forum post or social reply naming a company next to a show proves nothing.
const USER_CONTENT_HOST = /(?:^|\.)(?:reddit\.com|facebook\.com|instagram\.com|x\.com|twitter\.com|threads\.net|tiktok\.com|youtube\.com|quora\.com|bsky\.app|medium\.com|substack\.com|wikipedia\.org|fandom\.com)$|^(?:forum|forums|boards|community)\./;

/** Whether a host can stand as a page that links a Form D company to a show. */
function isLinkPageHost(host) {
  const h = String(host || '').toLowerCase().replace(/^www\./, '');
  return Boolean(h) && !USER_CONTENT_HOST.test(h);
}

/**
 * Whether a page ties the company to the show: it names the issuer's core name (distinctive, see
 * coreIsDistinctive) and a full title form within 300 characters of each other. Equity audition notices
 * ("WANTED - Make Way Broadway LLC") and producer announcements do this. Pure page evidence, no model.
 */
// The show's own website names itself in its <title> or og:site_name ("The Amish Project | Official Broadway Site").
// The fixed "official Broadway site" wording, not a bare "official" (resellers title pages "Official Tickets"), and
// not a tour, West End or UK site of the same title (BRO-9171 review).
const OFFICIAL_SITE = /\bofficial broadway (?:site|website)\b/i;
const OTHER_PRODUCTION = /\b(?:tour|touring|west end|london|uk|australia|las vegas)\b/i;
function officialSiteTitles(page) {
  const raw = String(page || '');
  const bodyAt = raw.search(/<body\b/i);
  const head = bodyAt >= 0 ? raw.slice(0, bodyAt) : raw;
  const out = [];
  const t = head.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (t) out.push(t[1]);
  for (const m of head.matchAll(/<meta\b[^>]*>/gi)) {
    if (!/(?:property|name)\s*=\s*["']og:(?:site_name|title)["']/i.test(m[0])) continue;
    const c = m[0].match(/content\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    if (c) out.push(c[1] !== undefined ? c[1] : c[2]);
  }
  return out.map((v) => decodeHtmlEntities(v).replace(/\s+/g, ' ').trim());
}
// Legal wording that names the company running or producing the show, in the same sentence and before the name:
// "© 2026 Can't Make This Stuff Up, LLC", "SpotCo o/b/o Queen Oberon Limited Liability Company", "the Broadway
// production produced by Million Dollar Hot Dog Limited Liability Company". Not "LLC": the name itself carries it.
const LEGAL_BEFORE = /(?:©|\(c\)|\bcopyright\b|\bo\/b\/o\b|\bon behalf of\b|\bproduced by\b|\boperated by\b|\bpresented by\b)/gi;
// At most this many characters of words between the legal wording and the company ("© 2026 " is 4).
const LEGAL_GAP = 32;

/** The page's visible text as sentences that never run across a block (footer list items, paragraphs, cells). */
function legalSentences(page) {
  const blocks = String(page || '').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/?(?:p|li|ul|ol|div|br|hr|td|th|tr|table|h[1-6]|footer|header|section|article|nav|aside|dd|dt|dl|blockquote|address|form|option)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(blocks).replace(/\u00a0/g, ' ').split('\n')
    .flatMap((line) => line.replace(/\s+/g, ' ').trim().split(/[.;|•]\s+|\s[-–—]\s/))
    .filter(Boolean);
}

function pageLinksIssuerToShow(page, issuer, titleForms) {
  const core = issuerCore(issuer);
  if (!coreIsDistinctive(core)) return false;
  const plain = plainText(page);
  const text = ` ${key(plain)} `;
  const forms = (titleForms || []).map(key).filter(Boolean);
  if (!forms.length) return false;
  const coreRe = () => new RegExp(` ${core.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} `, 'g');
  for (const m of text.matchAll(coreRe())) {
    const around = ` ${text.slice(Math.max(0, m.index - 300), m.index + core.length + 300)} `;
    if (forms.some((f) => around.includes(` ${f} `))) return true;
  }
  // The show's official site names the company in its legal text, far from the title (footer copyright line, terms,
  // cookie notice). Only the full title counts in the site's <title> (a short form may be another work), the company
  // must follow legal wording in the same sentence, and a different company's line next to it does not count.
  const full = forms[0];
  const titles = officialSiteTitles(page);
  // Any tour, West End or other-production title on the page (a tour page keeps the site-wide og:site_name) rules it out.
  if (titles.some((v) => OTHER_PRODUCTION.test(v))) return false;
  if (!titles.some((v) => OFFICIAL_SITE.test(v) && ` ${key(v)} `.includes(` ${full} `))) return false;
  for (const sentence of legalSentences(page)) {
    const at = ` ${key(sentence)} `.search(coreRe());
    if (at < 0) continue;
    // The legal wording nearest before the company's name, within LEGAL_GAP characters of words.
    for (const m of sentence.matchAll(LEGAL_BEFORE)) {
      const gap = at - key(sentence.slice(0, m.index + m[0].length)).length;
      if (gap >= 0 && gap <= LEGAL_GAP + 1) return true;
    }
  }
  return false;
}

module.exports = { issuerCore, coreIsDistinctive, isLinkPageHost, pageLinksIssuerToShow, isSecHost, secIssuer, secFilingMeta, issuerNamesShow, formDAmounts, filedInWindow, confirmFormD, GENERIC };
