'use strict';
/**
 * BRO-9575: Lighting & Sound America review pages print no date, but the site's own "Theatre in Review" listing
 * (news/result.asp?src=theatre+in+review&pg=N, 20 entries a page, newest first) shows "(M/D/YYYY)" beside each
 * headline (in the markup, just before it). Without it ingest dated an LSA review to the show's opening night (BRO-6742 venue fallback), which was
 * days to weeks before the review ran. parseLsaListing is pure; lsaListingDate walks pages until the story is found.
 */
const LISTING = 'http://www.lightingandsoundamerica.com/news/result.asp?src=theatre+in+review';

function lsaStoryId(url) {
  const m = /lightingandsoundamerica\.com\/news\/story\.asp\?ID=([A-Za-z0-9_-]+)/i.exec(String(url || ''));
  return m ? m[1] : null;
}

/** Every "Theatre in Review" entry on one listing page: [{ id, url, headline, date }] (date 'YYYY-MM-DD' or null). */
function parseLsaListingEntries(html) {
  const src = String(html || '');
  const re = /<a href="story\.asp\?ID=([A-Za-z0-9_-]+)"><b>(Theatre in Review[^<]*(?:<i>[^<]*<\/i>[^<]*)*)<\/b>/g;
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
    const headline = raw.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#0?39;|&rsquo;/g, "'").replace(/\s+/g, ' ').trim();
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

module.exports = { lsaStoryId, parseLsaListing, parseLsaListingEntries, lsaListingDate, LISTING };
