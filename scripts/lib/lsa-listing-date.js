'use strict';
/**
 * BRO-9575: Lighting & Sound America review pages print no date, but the site's own "Theatre in Review" listing
 * (news/result.asp?src=theatre+in+review&pg=N, 20 entries a page, newest first) shows "(M/D/YYYY)" under each
 * headline. Without it ingest dated an LSA review to the show's opening night (BRO-6742 venue fallback), which was
 * days to weeks before the review ran. parseLsaListing is pure; lsaListingDate walks pages until the story is found.
 */
const LISTING = 'http://www.lightingandsoundamerica.com/news/result.asp?src=theatre+in+review';

function lsaStoryId(url) {
  const m = /lightingandsoundamerica\.com\/news\/story\.asp\?ID=([A-Za-z0-9_-]+)/i.exec(String(url || ''));
  return m ? m[1] : null;
}

/** Map storyId -> 'YYYY-MM-DD' for every "Theatre in Review" entry on one listing page. */
function parseLsaListing(html) {
  const out = new Map();
  const re = /<a href="story\.asp\?ID=([A-Za-z0-9_-]+)"><b>Theatre in Review/g;
  const starts = [];
  let m;
  while ((m = re.exec(String(html || '')))) starts.push([m.index, m[1]]);
  starts.forEach(([at, id], i) => {
    if (out.has(id)) return;
    const end = i + 1 < starts.length ? starts[i + 1][0] : at + 2500;
    const d = /\((\d{1,2})\/(\d{1,2})\/(\d{4})\)/.exec(String(html).slice(at, end));
    if (d) out.set(id, `${d[3]}-${d[1].padStart(2, '0')}-${d[2].padStart(2, '0')}`);
  });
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

module.exports = { lsaStoryId, parseLsaListing, lsaListingDate, LISTING };
