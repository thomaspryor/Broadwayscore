'use strict';
/**
 * The per-review BlogPosting objects in one parsed JSON-LD block of a BroadwayWorld Review Roundup.
 *
 * Two shapes are in use:
 *   - top-level BlogPosting blocks, one per review, author.name = "Outlet - Critic" (or "Outlet");
 *   - (BRO-8672, seen on Inter Alia 2026-12-01) one LiveBlogPosting whose liveBlogUpdate[] holds the BlogPostings, with
 *     the outlet in the headline ("Outlet - review title") and the critic as a Person author.
 * Both come back in the first shape (author.name "Outlet - Critic"), so a reader written for it works for both. Readers
 * that missed the live-blog shape fell back to the articleBody text and lost every review URL and date.
 *
 * Pure. Shared by scripts/extract-bww-reviews.js (ingestion) and scripts/lib/review-census.js (the census).
 * @param {object|object[]} json a parsed JSON-LD block
 * @returns {object[]} BlogPosting objects ({author:{name}, url?, datePublished?, articleBody?, description?, ...})
 */
function roundupBlogPostings(json) {
  const out = [];
  for (const j of Array.isArray(json) ? json : [json]) {
    if (!j || typeof j !== 'object') continue;
    if (j['@type'] === 'BlogPosting') { out.push(j); continue; }
    if (j['@type'] !== 'LiveBlogPosting' || !Array.isArray(j.liveBlogUpdate)) continue;
    for (const u of j.liveBlogUpdate) {
      if (!u || u['@type'] !== 'BlogPosting' || typeof u.headline !== 'string' || !u.headline.includes(' - ')) continue;
      const outlet = u.headline.split(' - ')[0].trim();
      if (!outlet) continue;
      const person = Array.isArray(u.author) ? u.author[0] : u.author;
      const critic = person && typeof person.name === 'string' ? person.name.trim() : '';
      out.push({ ...u, author: { name: critic ? `${outlet} - ${critic}` : outlet } });
    }
  }
  return out;
}

module.exports = { roundupBlogPostings };
