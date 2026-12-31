/**
 * Is the text after a "trailing junk" marker the critic still talking? (BRO-10419)
 *
 * The scoring view cuts a review at the first marker in its back 40% ("Some Words: Capital",
 * "recommended", "Advertisement", "Tickets"). Critics write those words too: "The second act is
 * different: Everyone slows down...", "Highly recommended to anyone who...". The cut then removed the
 * closing verdict before the models read the review. A marker is only a place where furniture MAY
 * start; this asks whether it does.
 */
'use strict';

const WINDOW = 320;

// Page furniture that is written in full sentences, so sentence shape alone would call it prose.
const FURNITURE_WORDS = /\b(?:photo(?:graphy|s)? ?(?:credit|by|:)|box office|book (?:tickets|now|your)|tickets?(?: \w+){0,4} (?:are|online|start|from|at|for|can|:)|tickets?:|for (?:more|further) (?:info|information|details)|for tickets|to (?:purchase|book|buy) tickets|running time|runs? (?:through|until)|(?:playing|plays|continues|running|booking|extended) (?:at .{2,60} )?(?:through|until|to)|recommended age|frequently asked|tagged|tags|newsletter|subscri\w+|sign up|sign in|log ?in|your (?:email|inbox|browser|subscription)|cookies?|copyright|all rights reserved|privacy policy|terms of (?:use|service)|leave a (?:comment|reply)|comments?(?: section| guidelines| are|\s*\()|post navigation|previous (?:post|article)|next (?:post|article)|related (?:posts?|articles?|stories|content|topics?)|share (?:this|on|via|facebook)|facebook|twitter|instagram|pinterest|opens in new window|donate|(?:make|making|your) (?:a )?donations?|donation (?:to|of)|our journalism|preferred source|learn of a mistake|spot an error|a version of this|follow (?:us|him|her|them|me) on|write to (?:him|her|them)|(?:can|may) be reached at|is (?:a|an|the) (?:\w+ ){0,6}(?:critic|writer|journalist|reporter|editor|blogger|playwright and)|cover image|production photos?)\b|https?:|www\.|\w@\w|\b\w+\.(?:com|org|net|co\.uk)\b|\(?\d{3}\)?[- .]\d{3}[- .]\d{4}|[£$€]\d/i;

// "Director: X  Set Design: Y": two more labels close together is a credits list.
const LABEL = /(?:^|[\s.])[A-Z][A-Za-z&'’/-]*(?: [A-Za-z&'’/-]+){0,4}:\s/g;
const CREDIT_HEAD = /^\W*(?:(?:written|directed|music|lyrics|book|words|choreograph\w*|adapted|produced|review(?:ed)?|composed|created|photograph\w*|production|original)(?: and \w+)?(?: \w+)? by|director|playwright|writers?|author|composer|producers?|casting|cast|starring|creatives?|set|sets|costumes?|lighting|sound|design\w*|venue|location|where|when|dates?|until|showtimes?|address|duration|price|rating|related|recommended videos?|also read|more stories|see also|read more|photo\w*|image|credits?(?! (?:to|goes|is|must|where))|about the author|final performance|other viewpoints|reader recommends|added shows|topics|people|filed under|for more reviews|musical numbers|show type|book tickets)\b[^.:]{0,30}:/i;

// A caption or a link to another article dropped INTO a review: the critic usually carries on after it
// ("Photograph: Jane Doe/the Gazette The youngest sister, who tells the story, ...").
const INTERRUPTION = /^\W*(?:photo\w*(?: credit| by)?|image|also read|see also|read more|more|related(?: articles?| stories)?|from left|left to right|advertisement)\b\s*:?\s*/i;
const LINK_LABEL = /^\W*(?:also read|see also|related(?: articles?| stories)?)\b\s*:/i;
const HEADLINE_SPAN = 130;
// The review has already closed when its booking line comes just before the marker.
const REVIEW_CLOSED = /\b(?:tickets?|(?:through|until|to) (?:\d|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b)|box office|running time|book(?:ing| now)|playing at|is at the|filed under)|https?:|www\.|\.(?:com|org|co\.uk)\b/i;

// The verdict itself, cut between two words: "HIGHLY | RECOMMENDED", "comes highly | recommended.".
const MID_VERDICT = /\b(?:highly|strongly|very|warmly|thoroughly|heartily|definitely|well|much|not|comes?|is|are|be|and|fully|totally|absolutely|wholeheartedly|enthusiastically|unreservedly|hugely|still)\s*$/i;

