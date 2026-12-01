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
// headline naming three or more other media.
const NUM = '(?:\\d{1,3}|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|twenty-five|thirty|fifty)';
// The count may follow a short kicker ("Theater Guide: 10 Best ..."). At most three
// digits, so a year ("Miss Julie 1925 New Year's") is not a count. "Theatre Guide"
// and "to-do list" are left out of the wording: New York Theatre Guide is a review
// outlet, and "Godot's To-Do List" is a play.
const LISTICLE_COUNT = new RegExp(`^\\s*(?:(?![^:]*review)[^:]{1,30}:\\s*)?(?:the\\s+)?${NUM}\\s+(?:best|notable|new|great|top|must|essential|things|shows|plays|musicals|events|picks|releases|holiday|fall|spring|summer|winter|ways|reasons)\\b`, 'i');
const LISTICLE_WORDING = /\b(?:new releases|things to (?:do|see|watch|read|hear)|what to (?:see|watch|stream|read|do)|gift guide|holiday guide|culture (?:guide|calendar|picks)|(?:this|the) week(?:end)?(?:'s|’s)? (?:best|picks)|our picks|(?:shows|plays|musicals) to see)\b/i;
// Round-up shapes that hold even when the headline says "review": the show
// named as one of many ("X and 11 other shows to see") or a periodic digest.
const ROUNDUP_ALWAYS = /\band \d+ (?:other|more)\b|\b(?:the )?(?:week|weekend|month|year) in review\b|\bweekend review\b/i;
const MEDIA_KIND = { tv: 'tv', television: 'tv', movie: 'film', film: 'film', streaming: 'tv', book: 'book', music: 'music', album: 'music', podcast: 'podcast', video: 'game' };
const OTHER_MEDIA = /\b(?:tv(?: shows?)?|television|movies?|films?|books?|music|albums?|podcasts?|video ?games?|streaming)\b/gi;
// "Best new" alone is left out on purpose: a review can call the show "the best
// new musical of the season"; the counted form ("25 Best New ...") is caught above.
// The show's own titles are cut out first, so "10 Things I Hate About You
// review" or "Godot's To-Do List review" is judged on the rest of the headline.
const fold = (x) => String(x || '').replace(/[\u2018\u2019\u201C\u201D]/g, "'");
const escapeRx = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function isListicleHeadline(title, showTitles = []) {
  let t = fold(title);
  for (const name of [].concat(showTitles).filter((n) => typeof n === 'string' && n.trim().length >= 3)) {
    t = t.replace(new RegExp(escapeRx(fold(name)), 'gi'), ' ');
  }
  if (LISTICLE_COUNT.test(t) || ROUNDUP_ALWAYS.test(t)) return true;
  // A "review" headline is judged by the count rule alone: guide wording and
  // media words show up in real review headlines ("Stranger Things review: TV
  // magic, movie thrills", "a must-see, what to see this winter").
  if (/\breview/i.test(t)) return false;
  if (LISTICLE_WORDING.test(t)) return true;
  // Three or more distinct media (synonyms folded) is a culture guide; two can
  // be a review of a screen-to-stage show that names its movie and its music.
  const media = new Set((t.match(OTHER_MEDIA) || []).map((m) => MEDIA_KIND[m.toLowerCase().replace(/s$/, '').split(' ')[0]] || m.toLowerCase()));
  return media.size >= 3;
}

module.exports = { isListicleHeadline };
