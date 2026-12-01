'use strict';
/**
 * Is a news headline a culture guide or listicle rather than a review?
 *
 * Shared by the opening-night feed collectors (google-news-rss.js,
 * rss-discovery.js), which accept headlines without the word "review" in the
 * days around opening. Without this, a guide whose capsule names the show was
 * ingested and scored as a review.
 */
// Culture guides and listicles are not reviews, and their capsules are usually
// written before the show opens (BRO-8597: Vulture's "25 Best New TV Shows,
// Movies, Music, Books (December 2-16)" came in headline-free on opening night
// and was scored as a 74 review of A Kidman Carol). Matches a counted list
// ("25 Best ...", "12 Notable ..."), recommendation/guide wording, or a
// headline naming two or more other media.
const LISTICLE_COUNT = /^\s*(?:the\s+)?\d+\s+(?:best|notable|new|great|top|must|essential|things|shows|plays|musicals|events|picks|releases|holiday|ways|reasons)\b/i;
const LISTICLE_WORDING = /\b(?:new releases|things to (?:do|see|watch|read|hear)|what to (?:see|watch|stream|read|do)|to-do list|gift guide|holiday guide|culture (?:guide|calendar|picks)|(?:this|the) week(?:end)?(?:'s|’s)? (?:best|picks)|our picks|recommendations?)\b/i;
const OTHER_MEDIA = /\b(?:tv(?: shows?)?|television|movies?|films?|books?|music|albums?|podcasts?|video ?games?|streaming)\b/gi;
// "Best new" alone is left out on purpose: a review can call the show "the best
// new musical of the season"; the counted form ("25 Best New ...") is caught above.
// The show's own titles are cut out first, so "10 Things I Hate About You
// review" or "Godot's To-Do List review" is judged on the rest of the headline.
const fold = (x) => String(x || '').replace(/[\u2018\u2019\u201C\u201D]/g, "'");
const escapeRx = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function isListicleHeadline(title, showTitles = []) {
  let t = fold(title);
  for (const name of [].concat(showTitles).filter(Boolean)) {
    t = t.replace(new RegExp(escapeRx(fold(name)), 'gi'), ' ');
  }
  if (LISTICLE_COUNT.test(t) || LISTICLE_WORDING.test(t)) return true;
  // A review of a screen-to-stage show can name TV and film ("Stranger Things
  // review: TV magic, movie thrills"), so the media test skips "review" headlines.
  if (/\breview/i.test(t)) return false;
  const media = new Set((t.match(OTHER_MEDIA) || []).map((m) => m.toLowerCase().replace(/s$/, '').split(' ')[0]));
  return media.size >= 2;
}

module.exports = { isListicleHeadline };