/**
 * @param {string} tail the text from the marker to the end
 * @param {string} [before] the text up to the marker
 * @returns {boolean} true when running prose about the show follows
 */
function startsWithProse(tail, before = '') {
  const flat = String(tail || '').replace(/\s+/g, ' ').trim();
  if (/^recommended\b(?! (?:for )?age)/i.test(flat) && MID_VERDICT.test(before)) return true;
  if (!CREDIT_HEAD.test(flat) && opensAsProse(flat)) return true;
  const caption = INTERRUPTION.test(flat);
  // A caption can carry the dates too; a long run of review after it means the review had not closed.
  if (REVIEW_CLOSED.test(String(before).slice(-160)) && !(caption && flat.length > 2000)) return false;
  // A quoted exchange ("ANNA: Did you forget ... PETER: It is ...") or a long caption, then the critic again.
  if (!OTHER_ARTICLES.test(flat) && (caption || !CREDIT_HEAD.test(flat)) && hasSustainedProse(flat)) return true;
  if (!caption) return false;
  const rest = flat.replace(INTERRUPTION, '');
  // A link's own title can be a sentence ("Related: The production tells ..."): only what follows it counts.
  return (!LINK_LABEL.test(flat) && opensAsProse(rest)) || opensAsProse(rest.slice(HEADLINE_SPAN).replace(/^\S*\s/, ''));
}

// Lists of other articles and share bars: prose further down belongs to them, not to this review.
const OTHER_ARTICLES = /^\W*(?:related|recommended|more (?:stories|on|from)|you may|see also|share|filed under|tagged|tickets|running time|through|comments?|about the|creative|advisory|parking)\b/i;
const NOT_THE_CRITIC = /\b(?:tickets?|box office|newsletter|comments?|privacy|follow|e-?mail|running time|journalist|graduate|teaches|degree|our (?:site|readers|guidelines)|sponsor\w*|website|editor|playing at|author of|review:)\b|https?:|www\.|\.(?:com|org|co\.uk)\b/i;

function hasSustainedProse(flat) {
  let run = 0;
  for (const sentence of flat.slice(0, 2500).split(/(?<=[\p{Ll})”"’][.!?]["”’]?) /u)) {
    const words = (sentence.match(/\p{L}+/gu) || []).length;
    run = words >= 8 && words < 70 && lowerShare(sentence) > 0.7 && !NOT_THE_CRITIC.test(sentence) ? run + 1 : 0;
    if (run >= 3) return true;
  }
  return false;
}

function opensAsProse(flat) {
  let window = flat.slice(0, WINDOW);
  // Judge whole sentences only: the first one, plus what else fits.
  const ends = [...window.matchAll(/[\p{Ll}\d)!?’”"'][.!?…]["”’')]*(?=\s|$)|[a-z][!?](?=\s|$)/gu)];
  if (!ends.length) {
    if (flat.length <= WINDOW) return false;
    // One long sentence can outrun the window; a list of headlines or names has no full stop at all.
    const far = flat.slice(0, WINDOW * 2);
    if (!/\p{Ll}[.!?]["”’')]*(?=\s|$)/u.test(far)) return false;
  } else {
    const last = ends[ends.length - 1];
    window = window.slice(0, last.index + last[0].length);
  }
  const firstEnd = ends.length ? ends[0].index + ends[0][0].length : window.length;
  if (FURNITURE_WORDS.test(window.slice(0, Math.max(firstEnd, 60)))) return false;
  if ((window.match(LABEL) || []).length >= 3) return false;
  // Names pull the share of lower-case words down ("The two leads are superb: Jane Doe's
  // weary Anna; ..."), so a run that opens with an ordinary clause needs less of it.
  const colon = flat.indexOf(':');
  const opensWithClause = colon > 0 && colon <= 60 && (flat.slice(0, colon).match(/(?<!\p{L})\p{Ll}+/gu) || []).length >= 2;
  const first = window.slice(0, firstEnd);
  return lowerShare(first) >= 0.65 || lowerShare(window) >= (opensWithClause ? 0.5 : 0.6);
}

function lowerShare(s) {
  const words = s.match(/\p{L}[\p{L}'’-]*/gu) || [];
  if (words.length < 6) return 0;
  return words.filter((w) => /^\p{Ll}/u.test(w)).length / words.length;
}

module.exports = { startsWithProse };
