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

const key = (v) => foldDiacritics(String(v || '')).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const isSecHost = (host) => host === 'sec.gov' || String(host || '').endsWith('.sec.gov');

/** Visible text of the page, with the raw XML amount tags kept as words (same rule as commercial-source-verify). */
function plainText(page) {
  return String(page || '').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim();
}

/** The issuer's name: the raw XML's <entityName>/<issuerName>, else the rendered page's "Name of Issuer" field. */
function secIssuer(page) {
  const raw = String(page || '');
  const tag = raw.match(/<(?:entityName|issuerName)>\s*([^<]{2,120}?)\s*</i);
  if (tag) return tag[1].replace(/&amp;/gi, '&').trim();
  const m = plainText(raw).match(/Name of Issuer\s+(.{3,100}?)\s+(?:Jurisdiction|Street Address|Previous Name)/);
  return m ? m[1].trim() : null;
}

/**
 * CIK and filing year from the filing's EDGAR path (/edgar/data/<cik>/<10-digit filer><yy><6-digit seq>/...).
 * A Wayback copy keeps that path inside its own URL. Year falls back to the page's signature date.
 */
function secFilingMeta(url, page) {
  const m = String(url || '').match(/\/edgar\/data\/(\d{1,10})\/(\d{10})(\d{2})(\d{6})(?:\/|$)/) ||
    String(url || '').match(/\/edgar\/data\/(\d{1,10})\/\d{10}-(\d{2})-\d{6}/);
  let cik = null;
  let filedYear = null;
  if (m) {
    cik = String(Number(m[1]));
    filedYear = 2000 + Number(m.length === 5 ? m[3] : m[2]);
  }
  if (!filedYear) {
    const sig = String(page || '').match(/<signatureDate>\s*((?:19|20)\d{2})-/i);
    if (sig) filedYear = Number(sig[1]);
  }
  return { cik, filedYear };
}

// Words too common in show titles or company names to tie a company to one show on their own.
const GENERIC = new Set(('broadway musical musicals theatre theater theatrical company productions production play plays ' +
  'story stories house night nights love life world music american america girls women little great years christmas ' +
  'limited liability partnership partners holdings revival return tour touring stage dance about after before first ' +
  'street black white heart magic dream dreams people').split(' '));

/**
 * Whether the issuer's name ties it to this show: it contains a full title form (showTitleForms), or a distinctive
 * word of the title (5+ letters, not generic) as a whole word. "Paranormal Broadway Ltd Liability Co" names
 * Paranormal Activity; "PR Musical LLC" names nothing (a code name needs other evidence).
 */
function issuerNamesShow(issuer, titleForms) {
  const ik = ` ${key(issuer)} `;
  if (ik.trim() === '') return false;
  const forms = (titleForms || []).map(key).filter(Boolean);
  if (forms.some((f) => ik.includes(` ${f} `))) return true;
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

/** Filed in the three years before the production's year, or the year after (a late Form D or amendment). */
function filedInWindow(filedYear, productionYear) {
  const y = Number(productionYear);
  return Number.isFinite(filedYear) && Number.isFinite(y) && filedYear >= y - 3 && filedYear <= y + 1;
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
  const amounts = formDAmounts(page).filter((a) => Math.abs(a.amount - figure) < 0.01);
  if (!amounts.length) return { found: false, reason: 'figure is not the filing\'s offering or sold amount' };
  const issuer = secIssuer(page);
  const { cik, filedYear } = secFilingMeta(ctx.url, page);
  if (!filedInWindow(filedYear, ctx.year)) return { found: false, issuer, cik, reason: `filed ${filedYear || 'year unknown'}, outside ${ctx.year} - 3 .. + 1` };
  let linkedBy = null;
  if (issuer && issuerNamesShow(issuer, ctx.titleForms)) linkedBy = 'name';
  else if (cik && ctx.showId && ctx.linkedCiks) {
    const linked = ctx.linkedCiks instanceof Map ? ctx.linkedCiks.get(cik) : ctx.linkedCiks[cik];
    if (linked === ctx.showId) linkedBy = 'link';
  }
  if (!linkedBy) return { found: false, issuer, cik, unlinked: Boolean(issuer && cik), reason: `issuer "${issuer || 'unknown'}" does not name the show` };
  const label = amounts[0].field === 'totalAmountSold' ? 'Total Amount Sold' : 'Total Offering Amount';
  return { found: true, issuer, cik, linkedBy, quote: `SEC Form D, ${issuer} (filed ${filedYear}): ${label} $${figure.toLocaleString('en-US')}` };
}

// Legal-form words dropped from an issuer's name before looking for it on another page.
const LEGAL_FORM = /\b(?:ltd|limited|liability|co|company|llc|l l c|lp|l p|inc|incorporated|partnership|corp|corporation)\b/g;

/** The issuer's distinguishing name: "Make Way Broadway Ltd Liability Co" -> "make way broadway". */
function issuerCore(issuer) {
  return key(issuer).replace(LEGAL_FORM, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Whether a page ties the company to the show: it names the issuer's core name (2+ words, or one word of 6+
 * letters) and a full title form within 600 characters of each other. Equity audition notices
 * ("WANTED - Make Way Broadway LLC") and producer announcements do this. Pure page evidence, no model.
 */
function pageLinksIssuerToShow(page, issuer, titleForms) {
  const core = issuerCore(issuer);
  if (!core || (core.split(' ').length < 2 && core.length < 6)) return false;
  const text = ` ${key(plainText(page))} `;
  const forms = (titleForms || []).map(key).filter(Boolean);
  if (!forms.length) return false;
  for (const m of text.matchAll(new RegExp(` ${core.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} `, 'g'))) {
    const around = ` ${text.slice(Math.max(0, m.index - 600), m.index + core.length + 600)} `;
    if (forms.some((f) => around.includes(` ${f} `))) return true;
  }
  return false;
}

module.exports = { issuerCore, pageLinksIssuerToShow, isSecHost, secIssuer, secFilingMeta, issuerNamesShow, formDAmounts, filedInWindow, confirmFormD, GENERIC };
