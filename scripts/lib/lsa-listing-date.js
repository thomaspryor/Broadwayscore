'use strict';
/**
 * BRO-9575: Lighting & Sound America review pages print no date, but the site's own "Theatre in Review" listing
 * (news/result.asp?src=theatre+in+review&pg=N, 20 entries a page, newest first) shows "(M/D/YYYY)" beside each
 * headline (in the markup, just before it). Without it ingest dated an LSA review to the show's opening night (BRO-6742 venue fallback), which was
 * days to weeks before the review ran. parseLsaListing is pure; lsaListingDate walks pages until the story is found.
 */
const LISTING = 'http://www.lightingandsoundamerica.com/news/result.asp?src=theatre+in+review';

const NAMED = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ', rsquo: '\u2019', lsquo: '\u2018', ldquo: '\u201c', rdquo: '\u201d', ndash: '\u2013', mdash: '\u2014', eacute: '\u00e9', egrave: '\u00e8', agrave: '\u00e0', aacute: '\u00e1', iacute: '\u00ed', oacute: '\u00f3', uacute: '\u00fa', ntilde: '\u00f1', ccedil: '\u00e7', uuml: '\u00fc', ouml: '\u00f6', auml: '\u00e4' };
function decodeEntities(t) {
  return String(t).replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (m, d, h, n) => {
    if (d || h) {
      const c = d ? Number(d) : parseInt(h, 16);
      return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : m;
    }
    return Object.prototype.hasOwnProperty.call(NAMED, n.toLowerCase()) ? NAMED[n.toLowerCase()] : m;
  });
}

function lsaStoryId(url) {
  const m = /lightingandsoundamerica\.com\/news\/story\.asp\?ID=([A-Za-z0-9_-]+)/i.exec(String(url || ''));
  return m ? m[1] : null;
}

/** Every "Theatre in Review" entry on one listing page: [{ id, url, headline, date }] (date 'YYYY-MM-DD' or null). */
function parseLsaListingEntries(html) {
  const src = String(html || '');
  const re = /<a href="story\.asp\?ID=([A-Za-z0-9_-]+)">\s*<b>\s*(Theatre in Review[\s\S]*?)<\/b>/gi;
  const starts = [];
  let m;
  while ((m = re.exec(src))) starts.push([m.index, m[1], m[2]]);
  // The "(M/D/YYYY)" sits in a right-aligned block BEFORE its headline anchor, so an entry's date is the last one
  // between the previous entry's headline and this one (the next entry's date is never this entry's).
  const out = [];
  const seen = new Set();
  starts.forEach(([at, id, raw], i) => {
    if (seen.has(id)) return;
    seen.add(id);
    const from = i > 0 ? starts[i - 1][0] + 1 : Math.max(0, at - 2500);
    let d = null, x;
    const dre = /\((\d{1,2})\/(\d{1,2})\/(\d{4})\)/g;
    const seg = src.slice(from, at);
    while ((x = dre.exec(seg))) d = x;
    const headline = decodeEntities(raw.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    out.push({ id, url: `http://www.lightingandsoundamerica.com/news/story.asp?ID=${id}`, headline,
      date: d ? `${d[3]}-${d[1].padStart(2, '0')}-${d[2].padStart(2, '0')}` : null });
  });
  return out;
}

/** Map storyId -> 'YYYY-MM-DD' for every dated "Theatre in Review" entry on one listing page. */
function parseLsaListing(html) {
  const out = new Map();
  for (const e of parseLsaListingEntries(html)) if (e.date) out.set(e.id, e.date);
  return out;
}

/** The listing date of an LSA story URL, or null (not an LSA story URL, not in the first maxPages pages, fetch failed). */
async function lsaListingDate(url, { fetchHtml, maxPages = 14 } = {}) {
  const id = lsaStoryId(url);
  if (!id) return null;
  for (let pg = 1; pg <= maxPages; pg++) {
    let html;
    try { html = await fetchHtml(`${LISTING}${pg > 1 ? `&pg=${pg}` : ''}`); } catch { return null; }
    const found = parseLsaListing(html);
    if (!found.size) return null;
    if (found.has(id)) return found.get(id);
  }
  return null;
}

/**
 * Walk the listing newest-first and return the entries dated since..until, with notes that mark an enumeration
 * INCOMPLETE (the census reads "page N: ..." / "page cap" as incomplete): a failed or empty-parse page, the page cap,
 * Stops when every dated entry on a page is older than `since`, or a page adds nothing new.
 * fetchHtml(url) -> { status, body }; thrown errors count as a failed page.
 */
async function walkLsaListing(fetchHtml, { since, until = '9999-12-31', maxPages = 80 } = {}) {
  const items = [];
  const notes = [];
  const seen = new Set();
  let stopped = false;
  for (let page = 1; page <= maxPages; page++) {
    let res;
    try { res = await fetchHtml(`${LISTING}${page > 1 ? `&pg=${page}` : ''}`); } catch (e) { res = { status: 0, error: e }; }
    if (!res || res.status !== 200) {
      if (page === 1 && res && res.error) throw res.error;
      notes.push(`page ${page}: ${res && res.error ? `fetch failed (${res.error.message})` : `HTTP ${res && res.status}`}`);
      stopped = true; break;
    }
    const entries = parseLsaListingEntries(res.body);
    if (!entries.length) {
      // A later empty page is the end of the listing; an empty FIRST page is a block page or changed markup.
      if (page === 1) notes.push('page 1: fetch failed (no entries parsed: block page or changed markup)');
      stopped = true; break;
    }
    const fresh = entries.filter((e) => !seen.has(e.id));
    if (!fresh.length) { stopped = true; break; } // the site repeated a page past its end
    for (const e of fresh) {
      seen.add(e.id);
      // The newest story can sit on the listing with no date yet: keep it undated (the census counts those) rather than drop it.
      if (!e.date) { items.push({ url: e.url, headline: e.headline, description: '', publishDate: '' }); continue; }
      if (e.date >= since && e.date <= until) items.push({ url: e.url, headline: e.headline, description: '', publishDate: e.date });
    }
    const dated = entries.filter((e) => e.date);
    if (dated.length && dated.every((e) => e.date < since)) { stopped = true; break; } // newest first: the rest is older
  }
  if (!stopped) notes.push(`page cap ${maxPages} hit (more pages not read)`);
  return { items, notes };
}

module.exports = { walkLsaListing, decodeEntities, lsaStoryId, parseLsaListing, parseLsaListingEntries, lsaListingDate, LISTING };
